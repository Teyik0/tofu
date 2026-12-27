"""Adapters that drive both clients only through their public HTTP APIs."""

import http.client
import json
import os
import shutil
import signal
import subprocess
import time
import urllib.parse
import uuid
from pathlib import Path

from system import CLIENT_NS, CLIENT_PORT, Cgroup, ClientError, spawn

TUNED_CONNECTIONS = 2000
TUNED_CONNECTIONS_PER_TORRENT = 1000


def multipart(fields, files):
    boundary = uuid.uuid4().hex
    parts = [
        f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode()
        for name, value in fields.items()
    ]
    for name, path in files.items():
        parts.append(
            f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"; '
            f'filename="{Path(path).name}"\r\nContent-Type: application/x-bittorrent\r\n\r\n'.encode()
            + Path(path).read_bytes() + b"\r\n"
        )
    return b"".join(parts) + f"--{boundary}--\r\n".encode(), f"multipart/form-data; boundary={boundary}"


class Client:
    name: str
    port: int
    health: str
    profiles: Path | None = None
    stop_signal = signal.SIGTERM

    def __init__(self, variant: str, state: Path, cpus):
        self.variant, self.state, self.cpus = variant, state, cpus
        self.cgroup = Cgroup("bench-measured-client")
        self.process = None
        self.log = state / "client.log"

    def call(self, method, path, body=None, content_type=None, timeout=120):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        try:
            connection.request(method, path, body, {"content-type": content_type} if content_type else {})
            response = connection.getresponse()
            data = response.read()
        finally:
            connection.close()
        if response.status >= 400:
            raise ClientError(f"{method} {path.split('?')[0]}: HTTP {response.status} {data[:300].decode(errors='replace')}")
        return data

    def json(self, method, path, value=None, timeout=120):
        body = None if value is None else json.dumps(value)
        data = self.call(method, path, body, None if value is None else "application/json", timeout)
        return json.loads(data) if data else None

    def start(self, timeout=60):
        """Starts the process and returns the seconds until its API answers."""
        self.state.mkdir(parents=True, exist_ok=True)
        started = time.monotonic()
        with self.log.open("ab") as log:
            self.process = spawn(
                self.command(), self.cgroup, self.cpus, CLIENT_NS,
                env=self.environment(), stdout=log, stderr=subprocess.STDOUT, cwd=self.cwd(),
            )
        while True:
            try:
                self.call("GET", self.health, timeout=30)
                return round(time.monotonic() - started, 3)
            except OSError as error:
                if self.process.poll() is not None or time.monotonic() - started > timeout:
                    raise ClientError(f"{self.name} did not start: {error}\n{self.log_tail()}") from error
                time.sleep(0.02)

    def stop(self, timeout=90):
        """Requests a clean shutdown and reports whether it had to be forced."""
        if not self.process:
            return None
        started, forced = time.monotonic(), False
        self.process.send_signal(self.stop_signal)
        try:
            self.process.wait(timeout)
        except subprocess.TimeoutExpired:
            forced = True
        code = self.process.poll()
        self.cgroup.kill()
        self.process.wait()
        self.process = None
        return {"seconds": round(time.monotonic() - started, 3), "forced": forced, "exit_code": code}

    def log_tail(self):
        if not self.log.exists():
            return ""
        return self.log.read_bytes()[-3000:].decode(errors="replace")

    def prepare(self):
        """Applies the variant through the API, then restarts so every sample begins alike."""
        shutil.rmtree(self.state, ignore_errors=True)
        self.start()
        self.configure()
        self.stop()
        self.start()

    def cwd(self):
        return None

    def application_errors(self):
        return []

    def environment(self):
        home = self.state / "home"
        home.mkdir(exist_ok=True)
        return {"HOME": str(home), "PATH": os.environ["PATH"], "LANG": "C.UTF-8"}


class Tofu(Client):
    name, port, health = "tofu", 3031, "/.well-known/tofu"
    # The web server waits five seconds for a load balancer after SIGTERM, but not after SIGINT.
    stop_signal = signal.SIGINT
    latency_paths = {"state": "/api/state?detail=false", "state_with_detail": "/api/state"}
    primary_latency = "state"
    root = "BENCH_TOFU_ROOT"

    def command(self):
        flags = []
        if self.profiles:
            # Every process of the sample writes its own profile when it exits.
            self.launches = getattr(self, "launches", 0) + 1
            self.profiles.mkdir(parents=True, exist_ok=True)
            flags = [
                "--cpu-prof", f"--cpu-prof-dir={self.profiles}", f"--cpu-prof-name={self.launches}.cpuprofile",
                "--cpu-prof-interval=2000",
                "--heap-prof-md", f"--heap-prof-dir={self.profiles}", f"--heap-prof-name={self.launches}.heap.md",
            ]
        return [os.environ["BENCH_BUN"], *flags, ".furin/build/bun/server.js"]

    def cwd(self):
        return os.environ[self.root]

    def environment(self):
        return {
            **super().environment(),
            "NODE_ENV": "production",
            "PORT": str(self.port),
            "TOFU_DISCOVERY": "0",
            "XDG_DATA_HOME": str(self.state / "data"),
        }

    def configure(self):
        network = self.json("GET", "/api/settings")["network"]
        network |= {"dht": False, "listenPort": CLIENT_PORT, "lsd": False, "natPmp": False, "natUpnp": False}
        if self.variant == "tuned":
            network |= {
                "maxConnections": TUNED_CONNECTIONS,
                "maxConnectionsPerTorrent": TUNED_CONNECTIONS_PER_TORRENT,
                "utp": False,
            }
        self.json("PATCH", "/api/settings", {"network": network})

    def settings(self):
        return self.json("GET", "/api/settings")

    def version(self):
        return self.json("GET", "/.well-known/tofu")["appVersion"]

    def add(self, torrent, directory, paused):
        body, content_type = multipart(
            {"downloadPath": str(directory), "paused": "true" if paused else "false"},
            {"file": torrent.announced},
        )
        self.call("POST", "/api/torrents/file", body, content_type)

    def seed_existing(self, torrent):
        """Tofu adopts existing files by locating them, which hashes every piece."""
        self.adopt(torrent)
        self.json("POST", f"/api/torrents/{torrent.info_hash}/resume")

    def adopt(self, torrent):
        rows = self.json("GET", "/api/state?detail=false")["torrents"]
        if all(row["id"] != torrent.info_hash for row in rows):
            self.add(torrent, self.state / "staging", paused=True)
        self.json("POST", f"/api/torrents/{torrent.info_hash}/locate", {"downloadPath": torrent.directory}, 300)

    def begin_library(self):
        """Tofu adds every torrent to an empty staging folder first; a file keeps that folder from being empty."""
        staging = self.state / "staging"
        staging.mkdir()
        (staging / "keep").touch()

    def load_library(self, torrent):
        self.adopt(torrent)
        issue = self.json("GET", f"/api/torrents/{torrent.info_hash}")["storageIssue"]
        if issue:
            raise ClientError(f"locate succeeded with the storage issue {issue['kind']}")

    def finish_library(self):
        self.json("POST", "/api/bulk", {"action": "resume"}, 900)

    def application_errors(self):
        """The first errors in Tofu's own log. A request event is a warning that lists its failed operations."""
        found, decoder = [], json.JSONDecoder()
        for path in sorted((self.state / "data").rglob("logs/*.jsonl")):
            text, position = path.read_text(errors="replace"), 0
            while len(found) < 5:
                position = text.find("{", position)
                if position < 0:
                    break
                try:
                    event, position = decoder.raw_decode(text, position)
                except ValueError:
                    break
                if any(item.get("level") == "error" for item in [event, *event.get("operations", [])]):
                    found.append(json.dumps(event)[:3000])
        return found

    def problems(self):
        return [
            {"error": row["error"], "issue": row["storageIssue"] and row["storageIssue"]["kind"],
             "name": row["name"], "progress": row["progress"], "status": row["status"]}
            for row in self.json("GET", "/api/state?detail=false")["torrents"]
            if row["error"] or row["status"] != "seeding"
        ]

    def download(self, torrent, directory):
        self.add(torrent, directory, paused=False)

    def states(self):
        return [row["status"] for row in self.json("GET", "/api/state?detail=false")["torrents"]]

    ready_states = frozenset({"seeding"})
    pending_states = frozenset({"checking", "metadata"})

    def progress(self, torrent):
        row = self.json("GET", f"/api/torrents/{torrent.info_hash}")
        if row["error"]:
            raise ClientError(f"Torrent error: {row['error']}")
        return row["progress"], row["status"] == "seeding", row["peers"]


class BaseTofu(Tofu):
    """Another build of Tofu, measured on the same machine to show what a change does."""

    name, root = "tofu-base", "BENCH_TOFU_BASE_ROOT"


class QBittorrent(Client):
    name, port, health = "qbittorrent", 8099, "/api/v2/app/version"
    latency_paths = {
        "maindata_full": "/api/v2/sync/maindata?rid=0",
        "torrents_info": "/api/v2/torrents/info",
    }
    primary_latency = "maindata_full"

    binary = "BENCH_QBITTORRENT"

    def command(self):
        return [os.environ[self.binary], f"--profile={self.state}", f"--webui-port={self.port}"]

    def start(self, timeout=60):
        config = self.state / "qBittorrent/config/qBittorrent.conf"
        if not config.exists():
            config.parent.mkdir(parents=True)
            config.write_text(
                "[BitTorrent]\nSession\\DHTEnabled=false\nSession\\LSDEnabled=false\n"
                f"Session\\Port={CLIENT_PORT}\n"
                "[LegalNotice]\nAccepted=true\n"
                "[Network]\nPortForwardingEnabled=false\n"
                "[Preferences]\nWebUI\\LocalHostAuth=false\nWebUI\\Address=127.0.0.1\n"
            )
        return super().start(timeout)

    def configure(self):
        preferences = {"dht": False, "listen_port": CLIENT_PORT, "lsd": False, "upnp": False}
        if self.variant == "tuned":
            preferences |= {
                "bittorrent_protocol": 1,
                "max_active_checking_torrents": 8,
                "max_connec": TUNED_CONNECTIONS,
                "max_connec_per_torrent": TUNED_CONNECTIONS_PER_TORRENT,
                "max_uploads": -1,
                "max_uploads_per_torrent": -1,
                "queueing_enabled": False,
            }
        self.form("/api/v2/app/setPreferences", {"json": json.dumps(preferences)})

    def form(self, path, fields):
        return self.call("POST", path, urllib.parse.urlencode(fields), "application/x-www-form-urlencoded")

    def settings(self):
        hidden = ("password", "username", "token", "key", "secret", "email")
        return {
            name: value
            for name, value in self.json("GET", "/api/v2/app/preferences").items()
            if not any(word in name for word in hidden)
        }

    def version(self):
        return {
            "application": self.call("GET", "/api/v2/app/version").decode(),
            "build": self.json("GET", "/api/v2/app/buildInfo"),
        }

    def add(self, torrent, directory):
        body, content_type = multipart({"savepath": str(directory)}, {"torrents": torrent.announced})
        reply = self.call("POST", "/api/v2/torrents/add", body, content_type)
        if b"Fails" in reply:
            raise ClientError(f"qBittorrent refused {torrent.name}: {reply[:200]!r}")

    def seed_existing(self, torrent):
        self.add(torrent, torrent.directory)

    load_library = seed_existing

    def begin_library(self):
        """Existing files are adopted, hashed and seeded as soon as they are added."""

    def finish_library(self):
        """Nothing was held back."""

    def problems(self):
        return [
            {"name": row["name"], "progress": row["progress"], "status": row["state"]}
            for row in self.json("GET", "/api/v2/torrents/info") if row["state"] not in self.ready_states
        ]

    def download(self, torrent, directory):
        self.add(torrent, directory)

    def states(self):
        return [row["state"] for row in self.json("GET", "/api/v2/torrents/info")]

    ready_states = frozenset({"uploading", "stalledUP", "forcedUP"})
    pending_states = frozenset({"checkingUP", "checkingDL", "checkingResumeData", "metaDL", "allocating"})

    def progress(self, torrent):
        rows = self.json("GET", f"/api/v2/torrents/info?hashes={torrent.info_hash}")
        if not rows:
            return 0.0, False, 0
        row = rows[0]
        if row["state"] in ("error", "missingFiles"):
            raise ClientError(f"Torrent state: {row['state']}")
        done = row["progress"] == 1 and row["state"].endswith("UP") and not row["state"].startswith("checking")
        return row["progress"], done, row["num_seeds"] + row["num_leechs"]


class PackagedQBittorrent(QBittorrent):
    """Ubuntu's older glibc build: a control for the static build, which links musl."""

    name, binary = "qbittorrent-ubuntu", "BENCH_QBITTORRENT_UBUNTU"


CLIENTS = {item.name: item for item in (Tofu, BaseTofu, QBittorrent, PackagedQBittorrent)}

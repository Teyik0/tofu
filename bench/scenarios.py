"""The measured scenarios. Every sample starts from an empty client profile."""

import http.client
import json
import random
import shutil
import statistics
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict
from pathlib import Path

from payload import file_sha256
from system import (
    CLIENT_IP,
    CLIENT_PORT,
    PEERS_NS,
    TRACKER_IP,
    Cgroup,
    ClientError,
    HarnessError,
    WireMeter,
    spawn,
)

GIB = 2**30


class Fleet:
    """A fleet.py process and its accounting."""

    def __init__(self, mode, config, bench):
        self.cgroup = Cgroup("bench-fleet")
        path = bench.scratch / "fleet.json"
        path.write_text(json.dumps(config))
        self.log = (bench.scratch / "fleet.log").open("w+")
        self.process = spawn(
            ["python3", str(Path(__file__).with_name("fleet.py")), mode, str(path)],
            self.cgroup, bench.cpus["peers"], PEERS_NS,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.log, text=True,
        )
        self.read()

    def read(self):
        line = self.process.stdout.readline()
        if not line:
            self.log.seek(0)
            raise HarnessError(f"The peer fleet stopped: {self.log.read()[-2000:]}")
        return json.loads(line)

    def ask(self):
        self.process.stdin.write("\n")
        self.process.stdin.flush()

    def query(self):
        self.ask()
        return self.read()

    def close(self):
        self.process.stdin.close()
        try:
            self.process.wait(60)
        except subprocess.TimeoutExpired:
            self.cgroup.kill()
            self.process.wait()
        self.log.close()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()


class Usage:
    """CPU of the client and of the peers over one window."""

    def __init__(self, client, fleet, peer_cpus):
        self.client, self.fleet, self.peer_cpus = client, fleet, peer_cpus

    def __enter__(self):
        self.started = time.monotonic()
        self.before = self.client.cgroup.cpu_seconds(), self.fleet.cgroup.cpu_seconds()
        return self

    def __exit__(self, *_):
        seconds = time.monotonic() - self.started
        client = self.client.cgroup.cpu_seconds() - self.before[0]
        fleet = self.fleet.cgroup.cpu_seconds() - self.before[1]
        self.result = {
            "client_cpu_seconds": round(client, 3),
            "peers_cpu_seconds": round(fleet, 3),
            "peers_cpu_share": round(fleet / seconds / len(self.peer_cpus), 3),
        }


def percentile(values, share):
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, round(share * (len(ordered) - 1)))]


def tally(values):
    return {value: values.count(value) for value in sorted(set(values))}


def follow(client, tracker, hashes, started, plateau, limit):
    """Watches the client's own claims and the tracker until both stop moving."""
    seen, series, best, moved = set(), [], (-1, -1, -1), time.monotonic()
    ready_at = announced_at = settled_at = None
    while True:
        states = client.states()
        now = tracker.announced(hashes)
        seen |= now
        elapsed = round(time.monotonic() - started, 2)
        ready = sum(state in client.ready_states for state in states)
        series.append({"at": elapsed, "announced": len(now), "states": tally(states)})
        if ready == len(hashes) and ready_at is None:
            ready_at = elapsed
        if len(now) == len(hashes) and announced_at is None:
            announced_at = elapsed
        settled = sum(state not in client.pending_states for state in states)
        if settled == len(hashes) and settled_at is None:
            settled_at = elapsed
        reached = (max(best[0], ready), max(best[1], len(seen)), max(best[2], settled))
        if reached != best:
            best, moved = reached, time.monotonic()
        if (ready_at and announced_at) or time.monotonic() - moved > plateau or elapsed > limit:
            return {
                "all_announced_s": announced_at,
                "all_ready_s": ready_at,
                "all_settled_s": settled_at,
                "announced_ever": len(seen),
                "announced_now": len(now),
                "last_progress_s": round(moved - started, 2),
                "ready_claimed": ready,
                "series": series,
                "states": tally(states),
            }
        time.sleep(1)


def idle(client, seconds):
    """No API call, transfer or peer: only the cost of keeping the torrents loaded."""
    samples = [client.cgroup.resources()]
    started, cpu = time.monotonic(), client.cgroup.cpu_seconds()
    time.sleep(seconds)
    window, used = time.monotonic() - started, client.cgroup.cpu_seconds() - cpu
    samples.append(client.cgroup.resources())
    middle = {
        name: statistics.mean(sample[name] for sample in samples)
        for name in ("rss_mib", "pss_mib", "anonymous_mib", "threads", "processes")
    }
    return {
        **{name: round(value, 2) for name, value in middle.items()},
        "cpu_percent_of_one_core": round(100 * used / window, 3),
        "window_s": round(window, 2),
    }


def latency(client, count, interval=0.25, warmup=10):
    """One dashboard-like reader on a kept-alive connection."""
    results = {}
    for label, path in client.latency_paths.items():
        connection = http.client.HTTPConnection("127.0.0.1", client.port, timeout=60)
        samples, size = [], 0
        for index in range(count + warmup):
            started = time.perf_counter()
            connection.request("GET", path)
            response = connection.getresponse()
            body = response.read()
            elapsed = (time.perf_counter() - started) * 1000
            if response.status != 200:
                raise ClientError(f"{path}: HTTP {response.status}")
            if index >= warmup:
                samples.append(round(elapsed, 3))
                size = len(body)
            time.sleep(interval)
        connection.close()
        results[label] = {
            "bytes": size,
            "p50_ms": round(percentile(samples, 0.5), 3),
            "p95_ms": round(percentile(samples, 0.95), 3),
            "samples_ms": samples,
        }
    return results


def probe(bench, client, torrents, *, fresh, concurrency, timeout):
    addresses = [f"10.77.2.{host}" for host in range(1, 201)]
    config = {
        "addresses": addresses,
        "allowed": [CLIENT_IP],
        "client": [CLIENT_IP, CLIENT_PORT],
        "concurrency": concurrency,
        "directory": str(bench.memory / "probes"),
        "fresh": fresh,
        "timeout": timeout,
        "utp": client.variant == "defaults",
        "torrents": [{"bare": item.bare, "name": item.name} for item in torrents],
    }
    with Fleet("probe", config, bench) as fleet:
        rows = fleet.query()["probes"]
    served = [row for row in rows if row["complete_s"] is not None]
    first = sorted(row["first_data_s"] for row in served)
    return {
        "asked": len(rows),
        "served": len(served),
        "first_data_median_s": statistics.median(first) if first else None,
        "first_data_max_s": first[-1] if first else None,
        "rows": rows,
    }


def load(add, torrents, attempts):
    """Adds every torrent through eight parallel API clients, like an import script."""
    durations, retried, failures = [], [], []

    def one(torrent):
        started = time.monotonic()
        for attempt in range(attempts):
            try:
                add(torrent)
                break
            except (ClientError, OSError) as error:
                (retried if attempt + 1 < attempts else failures).append(f"{torrent.name}: {error}")
        durations.append(round(time.monotonic() - started, 4))

    with ThreadPoolExecutor(8) as workers:
        list(workers.map(one, torrents))
    return {
        "add_p50_s": percentile(durations, 0.5),
        "add_p95_s": percentile(durations, 0.95),
        "failed": len(failures),
        "failures": failures[:40],
        "retried": len(retried),
        "retries": retried[:40],
    }


def imports(bench, client, case, _repetition, sample):
    """The natural import: each torrent is added, hashed and started while others already seed."""
    torrents = bench.library[: case["torrents"]]
    client.prepare()
    started = time.monotonic()
    sample["load"] = load(client.seed_existing, torrents, attempts=1)
    sample["load"]["seconds"] = round(time.monotonic() - started, 2)
    hashes = [item.info_hash for item in torrents]
    sample["ready"] = follow(client, bench.tracker, hashes, started, bench.plan["plateau"], bench.plan["limit"])
    sample |= {"application_errors": client.application_errors(), "problems": client.problems()}


def seeding(bench, client, case, repetition, sample):
    torrents = bench.library[: case["torrents"]]
    hashes = [item.info_hash for item in torrents]
    plan = bench.plan
    client.prepare()
    sample |= {"settings": client.settings(), "version": client.version()}
    sample["empty"] = client.cgroup.resources()
    client.begin_library()
    started = time.monotonic()
    sample["load"] = load(client.load_library, torrents, attempts=4)
    client.finish_library()
    sample["load"]["seconds"] = round(time.monotonic() - started, 2)
    sample["ready"] = follow(client, bench.tracker, hashes, started, plan["plateau"], plan["limit"])
    sample |= {"application_errors": client.application_errors(), "problems": client.problems()[:40]}
    time.sleep(plan["rest"])
    sample["idle"] = idle(client, plan["idle"])
    sample["latency"] = latency(client, plan["requests"])
    chosen = random.Random(1000 * case["torrents"] + repetition).sample(torrents, min(plan["random"], len(torrents)))
    sample["random_seed"] = probe(bench, client, chosen, fresh=True, concurrency=1, timeout=plan["probe_timeout"])
    sample["sweep"] = probe(bench, client, torrents, fresh=False, concurrency=40, timeout=plan["probe_timeout"])
    sample["announced_after_sweep"] = len(bench.tracker.announced(hashes))
    sample["states_after_sweep"] = tally(client.states())
    sample["after_sweep"] = client.cgroup.resources()
    if case.get("restart"):
        before, loaded = client.cgroup.resources()["read_chars"], len(client.states())
        sample["shutdown"] = client.stop()
        bench.tracker.restart()
        started = time.monotonic()
        api = client.start(300)
        listed, sample["restart"] = None, {"api_s": api}
        while listed is None:
            if len(client.states()) == loaded:
                listed = round(time.monotonic() - started, 3)
            elif time.monotonic() - started > 120:
                raise ClientError("The restarted client did not list its torrents within 120 s")
            time.sleep(0.05)
        restart = follow(client, bench.tracker, hashes, started, plan["plateau"], plan["limit"])
        after = client.cgroup.resources()
        sample["restart"] = {
            "api_s": api,
            "listed_s": listed,
            "read_mib": round(after["read_chars"] / 2**20, 1),
            "read_mib_before_restart": round(before / 2**20, 1),
            "rss_mib": after["rss_mib"],
            **restart,
        }


def await_seeds(tracker, torrent, count, timeout=60):
    deadline = time.monotonic() + timeout
    while tracker.seeds([torrent.info_hash]).get(torrent.info_hash, 0) < count:
        if time.monotonic() > deadline:
            return False
        time.sleep(0.2)
    return True


def download(bench, client, case, _repetition, sample):
    torrent = bench.payloads[case["payload"]]
    target = (bench.disk if case["storage"] == "disk" else bench.memory) / "client-download"
    shutil.rmtree(target, ignore_errors=True)
    target.mkdir(parents=True)
    client.prepare()
    sample |= {"settings": client.settings(), "version": client.version()}
    config = {
        "addresses": [f"10.77.1.{host}" for host in range(1, case["peers"] + 1)],
        "allowed": [CLIENT_IP, TRACKER_IP],
        "directory": torrent.directory,
        "torrent": torrent.announced,
        "utp": client.variant == "defaults",
    }
    try:
        with Fleet("seeds", config, bench) as fleet:
            if not await_seeds(bench.tracker, torrent, case["peers"]):
                raise HarnessError("The neutral seeds did not reach the tracker")
            peers = []
            with WireMeter("rx") as wire, Usage(client, fleet, bench.cpus["peers"]) as usage:
                started = time.monotonic()
                client.download(torrent, target)
                progress, done, asked = 0.0, False, 0.0
                while not done and time.monotonic() - started < bench.plan["transfer_timeout"]:
                    progress, done, _ = client.progress(torrent)
                    if time.monotonic() - asked > 1:
                        asked = time.monotonic()
                        peers.append(fleet.query())
                    time.sleep(0.2)
                elapsed = time.monotonic() - started
            final = fleet.query()
            sample |= usage.result
            sample |= {
                "complete": done,
                "elapsed_s": round(elapsed, 3),
                "peak_connected": max(row["connected"] for row in peers),
                "peak_utp": max(row["utp"] for row in peers),
                "peers_contributing": final["contributing"],
                "progress": progress,
                "resources": client.cgroup.resources(),
                "sent_by_peers": final["uploaded"],
                "wire": wire.window(started),
            }
            received = progress * torrent.size
            sample["mib_s"] = round(received / 2**20 / elapsed, 2)
            sample["steady_mib_s"] = round(received * 0.98 / 2**20 / max(sample["wire"]["steady_seconds"], 0.001), 2)
            sample["cpu_s_per_gib"] = round(sample["client_cpu_seconds"] / (received / GIB), 3) if received else None
        if not done:
            raise ClientError(f"Only {progress:.1%} arrived in {elapsed:.0f} s")
        if file_sha256(target / torrent.name) != torrent.sha256:
            raise ClientError("The completed file does not match the source")
        sample["sha256_verified"] = True
    finally:
        client.stop()
        shutil.rmtree(target, ignore_errors=True)


def upload(bench, client, case, _repetition, sample):
    torrent = bench.payloads[f"upload-{case['leechers']}"]
    client.prepare()
    sample |= {"settings": client.settings(), "version": client.version()}
    client.seed_existing(torrent)
    if not await_seeds(bench.tracker, torrent, 1):
        raise ClientError("The client did not announce its only seed within 60 s")
    config = {
        "addresses": [f"10.77.1.{host}" for host in range(1, case["leechers"] + 1)],
        "allowed": [CLIENT_IP],
        "client": [CLIENT_IP, CLIENT_PORT],
        "directory": str(bench.memory / "leechers"),
        "timeout": bench.plan["transfer_timeout"],
        "torrent": {"bare": torrent.bare, "name": torrent.name},
        "utp": client.variant == "defaults",
    }
    with Fleet("leech", config, bench) as fleet:
        with WireMeter("tx") as wire, Usage(client, fleet, bench.cpus["peers"]) as usage:
            started = time.monotonic()
            result = fleet.query()
            elapsed = time.monotonic() - started
        rows = result["leechers"]
        received = sum(row["bytes"] for row in rows)
        complete = sorted(row["complete_s"] for row in rows if row["complete_s"] is not None)
        sample |= usage.result
        sample |= {
            "completed_leechers": len(complete),
            "cpu_s_per_gib": round(usage.result["client_cpu_seconds"] / (received / GIB), 3) if received else None,
            "elapsed_s": round(elapsed, 3),
            "leecher_median_s": statistics.median(complete) if complete else None,
            "leechers": rows,
            "mib_s": round(received / 2**20 / elapsed, 2),
            "peak_connected": result["peak"]["connected"],
            "peak_utp": result["peak"]["utp"],
            "resources": client.cgroup.resources(),
            "wire": wire.window(started),
        }
        sample["steady_mib_s"] = round(received * 0.98 / 2**20 / max(sample["wire"]["steady_seconds"], 0.001), 2)
        fleet.ask()
    if len(complete) < len(rows):
        raise ClientError(f"Only {len(complete)} of {len(rows)} leechers completed in {elapsed:.0f} s")


SCENARIOS = {"download": download, "import": imports, "seeding": seeding, "upload": upload}


def describe(torrent):
    row = asdict(torrent)
    return {name: row[name] for name in ("info_hash", "name", "sha256", "size")}

"""Isolated network, CPU placement, process accounting and the neutral tracker."""

import http.client
import os
import re
import signal
import subprocess
import threading
import time
import urllib.parse
from pathlib import Path

from payload import bdecode

CLIENT_NS, PEERS_NS = "bench-client", "bench-peers"
CLIENT_IP, TRACKER_IP = "10.77.0.2", "10.77.0.1"
CLIENT_PORT = 26881
TRACKER_URL = f"http://{TRACKER_IP}:6969/announce"
CLIENT_LINK, PEERS_LINK = "bench0", "bench1"
CGROUPS = Path("/sys/fs/cgroup")


class HarnessError(Exception):
    """The bench itself broke: the sample says nothing about the client."""


class ClientError(Exception):
    """The measured client failed or timed out: a result, reported as failed."""


def run(*command, check=True):
    done = subprocess.run(command, capture_output=True, text=True, check=False)
    if check and done.returncode:
        raise HarnessError(f"{' '.join(command)}: {done.stderr.strip()}")
    return done.stdout


def create_network(peer_addresses: int = 250):
    """Two namespaces joined by one veth pair and no route to anything else."""
    destroy_network()
    for name in (CLIENT_NS, PEERS_NS):
        run("ip", "netns", "add", name)
        run("ip", "-n", name, "link", "set", "lo", "up")
    run("ip", "link", "add", CLIENT_LINK, "netns", CLIENT_NS, "type", "veth",
        "peer", "name", PEERS_LINK, "netns", PEERS_NS)
    run("ip", "-n", CLIENT_NS, "addr", "add", f"{CLIENT_IP}/16", "dev", CLIENT_LINK)
    run("ip", "-n", PEERS_NS, "addr", "add", f"{TRACKER_IP}/16", "dev", PEERS_LINK)
    for block in (1, 2):
        for host in range(1, peer_addresses + 1):
            run("ip", "-n", PEERS_NS, "addr", "add", f"10.77.{block}.{host}/16", "dev", PEERS_LINK)
    run("ip", "-n", CLIENT_NS, "link", "set", CLIENT_LINK, "up")
    run("ip", "-n", PEERS_NS, "link", "set", PEERS_LINK, "up")


def destroy_network():
    for name in (CLIENT_NS, PEERS_NS):
        run("ip", "netns", "del", name, check=False)


def set_rtt(milliseconds: int):
    for name, link in ((CLIENT_NS, CLIENT_LINK), (PEERS_NS, PEERS_LINK)):
        run("tc", "-n", name, "qdisc", "del", "dev", link, "root", check=False)
        if milliseconds:
            run("tc", "-n", name, "qdisc", "add", "dev", link, "root", "netem",
                "limit", "200000", "delay", f"{milliseconds / 2}ms")


def measured_rtt_ms():
    output = run("ping", "-c", "5", "-i", "0.2", "-q", TRACKER_IP)
    return float(re.search(r"= [\d.]+/([\d.]+)/", output).group(1))


def cpu_split():
    """The client and the peers never share a physical core."""
    cores = {}
    for cpu in sorted(os.sched_getaffinity(0)):
        siblings = Path(f"/sys/devices/system/cpu/cpu{cpu}/topology/thread_siblings_list")
        cores.setdefault(siblings.read_text().strip(), []).append(cpu)
    groups = list(cores.values())
    if len(groups) < 2:
        groups = [[cpu] for cpu in groups[0]]
    half = len(groups) // 2
    return {
        "client": sum(groups[half:], []),
        "peers": sum(groups[:half], []),
    }


class Cgroup:
    """Accounts CPU for a process tree, including children that already exited."""

    def __init__(self, name: str):
        self.path = CGROUPS / name
        self.path.mkdir(exist_ok=True)

    def join(self):
        (self.path / "cgroup.procs").write_text("0")

    def pids(self):
        return [int(pid) for pid in (self.path / "cgroup.procs").read_text().split()]

    def cpu_seconds(self):
        return self.cpu()["usage_usec"] / 1e6

    def cpu(self):
        rows = (line.split() for line in (self.path / "cpu.stat").read_text().splitlines())
        return {name: int(value) for name, value in rows}

    def kill(self):
        for pid in self.pids():
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass

    def resources(self):
        """Memory in MiB, threads, and context switches summed over the whole tree."""
        total = {"rss_mib": 0.0, "pss_mib": 0.0, "anonymous_mib": 0.0, "peak_rss_mib": 0.0,
                 "threads": 0, "processes": 0, "context_switches": 0, "read_chars": 0}
        for pid in self.pids():
            root = Path(f"/proc/{pid}")
            try:
                smaps = dict(re.findall(r"^(\w+):\s+(\d+) kB", (root / "smaps_rollup").read_text(), re.M))
                status = dict(re.findall(r"^(\w+):\s+(\d+)", (root / "status").read_text(), re.M))
                switches = sum(
                    int(count)
                    for task in (root / "task").iterdir()
                    for count in re.findall(r"ctxt_switches:\s+(\d+)", (task / "status").read_text())
                )
                read_chars = int(re.search(r"rchar: (\d+)", (root / "io").read_text()).group(1))
            except (FileNotFoundError, ProcessLookupError):
                continue
            total["rss_mib"] += int(smaps["Rss"]) / 1024
            total["pss_mib"] += int(smaps["Pss"]) / 1024
            total["anonymous_mib"] += int(smaps["Anonymous"]) / 1024
            total["peak_rss_mib"] += int(status["VmHWM"]) / 1024
            total["threads"] += int(status["Threads"])
            total["processes"] += 1
            total["context_switches"] += switches
            total["read_chars"] += read_chars
        return {name: round(value, 2) for name, value in total.items()}


def spawn(command, cgroup: Cgroup, cpus, network: str, **options):
    def enter():
        cgroup.join()
        os.sched_setaffinity(0, cpus)

    return subprocess.Popen(
        ["nsenter", f"--net=/run/netns/{network}", *command],
        preexec_fn=enter,
        start_new_session=True,
        **options,
    )


def link_bytes(direction: str):
    """Bytes seen by the client's network interface: `rx` is its download, `tx` its upload."""
    for line in Path("/proc/net/dev").read_text().splitlines():
        name, _, counters = line.partition(":")
        if name.strip() == CLIENT_LINK:
            return int(counters.split()[0 if direction == "rx" else 8])
    raise HarnessError("The driver must run inside the client network namespace")


class WireMeter:
    """Samples link counters, so both clients are timed by the same neutral clock."""

    def __init__(self, direction: str, interval: float = 0.025):
        self.direction, self.interval = direction, interval
        self.samples = []
        self.stopped = threading.Event()
        self.thread = threading.Thread(target=self.sample, daemon=True)

    def sample(self):
        while not self.stopped.is_set():
            self.samples.append((time.monotonic(), link_bytes(self.direction)))
            self.stopped.wait(self.interval)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *_):
        self.stopped.set()
        self.thread.join()

    def window(self, started: float):
        """The steady window, between 1% and 99% of the bytes, and a readable 4 Hz curve."""
        base, total = self.samples[0][1], self.samples[-1][1] - self.samples[0][1]
        def reached(share):
            return next(at for at, count in self.samples if count - base >= total * share)
        first, last = reached(0.01), reached(0.99)
        return {
            "wire_bytes": total,
            "first_percent_s": round(first - started, 3),
            "steady_seconds": round(last - first, 3),
            "steady_wire_mib_s": round(total * 0.98 / 2**20 / max(last - first, 0.001), 2),
            "curve": [(round(at - started, 2), count - base) for at, count in self.samples[::10]],
        }


class Tracker:
    """opentracker, observed only through scrapes. Restarting it forgets every announce."""

    def __init__(self, cpus, directory: Path):
        self.cpus, self.directory = cpus, directory
        self.cgroup, self.process = Cgroup("bench-tracker"), None
        self.torrents = []

    def restart(self):
        """The packaged build only accepts listed torrents, read from its root directory."""
        self.stop()
        self.directory.mkdir(parents=True, exist_ok=True)
        (self.directory / "whitelist").write_text("".join(f"{item}\n" for item in self.torrents))
        self.process = spawn(
            ["opentracker", "-i", TRACKER_IP, "-p", "6969", "-P", "6969", "-d", str(self.directory),
             "-w", "whitelist"],
            self.cgroup, self.cpus, PEERS_NS,
            cwd=self.directory, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        deadline = time.monotonic() + 10
        while True:
            try:
                self.scrape(["00" * 20])
                return
            except OSError as error:
                if time.monotonic() > deadline or self.process.poll() is not None:
                    raise HarnessError(f"opentracker did not start: {error}") from error
                time.sleep(0.1)

    def stop(self):
        if self.process:
            self.process.kill()
            self.process.wait()
            self.process = None

    def seeds(self, hashes):
        """The number of complete peers currently registered for each info hash."""
        try:
            return self.scrape(hashes)
        except OSError as error:
            raise HarnessError(f"The tracker stopped answering: {error}") from error

    def scrape(self, hashes):
        counts = {}
        for at in range(0, len(hashes), 40):
            batch = hashes[at : at + 40]
            query = "&".join(f"info_hash={urllib.parse.quote(bytes.fromhex(item))}" for item in batch)
            connection = http.client.HTTPConnection(TRACKER_IP, 6969, timeout=10)
            try:
                connection.request("GET", f"/scrape?{query}")
                body = connection.getresponse().read()
            finally:
                connection.close()
            try:
                files = bdecode(body)[0][b"files"]
            except (KeyError, ValueError, TypeError) as error:
                raise HarnessError(f"Unreadable scrape reply: {body[:200]!r}") from error
            for key, row in files.items():
                counts[key.hex()] = row.get(b"complete", 0)
        return counts

    def announced(self, hashes):
        return {item for item, count in self.seeds(hashes).items() if count > 0}


if __name__ == "__main__":
    create_network()

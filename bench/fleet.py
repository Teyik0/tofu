"""Neutral libtorrent peers. Runs in the peers' namespace, driven over stdin and stdout."""

import json
import shutil
import sys
import threading
import time
from pathlib import Path

import libtorrent as lt

UTP_SOCKET = 1 << 17
CONNECTING = (1 << 6) | (1 << 7)
ISOLATED = (
    lt.torrent_flags.apply_ip_filter
    | lt.torrent_flags.disable_dht
    | lt.torrent_flags.disable_lsd
    | lt.torrent_flags.disable_pex
)


def reply(value):
    print(json.dumps(value), flush=True)


def open_session(address, allowed):
    """One independent peer with its own address, able to talk only to `allowed` addresses."""
    session = lt.session({
        "aio_threads": 1,
        "alert_mask": 0,
        "connection_speed": 500,
        "connections_limit": 4000,
        "enable_dht": False,
        "enable_lsd": False,
        "enable_natpmp": False,
        "enable_upnp": False,
        "hashing_threads": 1,
        "listen_interfaces": f"{address}:6881",
        "max_out_request_queue": 2000,
        "min_reconnect_time": 2,
        "outgoing_interfaces": address,
        "send_buffer_low_watermark": 1024 * 1024,
        "send_buffer_watermark": 8 * 1024 * 1024,
        "send_buffer_watermark_factor": 150,
        "tick_interval": 100,
        "unchoke_slots_limit": -1,
        "user_agent": f"bench-peer/{lt.__version__}",
    })
    rules = lt.ip_filter()
    rules.add_rule("0.0.0.0", "255.255.255.255", 1)
    for item in allowed:
        rules.add_rule(item, item, 0)
    session.set_ip_filter(rules)
    return session


def add(session, metadata, directory, flags=0):
    Path(directory).mkdir(parents=True, exist_ok=True)
    parameters = lt.add_torrent_params()
    parameters.ti = lt.torrent_info(metadata)
    parameters.save_path = str(directory)
    parameters.flags = ISOLATED | flags
    return session.add_torrent(parameters)


def transports(handles):
    connected = utp = 0
    for handle in handles:
        for peer in handle.get_peer_info():
            if not peer.flags & CONNECTING:
                connected += 1
                utp += bool(peer.flags & UTP_SOCKET)
    return {"connected": connected, "utp": utp}


def seeds(config):
    """Complete peers that announce to the tracker and wait for the client to connect."""
    sessions, handles = [], []
    for address in config["addresses"]:
        session = open_session(address, config["allowed"])
        sessions.append(session)
        handles.append(add(session, config["torrent"], config["directory"], lt.torrent_flags.seed_mode))
    reply({"ready": len(handles)})
    for _ in sys.stdin:
        uploaded = [handle.status().total_payload_upload for handle in handles]
        reply({**transports(handles), "uploaded": sum(uploaded), "contributing": sum(map(bool, uploaded))})


class Fetch:
    """One directed download from the client, timed from the first connection attempt."""

    def __init__(self, session, torrent, directory, client):
        self.session, self.directory, self.client = session, Path(directory), client
        self.name = torrent["name"]
        self.handle = add(session, torrent["bare"], directory)
        self.row = {"name": self.name, "connected_s": None, "first_data_s": None, "complete_s": None, "bytes": 0}
        self.started = None

    def connect(self):
        self.started = self.dialed = time.monotonic()
        self.handle.connect_peer(self.client)

    def poll(self):
        now = time.monotonic()
        elapsed = round(now - self.started, 3)
        status = self.handle.status()
        self.row["bytes"] = status.total_payload_download
        if status.num_peers and self.row["connected_s"] is None:
            self.row["connected_s"] = elapsed
        if status.total_payload_download and self.row["first_data_s"] is None:
            self.row["first_data_s"] = elapsed
        if status.is_seeding:
            self.row["complete_s"] = elapsed
            return True
        if not status.num_peers and now - self.dialed > 2:
            self.dialed = now
            self.handle.connect_peer(self.client)
        return False

    def close(self):
        self.session.remove_torrent(self.handle)
        shutil.rmtree(self.directory, ignore_errors=True)
        return self.row


def settle(fetches, timeout, interval):
    """Polls every fetch until it completes or its own timeout expires."""
    active = list(fetches)
    while active:
        active = [item for item in active if not (item.poll() or time.monotonic() - item.started > timeout)]
        time.sleep(interval)


def leech(config):
    """Many independent leechers of one torrent that can reach only the client."""
    client = tuple(config["client"])
    fetches = [
        Fetch(open_session(address, config["allowed"]), config["torrent"], Path(config["directory"]) / address, client)
        for address in config["addresses"]
    ]
    reply({"ready": len(fetches)})
    sys.stdin.readline()
    peak = {"connected": 0, "utp": 0}
    finished = threading.Event()

    def watch():
        while not finished.wait(1):
            seen = transports([item.handle for item in fetches])
            if seen["connected"] > peak["connected"]:
                peak.update(seen)

    watcher = threading.Thread(target=watch)
    watcher.start()
    for item in fetches:
        item.connect()
    settle(fetches, config["timeout"], 0.05)
    finished.set()
    watcher.join()
    reply({"peak": peak, "leechers": [item.row for item in fetches]})
    sys.stdin.readline()
    for item in fetches:
        item.close()


def probe(config):
    """Each probe is a new peer asking for one torrent; at most `concurrency` run at a time."""
    client, rows = tuple(config["client"]), []
    addresses = config["addresses"]
    waiting = list(config["torrents"])[::-1]
    shared = None if config["fresh"] else open_session(addresses[0], config["allowed"])
    active, index = [], 0
    reply({"ready": len(waiting)})
    sys.stdin.readline()
    while waiting or active:
        while waiting and len(active) < config["concurrency"]:
            session = shared or open_session(addresses[index % len(addresses)], config["allowed"])
            item = Fetch(session, waiting.pop(), Path(config["directory"]) / str(index), client)
            index += 1
            item.connect()
            active.append(item)
        remaining = []
        for item in active:
            if item.poll() or time.monotonic() - item.started > config["timeout"]:
                rows.append(item.close())
            else:
                remaining.append(item)
        active = remaining
        time.sleep(0.02)
    reply({"probes": rows})


if __name__ == "__main__":
    {"leech": leech, "probe": probe, "seeds": seeds}[sys.argv[1]](json.loads(Path(sys.argv[2]).read_text()))

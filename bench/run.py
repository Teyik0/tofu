"""Runs selected cases for both clients and writes every raw sample as JSON."""

import argparse
import http.client
import json
import os
import platform
import re
import shutil
import subprocess
import time
import traceback
from pathlib import Path
from types import SimpleNamespace

import payload
import system
from clients import CLIENTS
from scenarios import SCENARIOS, describe

MIB, GIB = 2**20, 2**30

PLANS = {
    "full": {
        "idle": 60, "limit": 1500, "plateau": 45, "probe_timeout": 10, "random": 20, "requests": 200,
        "rest": 10, "transfer_timeout": 300,
        "repetitions": {"download": 5, "import": 3, "seeding": 3, "upload": 5}, "warmups": 1,
        "download_bytes": 2 * GIB, "slow_download_bytes": 512 * MIB, "upload_bytes": {1: GIB, 50: 64 * MIB, 200: 16 * MIB},
        "sizes": [100, 300, 500, 1000], "import": 60, "warmup_size": 30, "peers": [1, 50, 200],
    },
    "smoke": {
        "idle": 5, "limit": 60, "plateau": 15, "probe_timeout": 5, "random": 3, "requests": 10,
        "rest": 2, "transfer_timeout": 60,
        "repetitions": {"download": 1, "import": 1, "seeding": 1, "upload": 1}, "warmups": 0,
        "download_bytes": 256 * MIB, "slow_download_bytes": 128 * MIB, "upload_bytes": {1: 128 * MIB, 50: 8 * MIB, 200: 2 * MIB},
        "sizes": [40, 60], "import": 45, "warmup_size": 0, "peers": [1, 50, 200],
    },
}
# One profiled Tofu process per case. Profiling costs time, so these numbers are not a benchmark.
PLANS["diagnose"] = {
    **PLANS["full"], "sizes": [1000], "warmups": 0, "clients": [("tofu", "defaults")],
    "repetitions": {"download": 1, "import": 1, "seeding": 1, "upload": 1},
}
# Two builds of Tofu on one machine: what a change does, without qBittorrent.
PLANS["compare"] = {
    **PLANS["full"], "sizes": [100, 300, 1000], "restart": True,
    "clients": [("tofu-base", "defaults"), ("tofu", "defaults")],
}
ORDER = [("tofu", "defaults"), ("qbittorrent", "defaults"), ("tofu", "tuned"), ("qbittorrent", "tuned")]
CONTROL = [("qbittorrent-ubuntu", "tuned")]


def cases(plan):
    """Every case of a profile, keyed by the identifier used in the reports."""
    table = {}
    for size in plan["sizes"]:
        table[f"seeding-{size}"] = {
            "scenario": "seeding", "torrents": size, "rtt_ms": 0, "restart": plan.get("restart") or size == max(plan["sizes"]),
        }
    table[f"import-{plan['import']}"] = {
        "scenario": "import", "torrents": plan["import"], "rtt_ms": 0,
    }
    for peers in plan["peers"]:
        for rtt in (0, 50):
            table[f"download-{peers}-peers-{rtt}ms"] = {
                "scenario": "download", "peers": peers, "rtt_ms": rtt, "storage": "memory",
                "payload": "slow-download" if peers == 1 and rtt else "download",
            }
            table[f"upload-{peers}-leechers-{rtt}ms"] = {
                "scenario": "upload", "leechers": peers, "rtt_ms": rtt,
            }
    table["download-1-peers-0ms-disk"] = {
        "scenario": "download", "peers": 1, "rtt_ms": 0, "storage": "disk", "payload": "download",
    }
    return table


def environment(cpus):
    model = re.search(r"model name\s*: (.+)", Path("/proc/cpuinfo").read_text())
    packages = subprocess.run(
        ["dpkg-query", "-W", "-f", "${Package} ${Version}\n",
         "opentracker", "qbittorrent-nox", "python3-libtorrent", "libtorrent-rasterbar2.0t64", "iproute2"],
        capture_output=True, text=True, check=False,
    ).stdout.splitlines()
    root = Path(os.environ["BENCH_TOFU_ROOT"])
    return {
        "base": os.environ.get("BENCH_BASE"),
        "commit": os.environ.get("GITHUB_SHA"),
        "cpu_count": os.cpu_count(),
        "cpu_model": model.group(1) if model else None,
        "cpu_split": cpus,
        "image": f"{os.environ.get('ImageOS')} {os.environ.get('ImageVersion')}",
        "kernel": platform.release(),
        "memory_mib": round(os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / MIB),
        "packages": packages,
        "qbittorrent_sha256": payload.file_sha256(Path(os.environ["BENCH_QBITTORRENT"])),
        "run_id": os.environ.get("GITHUB_RUN_ID"),
        "tofu": {
            "bun": subprocess.run(
                [os.environ["BENCH_BUN"], "--revision"], capture_output=True, text=True, check=True
            ).stdout.strip(),
            "engine_sha256": payload.file_sha256(
                next(root.glob("node_modules/@zigtorrent/sdk/native/linux-x64/zigtorrent.node"))
            ),
            "server_sha256": payload.file_sha256(root / ".furin/build/bun/server.js"),
            "version": json.loads((root / "package.json").read_text())["version"],
            "zigtorrent_sdk": os.environ.get("BENCH_SDK")
            or json.loads((root / "package.json").read_text())["dependencies"]["@zigtorrent/sdk"],
        },
    }


def prepare_payloads(bench, selected):
    def create(where, name, size, piece, seed):
        return payload.create(where, bench.scratch / "metadata", name, size, piece, system.TRACKER_URL, seed)

    count = max((case.get("torrents", 0) for case in selected.values()), default=0)
    if count:
        bench.library = [
            create(bench.disk / "library", f"seed-{index:04}.bin", MIB, 65_536, index)
            for index in range(count)
        ]
    for name in {case["payload"] for case in selected.values() if case["scenario"] == "download"}:
        size = bench.plan["slow_download_bytes" if name == "slow-download" else "download_bytes"]
        bench.payloads[name] = create(bench.memory / "source", f"{name}.bin", size, MIB, size)
    for count in {case["leechers"] for case in selected.values() if case["scenario"] == "upload"}:
        bench.payloads[f"upload-{count}"] = create(
            bench.memory / "source", f"upload-{count}.bin", bench.plan["upload_bytes"][count], 262_144, 200_000 + count
        )


def measure(bench, identifier, case, client_name, variant, repetition):
    sample = {
        "case": identifier, "client": client_name, "variant": variant, "repetition": repetition,
        "warmup": repetition < bench.plan["warmups"], "started_at": time.time(), "load_average": os.getloadavg(),
    }
    if sample["warmup"] and case["scenario"] == "seeding":
        case = {**case, "restart": False, "torrents": min(case["torrents"], bench.plan["warmup_size"])}
    client = CLIENTS[client_name](variant, bench.disk / "client", bench.cpus["client"])
    if bench.profiles:
        client.profiles = bench.profiles / identifier
    print(f"::group::{identifier} {client_name} {variant} #{repetition}", flush=True)
    started = time.monotonic()
    try:
        bench.tracker.restart()
        SCENARIOS[case["scenario"]](bench, client, case, repetition, sample)
        sample["status"] = "ok"
    except system.HarnessError as error:
        sample |= {"status": "harness-error", "error": str(error)}
    except (system.ClientError, OSError, http.client.HTTPException) as error:
        sample |= {"status": "failed", "error": f"{type(error).__name__}: {error}"}
    except Exception:
        sample |= {"status": "harness-error", "error": traceback.format_exc()}
    finally:
        sample["log_tail"] = client.log_tail() if sample.get("status") != "ok" else ""
        try:
            sample.setdefault("final_shutdown", client.stop())
        except OSError as error:
            sample["final_shutdown"] = {"error": str(error)}
        client.cgroup.kill()
    sample["seconds"] = round(time.monotonic() - started, 1)
    shown = {name: value for name, value in sample.items() if name not in ("settings", "log_tail")}
    print(json.dumps(shown, default=str)[:6000])
    print("::endgroup::")
    print(f"{identifier} {client_name} {variant} #{repetition}: {sample['status']} in {sample['seconds']} s "
          f"{sample.get('error', '')[:300]}", flush=True)
    return sample


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--profile", choices=PLANS, default="smoke")
    parser.add_argument("--cases", required=True, help="Comma-separated identifiers, or prefixes ending in *")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--budget-minutes", type=float, default=300)
    arguments = parser.parse_args()
    plan = PLANS[arguments.profile]
    table = cases(plan)
    wanted = arguments.cases.split(",")
    selected = {
        name: case for name, case in table.items()
        if any(name == item or (item.endswith("*") and name.startswith(item[:-1])) for item in wanted)
    }
    if not selected:
        parser.error(f"No case matches; available: {', '.join(table)}")

    root = Path(os.environ["RUNNER_TEMP"]) / "bench"
    memory = Path("/dev/shm/bench")
    for directory in (root, memory):
        shutil.rmtree(directory, ignore_errors=True)
        directory.mkdir(parents=True)
    cpus = system.cpu_split()
    os.sched_setaffinity(0, cpus["peers"])
    bench = SimpleNamespace(
        cpus=cpus, disk=root, library=[], memory=memory, payloads={}, plan=plan,
        profiles=arguments.output.resolve().parent / "profiles" if arguments.profile == "diagnose" else None,
        scratch=memory / "scratch",
        tracker=system.Tracker(cpus["peers"], root / "tracker"),
    )
    bench.scratch.mkdir()
    result = {"schema": 1, "profile": arguments.profile, "plan": plan, "cases": selected,
              "environment": environment(cpus), "samples": []}
    print(json.dumps(result, indent=2, default=str), flush=True)
    prepare_payloads(bench, selected)
    bench.tracker.torrents = [item.info_hash for item in (*bench.library, *bench.payloads.values())]
    result["payloads"] = {name: describe(item) for name, item in bench.payloads.items()}
    result["rtt_ms"] = {}
    deadline = time.monotonic() + arguments.budget_minutes * 60

    def save():
        arguments.output.write_text(json.dumps(result, default=str))

    try:
        for identifier, case in selected.items():
            system.set_rtt(case["rtt_ms"])
            result["rtt_ms"][identifier] = system.measured_rtt_ms()
            repetitions = plan["warmups"] + plan["repetitions"][case["scenario"]]
            order = plan.get("clients") or ORDER + (CONTROL if case["scenario"] in ("download", "upload") else [])
            for repetition in range(repetitions):
                for client_name, variant in order if repetition % 2 == 0 else order[::-1]:
                    if time.monotonic() > deadline:
                        result["samples"].append({
                            "case": identifier, "client": client_name, "variant": variant,
                            "repetition": repetition, "warmup": repetition < plan["warmups"],
                            "status": "skipped", "error": "The job's time budget ran out",
                        })
                    else:
                        result["samples"].append(measure(bench, identifier, case, client_name, variant, repetition))
                    save()
    finally:
        bench.tracker.stop()
        save()
    broken = [row for row in result["samples"] if row["status"] in ("harness-error", "skipped")]
    if broken:
        raise SystemExit(f"{len(broken)} samples have a harness problem")


if __name__ == "__main__":
    main()

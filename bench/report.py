"""Merges raw result files into medians with their spread, as Markdown."""

import json
import re
import statistics
import sys
from pathlib import Path

SEEDING = [
    ("Adds that never succeeded", "load.failed", 0),
    ("Add attempts repeated", "load.retried", 0),
    ("Client says ready", "ready.ready_claimed", 0),
    ("Announced to the tracker", "ready.announced_now", 0),
    ("Announced at least once", "ready.announced_ever", 0),
    ("Served the full sweep", "sweep.served", 0),
    ("Load time, s", "load.seconds", 1),
    ("All announced after, s", "ready.all_announced_s", 1),
    ("All ready after, s", "ready.all_ready_s", 1),
    ("RSS without torrents, MiB", "empty.rss_mib", 0),
    ("RSS, MiB", "idle.rss_mib", 0),
    ("PSS, MiB", "idle.pss_mib", 0),
    ("Anonymous memory, MiB", "idle.anonymous_mib", 0),
    ("Threads", "idle.threads", 0),
    ("RSS after the sweep, MiB", "after_sweep.rss_mib", 0),
    ("Idle CPU, % of one core", "idle.cpu_percent_of_one_core", 2),
    ("Random seeds that served", "random_seed.served", 0),
    ("Random seeds asked", "random_seed.asked", 0),
    ("Random seed, first data, s", "random_seed.first_data_median_s", 2),
    ("Full state API p50, ms", "primary_latency.p50_ms", 1),
    ("Full state API p95, ms", "primary_latency.p95_ms", 1),
    ("Full state size, KiB", "primary_latency.kib", 0),
    ("Shutdown, s", "shutdown.seconds", 1),
    ("Restart until API answers, s", "restart.api_s", 1),
    ("Restart until all listed, s", "restart.listed_s", 1),
    ("Restart until all claimed ready, s", "restart.all_ready_s", 1),
    ("Restart until none is pending, s", "restart.all_settled_s", 1),
    ("Restart until all announced, s", "restart.all_announced_s", 1),
    ("Announced after restart", "restart.announced_now", 0),
]
TRANSFER = [
    ("Throughput, MiB/s", "mib_s", 1),
    ("Steady window, MiB/s", "steady_mib_s", 1),
    ("Client CPU, s per GiB", "cpu_s_per_gib", 2),
    ("Peers connected at peak", "peak_connected", 0),
    ("Of which uTP", "peak_utp", 0),
    ("Threads at the end", "resources.threads", 0),
    ("Peak RSS, MiB", "resources.peak_rss_mib", 0),
    ("Leechers completed", "completed_leechers", 0),
    ("Median leecher time, s", "leecher_median_s", 1),
    ("Peers' share of their CPUs", "peers_cpu_share", 2),
]
COLUMNS = [
    ("tofu-base", "defaults"),
    ("tofu", "defaults"), ("qbittorrent", "defaults"), ("tofu", "tuned"), ("qbittorrent", "tuned"),
    ("qbittorrent-ubuntu", "tuned"),
]
PRIMARY = {"tofu": "state", "tofu-base": "state"}


def read(sample, path):
    for part in path.split("."):
        sample = sample.get(part) if isinstance(sample, dict) else None
    return sample


def summarize(values, digits):
    if not values:
        return "–"
    middle = f"{statistics.median(values):.{digits}f}"
    low, high = f"{min(values):.{digits}f}", f"{max(values):.{digits}f}"
    return middle if low == high else f"{middle} ({low}–{high})"


def load(paths):
    documents = [json.loads(path.read_text()) for path in paths]
    for document in documents:
        for sample in document["samples"]:
            row = read(sample, f"latency.{PRIMARY.get(sample['client'], 'maindata_full')}")
            if row:
                sample["primary_latency"] = {**row, "kib": row["bytes"] / 1024}
    return documents


def table(case, samples, metrics):
    present = {(row["client"], row["variant"]) for row in samples}
    columns = [column for column in COLUMNS if column in present]
    header = "| Metric | " + " | ".join(f"{client} {variant}" for client, variant in columns) + " |"
    lines = [f"### {case}", "", header, "| --- |" + " ---: |" * len(columns)]
    grouped = [
        [row for row in samples if (row["client"], row["variant"]) == column and not row["warmup"]]
        for column in columns
    ]
    lines.append("| Samples measured to the end | " + " | ".join(
        f"{sum(row['status'] == 'ok' for row in rows)} of {len(rows)}" for rows in grouped
    ) + " |")
    for label, path, digits in metrics:
        cells = [[value for row in rows if (value := read(row, path)) is not None] for rows in grouped]
        if any(cells):
            shown = [
                summarize(values, digits) + (f" [{len(values)} of {len(rows)}]" if values and len(values) < len(rows) else "")
                for values, rows in zip(cells, grouped)
            ]
            lines.append(f"| {label} | " + " | ".join(shown) + " |")
    return lines + [""]


def report(documents):
    lines = ["# Tofu and qBittorrent-nox", "", "Median (minimum–maximum) of the measured repetitions. "
             "`[n of m]` marks a value that only some samples reached.", ""]
    for document in documents:
        host = document["environment"]
        engine = host["tofu"]["zigtorrent_sdk"]
        engine = engine if engine.startswith("https://") else engine[:12]
        lines.append(
            f"- {', '.join(document['cases'])}: {host['cpu_model']}, {host['cpu_count']} vCPU, {host['image']}, "
            f"Linux {host['kernel']}, commit `{(host['commit'] or 'local')[:12]}`, "
            + (f"compared with `{host['base'][:12]}`, " if host.get("base") else "")
            + f"Tofu {host['tofu']['version']} with zigtorrent SDK {engine}, "
            f"profile {document['profile']}, "
            f"RTT {', '.join(f'{value} ms' for value in document['rtt_ms'].values())}"
        )
    lines.append("")
    problems = []
    for document in documents:
        for name, case in document["cases"].items():
            rows = [row for row in document["samples"] if row["case"] == name]
            lines += table(name, rows, TRANSFER if case["scenario"] in ("download", "upload") else SEEDING)
            problems += [
                f"- {name}, {row['client']} {row['variant']} #{row['repetition']}"
                f"{' (warmup)' if row['warmup'] else ''}: **{row['status']}**, "
                f"{row['error'].strip().splitlines()[-1][:300] if row.get('error') else ''}"
                for row in rows if row["status"] != "ok"
            ]
    if problems:
        lines += ["## Samples that did not succeed", "", *problems, ""]
    return "\n".join(lines)


if __name__ == "__main__":
    found = sorted(
        (path for item in sys.argv[1:] for path in Path(item).rglob("results-*.json")),
        key=lambda path: [int(part) if part.isdigit() else part for part in re.split(r"(\d+)", path.name)],
    )
    print(report(load(found)))

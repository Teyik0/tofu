# Tofu against qBittorrent-nox

This benchmark answers one question: how far is Tofu from the reference desktop client, on the same
machine, with the same data and the same peers? A result where Tofu loses is a good result if it is
correct. The harness never changes runtime code and drives both clients only through their public HTTP
APIs.

## Run it

The [Benchmark workflow](../.github/workflows/bench.yml) runs on GitHub-hosted Linux runners and never
on normal pull requests. Start it manually once the workflow is on the default branch. Until then, push to a
`bench/**` branch: that runs `smoke`, and the head commit's message can choose something else.

| Manual input           | In the commit message         | Effect                                                     |
| ---------------------- | ----------------------------- | ---------------------------------------------------------- |
| `profile` = `full`     | `[bench full]`                | Every case with all repetitions, about five hours          |
| `profile` = `diagnose` | `[bench diagnose]`            | One Tofu sample per case with CPU and heap profiles        |
| `cases`                | `[bench cases=download-1-*]`  | Only these cases, in one job                               |
| `sdk`                  | `[bench sdk=<commit or URL>]` | Another engine: a zigtorrent commit, or an SDK tarball URL |

`diagnose` explains a result and never measures one: profiling slows Tofu down.
A zigtorrent commit is built on the runner with the same `ReleaseSafe` setting as the published addon. The report names the
engine that was measured.

Every job uploads its raw samples as `bench-results-<name>`, and the final job uploads the merged
report. To rebuild the tables from downloaded artifacts:

```sh
python3 bench/report.py <directory with results-*.json>
```

## Setup

| Part        | Choice                                                                                              |
| ----------- | --------------------------------------------------------------------------------------------------- |
| Tofu        | The production server bundle of the checked-out commit, without the desktop window                  |
| qBittorrent | A pinned static `qbittorrent-nox` release, verified by SHA-256                                      |
| Control     | Ubuntu's older glibc `qbittorrent-nox`, tuned, in the transfer cases: the static build links musl   |
| Peers       | libtorrent-rasterbar from the Ubuntu packages, one session and one IP address per peer              |
| Tracker     | opentracker from the Ubuntu packages, restarted before every sample                                 |
| Network     | Two network namespaces joined by one veth pair, with no route to the internet                       |
| Latency     | `tc netem`, half of the round trip on each side; the measured RTT is stored with the results        |
| CPU         | The client and the peers are pinned to different physical cores                                     |
| Payloads    | Random bytes generated from fixed seeds; every completed download is checked with SHA-256           |
| Storage     | Transfers use a memory file system, except the `disk` case; seeded libraries are on the runner disk |

DHT, local discovery and port mapping are off in both clients. The peers accept TCP and uTP.

## Variants

- **defaults**: the settings each application ships with, plus a fixed port and the isolation above.
  qBittorrent's default queue keeps only 3 uploads active, so it parks the rest of a seeding library.
- **tuned**: the same limits for both. 2000 connections, 1000 per torrent, TCP only, no application queue,
  and in qBittorrent unlimited upload slots and eight parallel hash checks, like the import script.
  Tofu has no setting for its engine's own ceilings (active torrents, download peers, upload slots),
  so those stay as shipped.

Complete settings and versions are stored in every sample.

## Scenarios

**Import** adds 60 complete torrents through eight parallel API calls, and starts each one while others
already seed. Nothing is retried, so it shows what an ordinary import script gets.

**Seeding** loads N complete 1 MiB torrents that both clients must hash. Tofu receives them in the most
favorable supported way: verified while paused, retried when refused, then resumed together. It then
records:

- _Client says ready_: torrents the client itself reports as seeding.
- _Announced_: torrents for which the tracker knows a complete peer, read by scraping the tracker.
- _Served_: torrents that a neutral peer downloaded completely. The sweep connects directly to the
  client, 40 at a time, with 10 seconds for each.
- _Random seeds_: 20 torrents chosen with a fixed seed, each asked by a new peer, one after the other.
- Memory, threads and CPU of the process tree in a 60 second window without any API call or peer.
- The API that returns the state of every torrent, read four times per second on one connection.
- With the largest library, a clean shutdown and restart. The tracker forgets everything in between.

**Download** starts from an empty folder; the client finds 1, 50 or 200 seeds through the tracker.
**Upload** serves 1, 50 or 200 leechers that can reach only the client, never each other.
Throughput is payload divided by the time from the request to completion. The steady window
covers 1% to 99% of the bytes on the client's network interface. CPU comes from the client's cgroup.

Each scenario runs one discarded warmup, then 3 (seeding, import) or 5 (transfer) repetitions. Every sample
uses a new profile and process, and the order of the clients is reversed on every repetition.

## Reading the results

The first full run is in [results/2026-12-27.md](results/2026-12-27.md). Two of its download cases were repeated with an
unreleased engine in [results/2026-12-27-zigtorrent-pr3.md](results/2026-12-27-zigtorrent-pr3.md).

- `failed` means that the client did not finish or reported an error. The sample stays in the raw file
  and in the report, with the partial values it reached.
- _Samples measured to the end_ says nothing about quality: a seeding sample counts even when the client
  leaves most torrents inactive. Read _Announced_ and _Served_ for that.
- `harness-error` and `skipped` say nothing about a client, and make the job fail.
- When _Peers' share of their CPUs_ is close to 1, the peers were the limit and the real client may be faster.
- Hosted runners are shared virtual machines. Compare columns of the same case, which ran on one
  machine; do not compare absolute numbers between jobs or runs.
- RSS includes the files that a process maps. libtorrent maps the files it transfers, so qBittorrent's RSS grows with
  the payload, up to 2 GiB in the downloads, without being memory that the system cannot take back. _Anonymous memory_
  in the seeding cases excludes mapped files.
- qBittorrent answers an add at once and hashes later. Compare its _All ready after_ with Tofu's _Load time_, which
  includes hashing.
- Tofu's web server waits five seconds after SIGTERM for load balancers. The harness stops Tofu with
  SIGINT, which skips that wait; the desktop application does not have it.
- With uTP, the sender controls the speed: libtorrent when the client downloads, the client when it uploads.
- Kernel network work done in interrupts is not charged to a client.

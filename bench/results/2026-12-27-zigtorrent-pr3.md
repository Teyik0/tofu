# Engine comparison of 27 December 2026: zigtorrent pull request 3

This run repeats two download cases with an unreleased engine. It is not a baseline and no Tofu release contains this engine.

| Item             | Version                                                                                                                          |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Run              | [52156165712](https://github.com/Teyik0/tofu/actions/runs/52156165712), full profile, two cases                                  |
| Tofu and harness | Commit `b7e91f96`: Tofu 0.6.0                                                                                                    |
| Engine           | zigtorrent commit `31adb62693ba`, the head of [pull request 3](https://github.com/Teyik0/zigtorrent/pull/3), built on the runner |
| qBittorrent      | 5.3.2 with libtorrent 2.0.16, static build. Control: Ubuntu's 4.6.3                                                              |
| Machine          | AMD EPYC 7763, 4 vCPU                                                                                                            |

The baseline ran Tofu 0.5.1 on other virtual machines, with another CPU model for 50 peers. Compare each Tofu value with qBittorrent's value in the same run.

| Tuned variants, 50 ms of latency | Tofu, MiB/s | qBittorrent, MiB/s | Tofu as a share of qBittorrent |
| -------------------------------- | ----------: | -----------------: | -----------------------------: |
| 1 peer, SDK 0.1.3 (baseline)     |         9.6 |               55.2 |                           17 % |
| 1 peer, pull request 3           |        63.2 |               55.2 |                          114 % |
| 50 peers, SDK 0.1.3 (baseline)   |       133.6 |              371.6 |                           36 % |
| 50 peers, pull request 3         |       307.9 |              407.2 |                           76 % |

## download-1-peers-50ms

| Metric                      |    tofu defaults | qbittorrent defaults |       tofu tuned | qbittorrent tuned | qbittorrent-ubuntu tuned |
| --------------------------- | ---------------: | -------------------: | ---------------: | ----------------: | -----------------------: |
| Samples measured to the end |           5 of 5 |               5 of 5 |           5 of 5 |            5 of 5 |                   5 of 5 |
| Throughput, MiB/s           | 63.2 (61.6–64.8) |     18.7 (18.0–19.0) | 63.2 (63.2–64.8) |  55.2 (55.2–57.7) |         56.6 (55.3–57.9) |
| Steady window, MiB/s        | 76.0 (75.3–76.6) |                 19.9 | 75.7 (75.1–76.6) |  74.0 (73.1–74.3) |         74.8 (73.8–75.1) |
| Client CPU, s per GiB       | 3.02 (3.00–3.07) |  10.39 (10.21–10.68) | 2.99 (2.98–3.03) |  3.66 (3.63–3.78) |         2.56 (2.54–2.57) |
| Peers connected at peak     |                1 |                    1 |                1 |                 1 |                        1 |
| Of which uTP                |                0 |                    1 |                0 |                 0 |                        0 |
| Threads at the end          |       24 (23–24) |                   20 |       22 (21–22) |                20 |                       21 |
| Peak RSS, MiB               |    142 (141–148) |                  537 |    141 (140–143) |     539 (538–540) |            550 (549–552) |
| Peers' share of their CPUs  |             0.06 |                 0.06 |             0.06 |  0.05 (0.04–0.05) |         0.05 (0.05–0.06) |

## download-50-peers-50ms

| Metric                      |       tofu defaults | qbittorrent defaults |          tofu tuned |   qbittorrent tuned | qbittorrent-ubuntu tuned |
| --------------------------- | ------------------: | -------------------: | ------------------: | ------------------: | -----------------------: |
| Samples measured to the end |              5 of 5 |               5 of 5 |              5 of 5 |              5 of 5 |                   5 of 5 |
| Throughput, MiB/s           | 308.1 (307.9–309.7) |     49.6 (41.0–58.9) | 307.9 (299.0–311.8) | 407.2 (390.0–424.1) |      314.8 (290.8–398.0) |
| Steady window, MiB/s        | 411.2 (406.6–413.9) |     53.4 (44.9–64.3) | 396.4 (385.7–398.7) | 616.4 (592.8–631.0) |      597.5 (567.3–607.6) |
| Client CPU, s per GiB       |    4.94 (4.93–4.99) |  10.40 (10.27–10.60) |    5.17 (5.13–5.19) |    3.04 (3.02–3.09) |         2.93 (2.85–3.07) |
| Peers connected at peak     |                  40 |                   50 |                  50 |                  50 |                       50 |
| Of which uTP                |                   0 |                   50 |                   0 |                   0 |                        0 |
| Threads at the end          |                  71 |                   19 |          69 (69–70) |                  20 |                       21 |
| Peak RSS, MiB               |       160 (158–161) |     2080 (2079–2080) |       167 (164–171) |    2148 (2145–2152) |         2724 (2600–2786) |
| Peers' share of their CPUs  |    0.54 (0.53–0.55) |     0.30 (0.27–0.39) |    0.57 (0.55–0.59) |    0.64 (0.62–0.67) |         0.50 (0.46–0.62) |

<img src="public/tofu-icon.png" alt="Tofu" width="128" height="128">

# Tofu

A desktop torrent client with a clean interface, real transfer stats, and built-in anime tracking.

![All torrents, with live transfer details for the selected download](.github/assets/tofu-torrents.webp)

![Browsing anime with the AniList plugin](.github/assets/tofu-anilist.webp)

Built with **Bun · React · Furin · Electrobun · zigtorrent**, using **shadcn + Base UI**.

## ✨ Features

- **Add anything**: magnets, torrent URLs, `.torrent` files, drag and drop. Each destination gets its own tab and folder.
- **Search everywhere**: `Cmd+K` / `Ctrl+K` searches your torrents and every enabled source.
- **Full control**: queue, speed limits and schedules, file priorities, trackers, categories and tags, seeding limits, renames, and repair of missing data.
- **Reuse existing files**: seed another torrent from data you already have, through hardlinks, without downloading again.
- **Watch anywhere**: browse your library, play media, and sync AniList progress from another device.
- **Control it from an AI assistant**: Tofu is an MCP server. **Settings → Connections → Add an assistant** creates a token with the access you choose and the command that connects Claude Code.
- **Network options**: interface binding, HTTP CONNECT and SOCKS5 proxies, encryption, and IP filters.
- **Follow releases**: Nyaa, Tsundere-Raws, C411, V3X and RSS/Torznab feeds, with optional AniList automation.
- **Drive a Transmission daemon**: enable the Transmission plugin, connect a `transmission-daemon` RPC endpoint (both configured by administrators) and manage its torrents from the Transmission page, with session limits restricted to administrators.
- **Safe by default**: files are only deleted when you ask, and everything survives restarts.

Logs are written locally to `logs/` in the data directory (**Settings → General → Open logs folder**) and are never uploaded.

**Usage data** is off until you accept it. Tofu then sends one anonymous report per day to PostHog (EU): the Tofu version, operating system, architecture, whether the desktop app is used, and how often each error code occurred. A random installation ID, created when you accept and erased when you refuse, counts active installations. Reports never contain torrents, file names, paths, searches, trackers or accounts. **Settings → General → Privacy** previews the next report and changes your choice.

## 📦 Install

Download an installer from [Releases](https://github.com/Teyik0/Tofu/releases) (macOS Apple Silicon, Windows x64, Linux x64/ARM64). macOS Apple Silicon is the validated platform.

- **macOS**: move Tofu to Applications. Releases are not notarized; on first launch, open **System Settings → Privacy & Security → Open Anyway**. **Tofu → Set as default torrent app** handles `.torrent` files and magnet links.
- **Windows**: extract the whole ZIP, then run `Tofu-Setup.exe`.
- **Linux**: extract the `.tar.gz` and run `./installer`.

## 🧩 Plugins

Optional and disabled by default; enable them from **Plugins** in the sidebar.

| Plugin        | What it adds                                         |
| ------------- | ---------------------------------------------------- |
| Nyaa          | Torrent search and release feeds                     |
| Tsundere-Raws | Recent releases from the official JSON feed          |
| C411          | Torznab search with your API key                     |
| V3X           | Torznab search with your API key                     |
| AniList       | Track selected anime from Watching and Plan to Watch |

## 🛠️ Development

Requires **Bun 1.5.0+** and **Go 1.27.1+** (Tailscale helper). macOS needs Xcode Command Line Tools; Linux needs build-essential, GTK 3, WebKitGTK 4.1, Ayatana AppIndicator and librsvg.

```sh
git clone https://github.com/Teyik0/Tofu.git
cd Tofu
bun install
bun run dev          # native app + browser; --web for http://localhost:3000 only
```

```sh
bun run fix          # format and lint (Biome + GritQL rules in lint/)
bun check            # codegen, route types, tsc
bun run test         # integration tests in tests/
bun run build        # packaged app in .furin/electrobun/
```

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md) · [MIT License](LICENSE.md)

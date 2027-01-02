<img src="apps/desktop/public/tofu-icon.png" alt="Tofu" width="128" height="128">

# Tofu

A desktop torrent client with a clean interface, real transfer stats, and built-in anime tracking.

![All torrents, with live transfer details for the selected download](.github/assets/tofu-torrents.webp)

![Browsing anime with the AniList plugin](.github/assets/tofu-anilist.webp)

[Website and downloads](https://teyik0.github.io/tofu/)

Built with **Bun · React · Furin · Electrobun · zigtorrent**, using **shadcn + Base UI**.

## ✨ Features

- **Add anything**: magnets, torrent URLs, `.torrent` files, drag and drop. Each destination gets its own tab and folder.
- **Search everywhere**: `Cmd+K` / `Ctrl+K` searches your torrents and every enabled source.
- **Full control**: queue, speed limits and schedules, file priorities, trackers, categories and tags, seeding limits, renames, and repair of missing data.
- **Reuse existing files**: seed another torrent from data you already have, through hardlinks, without downloading again.
- **Move from qBittorrent**: import your torrents, categories, tags and limits without downloading or moving anything again.
- **Watch anywhere**: browse your library, play media, and sync AniList progress from another device.
- **Control it from an AI assistant**: Tofu is an MCP server. **Settings → Connections → Add an assistant** creates a token with the access you choose and the command that connects Claude Code.
- **Network options**: interface binding, HTTP CONNECT and SOCKS5 proxies, encryption, and IP filters.
- **Follow releases**: Nyaa, Tsundere-Raws, C411, V3X, RSS feeds and any Torznab indexer (Prowlarr, Jackett), with optional AniList automation.
- **Tidy finished downloads**: keep incomplete downloads in their own folder, move them to their final folder when they finish, and get a desktop notification or a webhook call.
- **Drive a Transmission daemon**: enable the Transmission plugin, connect a `transmission-daemon` RPC endpoint (both configured by administrators) and manage its torrents from the Transmission page, with session limits restricted to administrators.
- **Safe by default**: files are only deleted when you ask, and everything survives restarts.

Logs are written locally to `logs/` in the data directory (**Settings → General → Open logs folder**) and are never uploaded.

**Usage data** is off until you accept it. Tofu then sends one anonymous report per day to PostHog (EU): the Tofu version, operating system, architecture, whether the desktop app is used, and how often each error code occurred. A random installation ID, created when you accept and erased when you refuse, counts active installations. Reports never contain torrents, file names, paths, searches, trackers or accounts. **Settings → General → Privacy** previews the next report and changes your choice.

## 📦 Install

Download an installer from [Releases](https://github.com/Teyik0/Tofu/releases) (macOS Apple Silicon, Windows x64, Linux x64/ARM64). macOS Apple Silicon is the validated platform.

- **macOS**: move Tofu to Applications. Releases are not notarized; on first launch, open **System Settings → Privacy & Security → Open Anyway**. **Tofu → Set as default torrent app** handles `.torrent` files and magnet links.
- **Windows**: extract the whole ZIP, then run `Tofu-Setup.exe`.
- **Linux**: extract the `.tar.gz` and run `./installer`.

## 🐳 Docker

The image is not published yet. Build it from this repository:

```yaml
services:
  tofu:
    build: https://github.com/Teyik0/Tofu.git
    container_name: tofu
    environment:
      PUID: 1000 # the user and group that own your files
      PGID: 1000
      TZ: Europe/Paris
    ports:
      - 3031:3031
      - 6881:6881
      - 6881:6881/udp
    restart: unless-stopped
    volumes:
      - ./config:/config
      - ./data:/data # one mount for downloads and media, so files move without a copy
```

**First connection.** `docker logs tofu` shows a code. Open `http://<address of this machine>:3031/pair` and enter it: this browser becomes an owner. The code works once, for one hour. Five wrong tries that begin with its first three characters end it, other wrong codes do not count; restart the container for a new one. Everyone else needs an invitation from **Settings → Connections**, which also lists every owner and lets one owner remove another. When no owner is left, the log shows a new code.

| Variable          | Effect                                                                                                                                    |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `PUID`, `PGID`    | Account that runs Tofu, 1000 by default. `PUID=0` runs it as root: avoid it                                                               |
| `UMASK`           | Permissions of new files, `022` by default                                                                                                |
| `TOFU_PUBLIC_URL` | The address people use when it is a domain name, such as `https://tofu.example.com`                                                       |
| `TOFU_PAIR=1`     | Prints another owner code at **each** start, for a lost browser. Remove it once you are connected: anyone who reads the log could connect |

**Addresses.** Tofu answers at any IP address, at names without a dot (`nas`) and at names ending in `.local`, `.lan`, `.home.arpa` or `.internal`. It refuses every other name until `TOFU_PUBLIC_URL` names it, because a website could otherwise point its own name at your server. Behind a reverse proxy, set `TOFU_PUBLIC_URL`; the headers of a proxy are ignored without it. Tofu limits wrong codes per visitor. It knows visitors apart only when the proxy reaches it over loopback (`network_mode: host`); behind a proxy in another container, or two proxies in a row, everybody counts as one visitor. The printed code and invitation links keep working when that limit is reached.

**Plain HTTP** is readable by anyone on the same network, sessions included, and browsers refuse the built-in player there: copy a playback link into another player instead. Cookies are shared by every port of an address, so another service on the same machine receives them. Use HTTPS through a reverse proxy when you do not trust the network or those services, and always over the internet.

**An owner controls the container.** Owners choose any folder Tofu can write to, seed files from it, delete them, and make Tofu send requests to other machines on your network. Mount only what Tofu needs, never the Docker socket, and give owner access only to people you trust with those files. Administrators can only choose folders inside the storage locations, and cannot change the webhook address, but they can also make Tofu send requests, by adding a Transmission server. Restoring an old copy of `./config` brings back the owners of that time, even those removed since: check **Settings → Connections** afterwards.

Sonarr and Radarr connect from **Settings → Connections → Connect Sonarr or Radarr**, always with the password created there.

## 🧩 Plugins

Optional and disabled by default; enable them from **Plugins** in the sidebar.

| Plugin        | What it adds                                         |
| ------------- | ---------------------------------------------------- |
| Nyaa          | Torrent search and release feeds                     |
| Tsundere-Raws | Recent releases from the official JSON feed          |
| C411          | Torznab search with your API key                     |
| V3X           | Torznab search with your API key                     |
| AniList       | Track selected anime from Watching and Plan to Watch |

**Settings → Plugins → Torznab indexers** connects Prowlarr, Jackett or any other Torznab indexer, including on your local network: paste the indexer's Torznab address and API key. Tofu reads what the indexer supports and searches by season and episode when it can. The key stays on the server and is only sent to that indexer. Each search reads the first page of results, up to 100, in every category.

## 📥 When a download finishes

**Settings → Downloads** has a folder for incomplete downloads, off by default. Each tab can use the general setting, download directly to its folder, or use its own incomplete folder. New downloads stay there until they finish, then move and keep seeding. Tofu never overwrites a file: if the final folder is full, disconnected or already has a file with that name, the torrent keeps seeding from the incomplete folder, its details show the reason, and Tofu tries again. On drives without hard links, such as exFAT, FAT and some network folders, Tofu copies the file, checks the copy and only then removes the original.

The owner can also set a webhook address there. Tofu sends one `POST` request with a JSON body per torrent, the first time it completes, and not after a recheck, a restart or when you add data you already have:

```json
{
  "event": "torrent.completed",
  "id": "5f0c7a52-6a53-4e0e-9a3c-3d1f5f0f7f1e",
  "torrent": {
    "category": "Movies",
    "completedAt": 1798387200000,
    "contentPath": "/media/movies/Example.mkv",
    "files": 1,
    "infoHash": "0123456789abcdef0123456789abcdef01234567",
    "name": "Example.mkv",
    "pendingMoveTo": null,
    "savePath": "/media/movies",
    "size": 734003200,
    "tags": []
  }
}
```

`completedAt` is in milliseconds, and `size` and `files` count the selected files. `pendingMoveTo` is the final folder when the move had to be postponed. **Send a test** sends `"event": "test"` with `"torrent": null`. Any 2xx answer is a success. Each attempt times out after 10 seconds. Network errors and HTTP 408, 429 and 5xx answers are tried again up to 3 times, after about 1, 5 and 25 seconds, with the same `id`; redirects are not followed. Waiting retries are lost when Tofu closes, and an event is lost, never repeated, if Tofu stops at the moment a download finishes. A failure is shown in the settings and never affects the torrent.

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
bun run test         # integration tests in apps/desktop/tests/
bun run build        # packaged app in apps/desktop/.furin/electrobun/
```

The repository is a Bun workspace: the app lives in `apps/desktop` and its website in `apps/landing` (`bun run dev:landing`).

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md) · [MIT License](LICENSE.md)

# Changelog

Notable changes to Tofu are tracked here. Release tags follow the version in package.json.

## [Unreleased]

### Added

- Offer opt-in anonymous usage data: one daily report with the version, system and error counts, previewed in Settings → General. Nothing is sent before the owner accepts.
- Search and follow releases from the private tracker V3X with a personal API key that has the Torznab scope. Saved automation preferences and existing rules keep their sources; select V3X there to follow its releases automatically.
- Control transmission-daemon torrents over RPC from a dedicated Transmission page: list, add magnet links and torrent URLs, pause, resume, remove, choose files, request more peers, and adjust session speed, peer, share-ratio and idle-seeding limits. A detail panel shows files, trackers, peers, magnet links, dates and per-torrent limits. RPC servers and optional credentials are configured in Settings → Plugins, where Transmission is a plugin that can be turned off; installations with a configured server start with it enabled.
- Control torrents from an AI assistant through an MCP server at `/mcp` (protocol `2026-07-28` only): list, inspect, add, pause, resume and remove torrents, search releases and download one. Routes marked with the `mcp` macro become tools and keep their own validation and access checks. Settings → Connections creates a revocable token per assistant, limited to the access of its role; it also works on this computer while remote access is off.
- Right-click a torrent, or use its **⋯** button, to pause, rename, categorize, queue, verify, copy its magnet link or remove it. Renaming a torrent's file or folder now also changes the name shown in the library.

### Changed

- Rework the torrent details: a summary that follows the torrent's state, a compact piece bar, and files visible without scrolling, with playback, saving, renaming and priority on each file. Peers and trackers fit the panel without horizontal scrolling. The quick command line and the swarm map are removed; their actions are in the menu and the Settings tab.
- Replace the libtorrent engine with the vendored zigtorrent SDK (`20261206n`): DHT discovery, per-piece progress while verifying data, and µTP, WebRTC tracker and web seed transfers on Windows.
- Replace the vendored Furin archives with the published `@teyik0/furin@0.9.0-alpha.2` and `@teyik0/furin-electrobun@0.4.0` packages, and move to Elysia `2.0.0-rc.4`, `@elysia/eden@2.0.0-rc.1`, TypeBox `1.4.7` and Exact Mirror `1.2.7`. Electrobun is aligned on 2.0.6, the SDK the desktop integration pins. Desktop API routes await the asynchronous `desktop` context.
- Use local zigtorrent seeds for transfer test peers, remove the libtorrent test peer binding and its native build, and remove the legacy JavaScript torrent engine and its types from development dependencies.
- Remove the Jev/TypeSafe plugin and its settings, remote evaluations, and cache; migrate existing rules to local exact matching.
- Rebuild the integration suite around 15 essential API scenarios with real server processes, local peers, HTTP provider fixtures, and shared resource cleanup; cover missing-file recovery across restarts and remote permissions.
- Move stable release builds, signing, artifact preparation, and publication into GitHub Actions; use `bun run build` for local desktop builds.
- Update to Elysia `2.0.0-rc.7`, Drizzle `1.0.0-rc.6`, `@teyik0/furin@0.9.0-alpha.8`, Effect `4.2.1` and Electrobun 2.0.8. Elysia instances set `normalize: false`, and routes reject unknown input keys.
- Enforce project rules with Biome GritQL plugins and a check against new comments; `bun check` replaces `bun tscheck`.
- Log each API request as one evlog wide event through a project logger plugin: the level follows the response status, returned problems are recorded, closed streams report 499, and service failures during a request enrich its event instead of emitting a separate one. Update `@elysia/eden` to `2.0.0-rc.2`.
- Keep only `index.ts`, `service.ts`, `plugin.ts`, `model.ts` and `errors.ts` at the root of each API module, export the service first in `service.ts`, and enforce both with GritQL rules.
- Reject unknown input keys: API models use `v.strictObject`, TypeBox objects set `additionalProperties: false`, arrays are bounded, and every Elysia instance sets `allowUnsafeValidationDetails: true`. Replace prose project rules with GritQL lints (no try/catch in the API, named `Effect.fn` operations, Formisch forms, no plugin factories, no thrown route failures, Eden loader errors, integration-only tests).
- Reduce `AGENTS.md` to its verification line and remove the `tofu-verify` skill after a blinded ablation showed no quality difference; `bun check` now runs AniList codegen first, and a pre-commit job blocks changes to `src/lib/client.ts` and `patches/` without the owner's approval, and an evlog GritQL rule replaces the logging prose. Shorten the README to features, install, plugins and development commands.
- Install the zigtorrent SDK from npm (`@zigtorrent/sdk@0.1.2`) and remove the vendored archive. The engine refuses web seeds on local network addresses when a magnet link advertises them, and a started download reports `checking_files` until its existing files are scanned.
- Update to Elysia `2.0.0-rc.11`, `@teyik0/furin@0.9.0-alpha.18`, `@teyik0/furin-electrobun@0.5.0`, TypeBox `1.4.12`, evlog `2.41.0`, Base UI `1.10.0`, TypeScript `7.1.2` and Ultracite `8.4.1`, along with smaller dependency updates.
- Update the player engine to `libvlc-wasm@0.2.1`, which bounds its HTTP cache, and remove Tofu's patch. Tofu now stops the engine worker itself when a player waiting for missing data does not close within 500 ms.
- Require Bun 1.5.0 for development, CI and release builds. The desktop app keeps the Bun runtime that Electrobun 2.0.8 embeds.
- Rework the light theme: neutral surfaces, a white workspace without the green tint and glow, a clearer green and orange, visible row hover, and measured text colors at a contrast of 4.5:1 or more. Library folder icons are gray in both themes instead of sharing the upload color.
- Remove the menu bar under the window title on Windows. Its commands are in the sidebar and in Settings. **Quit Tofu** is now in **Settings → General** on every system. On Linux, **Settings → General → Set Tofu as default** now also covers magnet links.

### Fixed

- Show what you tick and type in forms. In the packaged app, **Also delete downloaded files** was taken into account but its checkbox stayed empty. The same happened to other checkboxes, such as **Add paused** and the options of a new torrent, and the name and folder typed for a new tab did not appear.
- Open Tofu with a click on its icon in the Windows system tray. The icon was a gray square without a name, and the commands of its menu did nothing.
- Remove the useless scrollbar along the right edge of the window on Windows and Linux. Pages were two pixels taller than the window.
- Keep public hybrid downloads (BitTorrent v1 and v2 in one file) running. They could freeze without an error when another client connected to Tofu, and pausing one could then block the app.
- Download a file that you select after a torrent reached its seeding limit. Tofu still took the torrent for complete, so resuming it paused it again at once.
- Checking many torrents with shared files at once no longer marks healthy ones as "missing or invalid". A check that the engine drops before it begins is started again instead of being read as a result.
- Start playing a file that is still downloading as soon as the requested part arrives. Each start and each seek waited until the next 16 MiB were downloaded too: on a source of 2 MiB/s, a seek now gives its first bytes after 0.75 seconds instead of 11. An episode that begins in the middle of a piece now also gets its first bytes ahead of the rest, two players of one file no longer take the priority from each other, and a finished file no longer waits for what another player is missing.
- Keep waiting for a slow source when a player asks for a part that is not there yet. The server closed the connection after about 10 seconds without data, so a seek could fail without a message. It now waits up to 90 seconds, then says that no peer sent this part.
- Slow the download down much less while a file is played. Each request of the player disconnected the peers for a moment: with a peer 50 ms away that sends 4 MiB/s, a torrent now keeps 4 MiB/s while a film plays instead of 2.4. Several players that start the same file together no longer receive errors, and a file played right after it is ticked waits until its data is in place.
- Repair a finished pack after one of its files was deleted. When Tofu had been restarted in between, **Repair** answered that the file was missing and did nothing. It now downloads that file again and leaves the others in place.
- Say that there is not enough memory when a torrent cannot start for this reason, instead of `OutOfMemory`.
- Keep downloads on a network share (SMB) running on Linux. The share changes the date of a file shortly after it is written, and Tofu stopped the torrent as "modified or truncated", at once, after a restart or in the middle of a pack. When the share dates a file again after a **Pause** or a quit, Tofu reads it once more and continues. A finished file whose date moved after the download is also read once more at the next start, so that a change made in that moment is found. In an unfinished pack, Tofu downloads nothing until this read ends. If a finished file was changed, the torrent stops with "Files changed" and your file stays as it is. A file that could not be written to the share in full is never marked as verified.
- Keep **Pause**, **Resume**, **Remove** and quitting quick while the end of a download is still being written to a slow drive or network share. They could be refused after about ten seconds. A move, Verify, Repair and Locate wait up to a minute for it. Data that Tofu could not confirm this way is read once more at the next start.
- Recognize folders and files by their exact number. On a Windows drive that has been in use for some time, two neighboring folders could look identical, so a torrent whose folder had been replaced could download into the other folder or delete files of the same name there. A move that was refused or interrupted could also take a neighboring file at the destination for Tofu's own copy and delete it, or delete the original. Existing torrents keep their folder and record the exact number at the next start.
- Keep every completed torrent working after a restart, however many you have. With more than 32, the others stayed on **Checking** for good and nobody could download from them. Tofu now checks all of them, a few at a time so that the app keeps answering, and seeds up to 224 at once on macOS and Linux and 28 on Windows. A checked torrent without a free place shows **Waiting to seed** and starts when another one stops. **Resume**, **Verify files** and **Force start** go ahead of the others, and waiting does not count as seeding time.
- Keep **Pause** and **Resume** quick after resuming hundreds of large torrents that were never verified. On Linux they could take more than a minute to answer, because all checks started at once. **Resume** on a torrent that waits for its check now also moves it ahead of the others.
- Download two torrents that have the same root folder, such as two parts of one season. The second one stopped with `WouldBlock` when a file of the first one was unselected, because both used the same hidden `.parts` file. Each torrent now has its own, and an existing one is renamed with its pieces. A torrent that stopped this way starts again after the update. An older version of Tofu does not find the renamed file and downloads those pieces again.
- Download torrents whose file names start with an invisible byte order mark. Tofu reported their files as missing.
- Start seeding again right after a restart instead of reading every completed torrent in full. The first start after this update still reads them once, to record what was checked. Data is also read again when that record is missing, for example after a crash that follows a download. A file whose size or date changed is reported as before.
- Download and seed hybrid torrents (BitTorrent v1 and v2 in one file). They stopped with `MissingPieceLayers`, from a `.torrent` file and from a magnet link. Tofu now keeps their original metadata, and no longer lists the padding files that these torrents contain. A torrent that only uses BitTorrent v2 is refused with that reason.
- Refuse a malformed `.torrent` file at once. A damaged or crafted file could freeze the whole app, for example one with a negative length, and one in a watched folder could freeze it again at every start.
- Contact a peer added by hand to a magnet link that is still waiting for its metadata. Tofu accepted the address but only used it after a restart.
- Protect a file that an earlier version let two torrents claim. Neither torrent can write to it or delete it, and each one names the other. Remove one of them and keep its files, then resume the other. Resuming a torrent in error now tries again.
- Refuse to add a removed torrent again when another torrent has claimed its kept files since. Both used to claim them, so the other torrent could fail at the next start and lose its files when the first one was removed with its data.
- Continue an unfinished torrent after Verify or Locate when all its downloaded data is intact. Tofu said that data was missing and asked for Repair. A file that holds none of the torrent's data stays as it is, and the torrent waits for Repair.
- Seed a finished pack again after a restart when a small file of it, such as a subtitle or `.nfo`, was not selected. Tofu looked for that file and showed "Storage unavailable". A torrent that an earlier version already stopped this way needs **Retry storage** once.
- Keep downloads on a FAT32 or exFAT drive running on macOS and Windows. These systems change the date of a file some seconds after it is written, and Tofu stopped the torrent as "modified or truncated" while it was running, after **Pause** or after a restart. Tofu reads such a file once more at the next start, in an unfinished pack before it downloads anything.
- Continue torrents on a USB stick or memory card formatted as FAT32 or exFAT. After a restart or after the drive was unplugged, Tofu took their files for other files and stopped with "Downloaded files were modified or truncated". A file that really changed or was replaced still stops its torrent. When the replaced file is on an exFAT drive under Linux, use Locate on the same folder first, then Repair. On Windows, a download that 0.6.4 or an earlier version saved on such a drive stops once more after the update: run Verify on it.
- Open Tofu at once when a drive comes back under a new identity, such as a USB stick on Linux. Tofu now reads its files in the background and shows **Verification** meanwhile. A file counts as verified only after it was read to the end.
- Let **Verify files**, **Repair download** and **Locate** finish on large files and slow drives. They stopped after 60 seconds, and Verify could then show the torrent as healthy without having read all of it. They now stop only after 60 seconds without progress. **Remove**, quitting, and **Pause** for the selected torrents or for all of them end such a check at once. The files are then read again before the torrent continues.
- Never run a removal again after it failed. A deletion refused because its drive was unplugged came back at the next start and could delete the files of a torrent kept or added again since, and the app did not open while the drive was missing. Only a removal interrupted by a crash now completes at the next start, for the exact torrent it was for.
- Open the app when an interrupted move, rename or repair of shared data cannot finish, for example because an old file changed since. Only the torrents it concerns stay stopped, with the reason, until **Retry storage** succeeds or the torrent is removed. Before it deletes a copy, Tofu checks that another one is in place with the expected size, but does not compare their contents. The other torrents of the same move start normally, and a torrent marked as shared only because of files left by the move can be written again.
- Keep seeding until a limit you set is reached. Seeding stopped silently after sharing twice the torrent's size, after 24 hours, or after seven times the download time, while the torrent still showed as seeding.
- Restart a torrent once after its files are moved or renamed. The queue could start it at the same moment, which left a complete torrent in error with "The torrent is already active".
- Start torrents that list more than 16 trackers: the first 16 are announced and the full list is kept. Previously such a torrent made adding others fail and stopped the app from opening at the next launch.
- Report a torrent the engine refuses as an error on that torrent instead of stopping startup, the queue and other additions.
- Show the app's standard spinner and one consistent label while an update downloads, and keep the button's color. The previous ring suggested a progress that the updater does not report.
- Keep more than five completed torrents seeding, and stop reporting their intact files as missing or invalid after a restart. The engine's own queue parked them before their check finished.
- Hide AniList and Transmission from the sidebar while their plugin is disabled, and update it live in every open window.
- Hide disabled sources from the source order in preferences and automation rules, keeping their saved rank for when they are enabled again.
- Stop making an automation wait for a better version from a disabled source.
- Keep the torrent worker available when an HTTPS source closes TCP without completing TLS shutdown in the embedded desktop runtime.
- Keep a download running when one peer sends corrupt data, or answers too slowly while a magnet link resolves, and stop losing UDP packets on Windows.
- Refuse local and private addresses for the `xs` metadata sources of magnet links, including after a redirect or a DNS answer. Behind a proxy, which resolves names itself, only literal addresses are checked.
- Update the zigtorrent SDK to `0.1.5`: a peer is no longer dropped when verifying and writing a piece to a slow disk takes longer than its timeout, and picking a system-reserved port on Windows no longer writes a stack trace to stderr. On Windows, a paused, removed or finished torrent also gives its memory back.
- Publish the result of background update checks to open windows, so the update button no longer spins indefinitely when the interface loads during the startup check.
- Show the state of an in-app update after each step: the update button now follows the download and offers the restart, and a failed download is logged and shown in its tooltip.
- Administrators can only choose folders inside the storage locations. A Transmission server asks for its password again when its address changes, and a removed device loses access at once.

## [0.2.7] - 2026-10-19

### Added

- Audio and subtitle track menus, keyboard seeking, and seek feedback in the media player.
- Live desktop update download progress in the sidebar and Updates panel.

### Changed

- Replace the torrent table with a compact list beside a persistent detail inspector on desktop, stacking the panels on smaller screens. Adapt file priorities, actions, and detail controls to the narrower inspector.
- Show destination paths in All torrents and search by torrent name, destination name, or path.
- Check desktop updates through the native update manifest when available, avoiding GitHub API rate limits.

### Fixed

- Open completed media with file caching for local playback.
- Limit Windows CI integration tests to two concurrent processes and allow more time for watch-mode server startup.
- Wait for completed disk writes and seeding verification in storage deletion and AniList download tests.

## [0.2.6] - 2026-10-18

### Added

- In-app media playback with VLC compiled to WebAssembly, including seeking, volume, fullscreen, embedded subtitles, and a system-player fallback.
- Stream incomplete torrent files through byte-range requests that wait for verified pieces without changing saved file priorities.
- Persistent local JSONL diagnostics for startup, shutdown, API mutations and failures, background services, and torrent storage errors, with credential redaction and 5 MiB rotation retaining three backups.
- An **Open logs folder** action in general desktop settings, and original filesystem error codes, stacks, and expected and observed directory identities in storage diagnostics.

### Fixed

- Bound media response sizes and the player's media cache to limit memory use during playback, and cancel pending streaming reads when transfers stop or become unavailable.
- Limit Windows release tests to two concurrent processes and install publisher dependencies before running the release script.

## [0.2.5] - 2026-10-13

### Added

- Torrent storage validation with **Repair download** and **Locate files** actions, preserving paused state and reporting missing, inaccessible, or replaced destinations without recreating them automatically.
- Download settings for deleting successfully imported `.torrent` files and controlling seeding connections, plus peer connection diagnostics.
- Source registration and automation integration APIs with persisted configuration, rule revisions, and retryable execution.

### Changed

- Compose database, torrent, automation, AniList, discovery, plugin, Jev, and update services through Elysia plugins, replacing the central application host with explicit dependency and lifecycle ownership.
- Separate automation policy and persistence from release discovery and execution, and keep management endpoints separate from service plugins.
- Reorganize AniList library controls, cards, episode panels, and list editing, with improved release matching.
- Use Elysia typed problem responses for API failures and Furin's native workflow runner for desktop smoke checks.
- Publish torrent telemetry only while a browser is subscribed, while retaining background persistence, storage checks, and state-change notifications.

### Fixed

- Drain torrent storage before bounded network shutdown so transfer state persists cleanly.
- Dispose initialized resources after startup failures and route-type generation, and preload the native host for desktop builds.

## [0.2.4] - 2026-10-11

### Added

- Global search with `Cmd+K` / `Ctrl+K` across torrents, destination threads, and enabled release sources, with release review and destination selection before downloading.
- AniList list editing with queued autosave for status, progress, score formats, custom lists, advanced scores, dates, notes, repeat counts, and favorites.
- Cover-derived AniList preview colors, list status indicators, unread airing counts, multiple-format catalog filters, and episode downloads without adding anime to a personal list.
- Plugin credential validation and links to API key pages; C411 accepts either an API key or a Torznab URL.
- Short synthesized sound cues when torrents are added or removed.

### Changed

- Default new automation rules to 1080p/720p, H.264/H.265, and VOSTFR/MULTI preferences.

### Fixed

- Match multi-part anime releases against episode offsets from library history, and recognize more parenthesized episode numbers and French subtitle patterns in feeds.

## [0.2.3] - 2026-10-10

### Fixed

- Allow prepared desktop updates to restart after torrent state is saved, without Furin's ordinary quit handler cancelling the native update handoff.
- Cover update handoff through the real Furin desktop host with a real peer transfer and verify downloaded bytes survive engine shutdown and reopening.
- Bundle the native host's torrent parser so installed apps start without repository dependencies, and run native smoke tests from an isolated copy of the application.

## [0.2.2] - 2026-10-10

### Added

- Public AniList catalog browsing without an account, with search, pagination, grid and list views, and sorting by popularity, score, trending, favorites, date added and release date.
- AniList filters for included and excluded genres and tags, airing status, country, source material, streaming providers, release years, episode counts, duration and doujin titles.
- Anime hover previews with studio information, scores, formats, genres and next-episode countdowns based on actual airing timestamps, with season and partial-date fallbacks.
- Persistent AniList list caching for immediate local reads and offline access, shared concurrent refreshes, background stale refreshes and retry backoff after provider failures.
- Public API coverage for the isolated torrent engine, AniList cache and catalog, Jev title fallbacks, API composition, theme rendering and section routes; opt-in native workflows for preferences, themes and catalog navigation.

### Changed

- Run WebTorrent in a dedicated Bun Worker behind a typed command bridge, keeping dashboard and health reads responsive during peer handshakes while retaining real statistics and durable lifecycle behavior.
- Move application persistence to typed Drizzle tables over Bun SQLite, with idempotent migrations that preserve existing databases, preferences, credentials, transfers and legacy thread data.
- Declare Sync configuration in `src/sync.ts` and use Furin's native Drizzle adapter, preserving the existing journal file and namespace and supporting transactional SQL mutations.
- Organize the API into feature modules with HTTP handlers, validation models and services, shared infrastructure under `src/api/lib`, and direct Elysia plugin composition instead of API factories and repeated dependency wrappers. Declare the shared `/api` prefix once on the root API plugin.
- Reuse one isomorphic API client: direct Eden plugin transport on Bun and same-origin credentialed requests in the browser. Page loaders call the client and check responses directly, without page-data wrappers.
- Render all torrents directly at `/`, move individual threads to `/thread/:id`, and keep AniList at `/anilist`, removing the redundant library directory and home redirect.
- Split Options into General, Appearance, Downloads and Updates routes under `/options`, and Plugins into Installed, Sources, Intelligence and Integrations routes under `/plugins`.
- Keep navigation and unsaved drafts in persistent Options and Plugins layouts while mounting only the active section's controls. Remove hidden-panel monoliths and the application shell's eager plugin-editor import.
- Use a shared theme provider initialized from saved dashboard preferences. Resolve light, dark and system appearance through the document's `data-theme` attribute and CSS, including before hydration and after system appearance changes.
- Consolidate native app metadata, associations, icons, signing and packaging settings in `furin.config.ts`, removing redundant root Electrobun and Hutch configuration files and the custom build wrapper.
- Call the Furin Electrobun CLI directly for desktop development and builds, with separate Tofu resource preparation and release installer naming. Use its generated bundle and artifact directories directly, and package the isolated worker with Bun's file loader and a single native dependency installation.
- Delegate desktop loopback restrictions and native session protection to Furin Electrobun instead of maintaining a duplicate application request guard.
- Move all artwork, source images, proposals and native icon sizes into `public`, update configuration and icon-generation paths, and remove the extra `assets` directory.
- Use `bun check` for repository type checking and update developer documentation for the new API, persistence, Worker and route structure.

### Fixed

- Build release bundles before type checking and testing so clean runners have the Electrobun Hutch SDK available.
- Prevent large AniList libraries from exceeding deferred route-frame limits by loading list state through ordinary JSON transport while keeping torrent details deferred.
- Search anime romaji titles first and fall back to English when no release passes matching requirements, consistently across previews, baseline exclusions and scheduled automation checks.
- Exclude Jev matches below 75% confidence from previews and automation decisions while retaining explicit review for uncertain eligible matches.
- Preserve option drafts and unsaved plugin credentials across section navigation, and return to the originating workspace when leaving either route family.
- Keep saved theme preferences available during server rendering and propagate preference changes across windows without a separate theme bootstrap script or JavaScript media listener.
- Align CI and release builds on Bun 1.4.3, matching the minimum version required by `bun check`.
- Run Furin and Electrobun CLI entrypoints directly with Bun to bypass Windows binary launcher remapping failures.
- Finalize SQLite prepared statements when their owning service shuts down, releasing Windows file locks before temporary directory cleanup.
- Wait for the hot reload test's readiness file before reading it to avoid startup races on slower CI runners.
- Preserve LF endings in GraphQL snapshots so Windows checkouts retain their recorded checksums.
- Temporarily skip blocked-request cancellation tests on Windows because Bun 1.4.3 can crash during their teardown; retain coverage on macOS and Linux.
- Generate Furin route and asset declarations before type checking on clean checkouts, without starting the development server.

## [0.2.1] - 2026-10-10

### Added

- Native source development with React/CSS HMR and controlled backend restarts through Furin Electrobun.
- In-app desktop update downloads and restart installation through Electrobun, with torrent state persistence and recovery when the update helper fails.
- Sidebar tab deletion with confirmation and an explicit Shift-click shortcut, including support for deleting the default tab while preserving torrents and automation rules.

### Changed

- Use local core and Electrobun packages from Furin PR #163: Furin packages and guards the in-process backend, while Tofu retains native menus, background transfers, protocol handling and update recovery.

### Fixed

- Jev activation without an API key now shows an inline error and focuses the credential field; activation and deactivation preserve saved credentials.
- Plugins navigation responds while route data loads and preserves the selected section and return destination.
- AniList episodes and watched controls remain available while release discovery runs; full release titles appear in accessible tooltips.
- Native AniList links open in the system browser without leaving the episode dialog.
- Release publication validates native update metadata and archives for every supported target.

## [0.2.0] - 2026-10-07

### Added

- AniList library page with a cover grid, saved status filters, search, and an episode modal that searches torrent sources, shows release variants, and downloads with live progress.
- Per-episode watched marks that write consecutive progress to AniList, plus a per-anime Automation tab for source, quality, and destination overrides.
- AniList sign-in without a client secret through the implicit grant and the `tofu://oauth/anilist` scheme, registered per platform.
- Dedicated Plugins and Settings pages with their own navigation and back behavior.
- Opening `.torrent` files and magnet links with Tofu, including **Set as default torrent app** on macOS; reopening an existing torrent preserves its destination and paused state.
- Destination context menus with custom icons and pinned threads in the collapsed sidebar.
- Release pipeline for Windows x64 and Linux x64/ARM64 alongside macOS ARM64, with parallel native runners, dependency caching, and free ad hoc signing.

### Changed

- Release checks and installer downloads use the GitHub API anonymously on the now-public repository, with no access token.

### Fixed

- Release publication validates the repository before checking installers.

## [0.1.0] - 2026-10-04

### Added

- Torrent downloads under Bun/WebTorrent with real transfer, peer and tracker statistics.
- Destination tabs, optional relocation of existing files, and explicit errors for missing files and operations in progress.
- Persistent settings, priorities, trackers, pause/resume, verification, and explicit opt-in file deletion.
- Isolated development and release profiles, native identities and download folders, with database ownership and exclusive process locks.
- Source plugins, AniList subscriptions, discovery, and download automations.
- macOS menu-bar icon and optional background mode that releases the native window and WebView while keeping transfers and automations running.
- Authenticated private GitHub release checks, native notifications and installer downloads.
- macOS Apple Silicon release pipeline with optional Apple signing and notarization.
- English interface and documentation, Base UI components, and Bun's native XML parser for feeds.
- MIT license, contribution and security policies, repository templates and Git hooks.

[Unreleased]: https://github.com/Teyik0/tofu/compare/v0.2.7...HEAD
[0.2.7]: https://github.com/Teyik0/tofu/releases/tag/v0.2.7
[0.2.6]: https://github.com/Teyik0/tofu/releases/tag/v0.2.6
[0.2.5]: https://github.com/Teyik0/tofu/releases/tag/v0.2.5
[0.2.4]: https://github.com/Teyik0/tofu/releases/tag/v0.2.4
[0.2.3]: https://github.com/Teyik0/tofu/releases/tag/v0.2.3
[0.2.2]: https://github.com/Teyik0/tofu/releases/tag/v0.2.2
[0.2.1]: https://github.com/Teyik0/tofu/releases/tag/v0.2.1
[0.2.0]: https://github.com/Teyik0/tofu/releases/tag/v0.2.0
[0.1.0]: https://github.com/Teyik0/tofu/releases/tag/v0.1.0

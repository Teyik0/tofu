# Changelog

Notable changes to Tofu are tracked here. Release tags follow the version in package.json.

## [Unreleased]

### Added

- Run Tofu in Docker from a web browser, over plain HTTP too. The container prints a one-time code that makes the first browser an owner; Settings → Connections lists the owners and lets one remove another, and a new code is printed when none is left. A container answers only at IP addresses, local names and the address in `TOFU_PUBLIC_URL`. `GET /health` answers `ok` without a session. The image is not published yet.
- Set seeding limits per tracker, in Settings → Downloads, and per tab, in the tab's settings. Each limit comes from the torrent, then its tracker, then its tab, then the general settings, and the torrent's details say which one applies. A limit can now also remove the torrent from the list instead of pausing it; its files always stay. Before a change that reaches existing torrents, such as a new limit, a moved torrent or a deleted tab, Tofu says how many stop or leave the list. Removed torrents are listed in Settings → Downloads with the limit and the folder of their files. A torrent in error, being checked or moved, or whose files another torrent uses is never removed, nor is a torrent added by Sonarr or Radarr.
- Move your library from qBittorrent, with Settings → Downloads → Import from qBittorrent (owner only). Tofu reads qBittorrent's saved torrents, shows what will happen to each one, and imports the ones you choose with their categories, tags, limits, renamed files, trackers and upload totals. qBittorrent's own data and your downloaded files are never changed, moved or deleted. Finished torrents seed at once and are checked in the background; the others are checked first and stay paused until one button resumes those that were running. An unfinished torrent in qBittorrent's folder for incomplete downloads moves to its final folder once it is finished, when qBittorrent recorded that folder. An import can be stopped and continued later. qBittorrent must be closed. A torrent that has only a BitTorrent v2 hash, or an unfinished one with padding files, is refused with the reason, and qBittorrent's global settings and RSS rules are not read.
- Use Tofu as the download client of Sonarr and Radarr, which reach it as a Transmission client. Settings → Connections → Connect Sonarr or Radarr creates a user name and password for each application; without one the endpoint admits nobody. These applications see and change only the torrents added through this endpoint, a download is reported complete only once its files are verified and in their final folder, and the seed limits of the indexer apply before the application removes it.
- Offer opt-in anonymous usage data: one daily report with the version, system and error counts, previewed in Settings → General. Nothing is sent before the owner accepts.
- Search and follow releases from the private tracker V3X with a personal API key that has the Torznab scope. Saved automation preferences and existing rules keep their sources; select V3X there to follow its releases automatically.
- Control transmission-daemon torrents over RPC from a dedicated Transmission page: list, add magnet links and torrent URLs, pause, resume, remove, choose files, request more peers, and adjust session speed, peer, share-ratio and idle-seeding limits. A detail panel shows files, trackers, peers, magnet links, dates and per-torrent limits. RPC servers and optional credentials are configured in Settings → Plugins, where Transmission is a plugin that can be turned off; installations with a configured server start with it enabled.
- Control torrents from an AI assistant through an MCP server at `/mcp` (protocol `2026-07-28` only): list, inspect, add, pause, resume and remove torrents, search releases and download one. Routes marked with the `mcp` macro become tools and keep their own validation and access checks. Settings → Connections creates a revocable token per assistant, limited to the access of its role; it also works on this computer while remote access is off.
- Compare Tofu with qBittorrent on GitHub-hosted Linux runners: `bench/` measures seeding scale, transfers, restart and API latency against neutral peers and a private tracker, and keeps every raw sample. It runs on demand or on `bench/**` branches, never in normal CI.
- Search Prowlarr, Jackett and any Torznab indexer, also from automation rules, with Settings → Plugins → Torznab indexers. Tofu reads the indexer's capabilities, searches by season and episode when supported, explains its errors, and accepts local network addresses. The API key is only visible to the server.
- Keep incomplete downloads in a separate folder and move them to their final folder when they finish, for all tabs or per tab. Off by default, and existing torrents stay where they are. A full, disconnected or occupied final folder postpones the move without overwriting anything, and an interrupted move finishes at the next start. Until then, no other torrent can use its old or new files, and a file that changed or has no other proven copy is never deleted. Drives without hard links, such as exFAT, receive a verified copy.
- Show a desktop notification when a download finishes, on by default in Settings → Downloads, and call an owner-only webhook with a JSON body, a timeout and bounded retries. Both happen once per torrent, never after a recheck, a restart or when adding existing data.
- Right-click a torrent, or use its **⋯** button, to pause, rename, categorize, queue, verify, copy its magnet link or remove it. Renaming a torrent's file or folder now also changes the name shown in the library.
- Select several torrents in the library with Cmd/Ctrl+click, Shift+click, Cmd/Ctrl+A or the keyboard, then pause, resume, verify, announce, categorize, tag or remove them together. Deleting files is a separate choice that states how many torrents lose their data and marks those whose files are kept, and a partial failure names each torrent it concerns. Changing the category states how many torrents move their files and how many only change category. Files are verified one torrent at a time: each waiting torrent says so, and a failure stays on its torrent until its data is verified again. A paired device whose access is revoked or reduced, or remote access turned off, stops its action before the next torrent.
- Sort the library by name, size, progress, status, speed, time left, ratio, date added, date completed or queue position, in both directions. The choice is remembered on the device.

### Changed

- Start a new installation in the dark theme and show the library as a list. A theme or a view that was already chosen stays.
- Render only the visible part of the torrent list, so libraries with thousands of torrents stay responsive.
- Send live clients only the torrents that changed since their last update instead of the whole library. A client that reconnects or missed updates catches up from its own position; older clients and servers keep receiving the full list. After an action, the interface reads only what changed instead of reloading the whole library.
- `POST /api/bulk` takes one schema per action, requires explicit ids except for pause and resume, takes the id and `addedAt` of each torrent to remove so a torrent added again is never deleted by an older selection, and returns a typed result per torrent, with status 207 when some failed.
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
- Keep the database readable only by the account that runs Tofu, and refuse to show Tofu's pages inside another website.
- Show who added each device, assistant and downloader in Settings → Connections.
- Remove the menu bar under the window title on Windows. Its commands are in the sidebar and in Settings. **Quit Tofu** is now in **Settings → General** on every system. On Linux, **Settings → General → Set Tofu as default** now also covers magnet links.
- Write Tofu's database to the disk in the background, at most about once a second, instead of stopping the whole app at every save. Tofu still waits for the disk before it confirms an action, such as **Pause**, **Remove** or a changed setting, and before it deletes or moves files. So a power cut cannot bring back a deletion, a permission or a device that you had already taken back. When the disk refuses to save, the action answers with an error, and Tofu saves it once the disk works again. After a power cut, what Tofu did by itself in the last second or two can be missing, for example upload totals or a torrent just added by a rule. On a very slow disk it can be a few seconds more.

### Fixed

- Show what you tick and type in forms. In the packaged app, **Also delete downloaded files** was taken into account but its checkbox stayed empty. The same happened to other checkboxes, such as **Add paused** and the options of a new torrent, and the name and folder typed for a new tab did not appear.
- Keep downloads on a network share (SMB) running on Linux. The share changes the date of a file shortly after it is written, and Tofu stopped the torrent as "modified or truncated", at once, after a restart or in the middle of a pack. When the share dates a file again after a **Pause** or a quit, Tofu reads it once more and continues. In an unfinished pack, Tofu downloads nothing until this read ends. If a finished file was changed, the torrent stops with "Files changed" and your file stays as it is. A file that could not be written to the share in full is never marked as verified. **Remove** with its files works there too: it was refused with "changed since this torrent used it". One limit on such a share: Tofu cannot recognize an edit that keeps the size of a file and is made within ten minutes of the date Tofu recorded for it. **Remove** with its files deletes that edited file.
- Keep **Pause**, **Resume**, **Remove** and quitting quick while the end of a download is still being written to a slow drive or network share. They could be refused after about ten seconds. A move, Verify, Repair and Locate wait up to a minute for it, and the automatic move to the final folder begins once it is written. Data that Tofu could not confirm this way is read once more at the next start.
- Keep downloads on a FAT32 or exFAT drive running on macOS and Windows. These systems change the date of a file some time after it is written, and Tofu stopped the torrent as "modified or truncated" while it was running, after **Pause**, after a restart or after you selected or unselected a file. On Windows, Tofu reads such a file once more at the next start, in an unfinished pack before it downloads anything. When Tofu crashes or the power fails in the session that downloaded a torrent, the next start can still stop that torrent: run Verify, then Repair if it is offered. One limit on Windows, for a torrent with more than 64 files on such a drive: an edit that keeps the size of a file, made in the session that downloaded it, can go unnoticed until the next start.
- Never delete or overwrite a file that changed after Tofu finished it. **Remove** with its files now refuses such a file, also when Verify already found the change, and the torrent keeps running. Selecting a file again is refused when it was edited or replaced while it was unselected: move your file to another folder, select it again, and Tofu downloads the original. A finished file of a pack is now also protected when you pause or quit within seconds after it finished: an edit of the same size made while the torrent was stopped was downloaded over.
- Keep a pack seeding when an unselected file of it was edited, replaced or deleted while Tofu was closed.
- Report a finished file as missing when it is deleted in the first seconds after its download. The torrent kept seeding without it.
- Continue torrents on a USB stick or memory card formatted as FAT32 or exFAT. After a restart or after the drive was unplugged, Tofu took their files for other files and stopped with "Downloaded files were modified or truncated". A file that really changed or was replaced still stops its torrent. When the replaced file is on an exFAT drive under Linux, use Locate on the same folder first, then Repair. On Windows, a download that 0.6.4 or an earlier version saved on such a drive stops once more after the update: run Verify on it.
- Move a pack to its final folder when a file is ticked just as the others finish. The move could be missed, so the pack stayed in the folder for incomplete downloads.
- Open Tofu with a click on its icon in the Windows system tray. The icon was a gray square without a name, and the commands of its menu did nothing.
- Remove the useless scrollbar along the right edge of the window on Windows and Linux. Pages were two pixels taller than the window.
- On macOS, Repair works again for shared files above 150 KB. A torrent left in "Unfinished file operation" by an earlier attempt recovers when Tofu starts, or with Retry storage. Retry storage now only checks files that have a second hard link: it no longer copies them or removes their link. Repair download still separates them, but only once a selected file is missing or damaged. This also works when an unselected file is absent: such a torrent used to stop after a restart with "The torrent destination is unavailable".
- An unfinished torrent whose files have a second hard link now shows "Files missing" or "Files changed" with Repair download when it cannot start, instead of an engine error. After a verification it no longer stays "Queued" while its files are read again every second. Repair download gives it its own copy and finishes the download; the other hard links do not change.
- Keep public hybrid downloads (BitTorrent v1 and v2 in one file) running. They could freeze without an error when another client connected to Tofu, and pausing one could then block the app.
- Repair a finished pack after one of its files was deleted. When Tofu had been restarted in between, **Repair** answered that the file was missing and did nothing. It now downloads that file again and leaves the others in place.
- Say that there is not enough memory when a torrent cannot start for this reason, instead of `OutOfMemory`.
- Download a file that you select after a torrent reached its seeding limit. Tofu still took the torrent for complete, so resuming it paused it again at once.
- Choosing a file again after you deselected it while Tofu was still creating it no longer fails with "Tofu did not create the file that is already at…".
- Checking many torrents with shared files at once no longer marks healthy ones as "missing or invalid". A check that the engine drops before it begins is started again instead of being read as a result.
- Libraries with more torrents than the engine can hold (4,096) no longer show an error on the ones left over. Downloads come first; finished torrents above the limit show "Waiting to seed" and start when another torrent is paused or removed.
- Start playing a file that is still downloading as soon as the requested part arrives. Each start and each seek waited until the next 16 MiB were downloaded too: on a source of 2 MiB/s, a seek now gives its first bytes after 0.75 seconds instead of 11. An episode that begins in the middle of a piece now also gets its first bytes ahead of the rest, two players of one file no longer take the priority from each other, and a finished file no longer waits for what another player is missing.
- Keep waiting for a slow source when a player asks for a part that is not there yet. The server closed the connection after about 10 seconds without data, so a seek could fail without a message. It now waits up to 90 seconds, then says that no peer sent this part.
- Slow the download down much less while a file is played. Each request of the player disconnected the peers for a moment: with a peer 50 ms away that sends 4 MiB/s, a torrent now keeps 4 MiB/s while a film plays instead of 2.4. Several players that start the same file together no longer receive errors, and a file played right after it is ticked waits until its data is in place.
- Create no tab for a torrent that Tofu refuses to add to a new folder. On macOS and Windows, two folder paths that differ only by case are now one tab.
- Require an assistant's token on every spelling of the `/mcp` path. On a shared server, a paired browser could open it with a trailing slash.
- Keep every completed torrent working after a restart, however many you have. With more than 32, the others stayed on **Checking** for good and nobody could download from them. Tofu now checks all of them, a few at a time so that the app keeps answering, and seeds up to 224 at once on macOS and Linux and 28 on Windows. A torrent that waits for its check shows **Queued**. A checked torrent without a free place shows **Waiting to seed** and starts when another one stops. **Resume**, **Verify files** and **Force start** go ahead of the others, and waiting does not count as seeding time.
- Keep **Pause** and **Resume** quick after resuming hundreds of large torrents that were never verified. On Linux they could take more than a minute to answer, because all checks started at once. **Resume** on a torrent that waits for its check now also moves it ahead of the others.
- Download and seed hybrid torrents (BitTorrent v1 and v2 in one file). They stopped with `MissingPieceLayers`, from a `.torrent` file and from a magnet link. Tofu now keeps their original metadata, and no longer lists the padding files that these torrents contain. A torrent that only uses BitTorrent v2 is refused with that reason.
- Show the progress and time left of the files you selected. A finished torrent with an unselected file stayed below 100 %, and its time left counted data that was never going to arrive. The list shows the selected size, and the details show both sizes. An automation still deletes an old version only once every file of the better one is here.
- Refuse a malformed `.torrent` file at once. A damaged or crafted file could freeze the whole app, for example one with a negative length, and one in a watched folder could freeze it again at every start.
- Contact a peer added by hand to a magnet link that is still waiting for its metadata. Tofu accepted the address but only used it after a restart.
- Say why a BitTorrent v1 torrent cannot start when several of its padding files have the same name. Tofu showed "Checking" at 0 % without an end. It now refuses the `.torrent` file, and a magnet link shows the reason once its details arrive.
- Keep the checks that wait when Tofu quits or crashes. After a restart they continue in the same order, and the one that was running starts again. They were cancelled before.
- Start a hybrid torrent whose files all fit in one piece when its `.torrent` leaves out the BitTorrent v2 piece layers. Such a torrent has none, but Tofu waited for a peer to send them.
- Start seeding again right after a restart instead of reading every completed torrent in full. This also holds for a pack with a file that you unselected after it was finished. When that file is changed or replaced meanwhile, the pack keeps seeding, and selecting the file again is refused with the reason, so the file stays as it is. The first start after this update still reads the completed torrents once, to record what was checked. Data is also read again when that record is missing, for example after a crash that follows a download. A file whose size or date changed is reported as before. A file that was edited while the rest of its pack was still downloading, also while it was unselected, is read again at the next start. On a network share, one full read is enough, also when the share dates the files late. On Windows, one full read is now also enough for a file with the read-only attribute, unless the file changed in the last ten minutes.
- Recognize folders and files by their exact number. On a Windows drive that has been in use for some time, two neighboring folders could look identical, so a torrent whose folder had been replaced could download into the other folder or delete files of the same name there. A move that was refused or interrupted could also take a neighboring file at the destination for Tofu's own copy and delete it, or delete the original. Existing torrents keep their folder and record the exact number at the next start.
- Open large libraries much faster. Each torrent compared its files with every other torrent and read their folders again, so the start time grew with the cube of the library.
- Accept torrents added and located at the same time in one folder. Some were refused because the folder looked unavailable while another torrent was being located in it. Two torrents located at once, or one located while another moves there, can no longer own the same file. The previous files of a torrent stay reserved until its new folder is verified.
- Protect the files of a torrent in more cases. On macOS and Windows, a name that differs only by case or Unicode form is now the same file, also on a case-sensitive volume, and the refusal names the other torrent. Removing a torrent with its data is refused when a file may belong to another torrent, or is no longer the one that the torrent used, and otherwise deletes the file instead of leaving it. On Linux, this also covers two names of one file on a drive that ignores case. A magnet added again and restarted before its metadata no longer accepts a replaced file, and a torrent added again can be located, moved or renamed before it starts. Finishing an interrupted move no longer deletes a file that another torrent uses under another case or through another link. Moving or repairing a torrent no longer takes a file that it never had. A file longer than the torrent expects is now named when verifying, repairing or locating fails, and locating files that fails leaves the torrent as it was.
- Accept a download folder that is itself a symbolic link. Tofu keeps showing the path you chose and gives the engine the real folder. A link that leads somewhere else later counts as unavailable storage and is not followed, and an interrupted operation waits for the drive behind its link. A folder that cannot be used is now refused with its reason instead of an internal error.
- Refuse to reuse files that are on another drive than the destination before anything is stopped or changed. A shared copy that is refused, cancelled or interrupted no longer leaves any source torrent marked as shared.
- Save the totals and activity times of all torrents before stopping them. When the app was closed by force while many torrents were stopping, up to a minute of them was lost.
- Verify torrents of any size: a verification stops after 60 seconds without progress instead of 60 seconds in all, which failed near 24 GiB on a fast drive. Pausing or removing the torrent, changing the network, reusing files and quitting end it at once, and other changes to the torrent are refused until it ends. **Verify files** in a torrent's menu now runs in the background like the verification of a selection.
- Start torrents at once when their drive returns under another identity, for example after a restart, if every file is unchanged (same file, size and modification time). Tofu used to read their data again first, for up to 60 seconds, and started them anyway when that was not enough.
- Protect a file that an earlier version let two torrents claim. Neither torrent can write to it or delete it, and each one names the other. Remove one of them and keep its files, then resume the other. Resuming a torrent in error now tries again.
- Refuse to add a removed torrent again when another torrent has claimed its kept files since. Both used to claim them, so the other torrent could fail at the next start and lose its files when the first one was removed with its data.
- Continue an unfinished torrent after Verify or Locate when all its downloaded data is intact. Tofu said that data was missing and asked for Repair. A file that holds none of the torrent's data stays as it is, and the torrent waits for Repair.
- Say that a skipped file must be selected before it can play. Playing it failed with an internal error, because its data does not go to the final file. The play button is hidden for these files, and a linked server shows their episodes as unavailable.
- Resume a torrent whose files were ticked or unticked while it was paused. It could stop with "Previously downloaded pieces are missing or invalid", or download again what it already had. Repair brings back a torrent stopped this way by an earlier version.
- Untick a finished file and tick it again without stopping its torrent. The engine then writes the file once more, and Tofu took this for a change made by someone else: "Downloaded files were modified or truncated".
- Move torrents that have unselected files. Tofu refused when a downloaded piece also covered part of an unselected file.
- Stop reporting a file as missing just after it is selected, when its first bytes are still only in the engine's `.parts` file.
- Say that a file is missing when Verify finds it deleted just after its download ended. The torrent showed **Files changed** instead of **Files missing**.
- Download two torrents that have the same root folder, such as two parts of one season. The second one stopped with `WouldBlock` when a file of the first one was unselected, because both used the same hidden `.parts` file. Each torrent now has its own, and an existing one is renamed with its pieces. A torrent that stopped this way starts again after the update. An older version of Tofu does not find the renamed file and downloads those pieces again.
- Explain what to do when another program or torrent uses the files of a torrent. Verify, Repair and Locate failed with an internal error, and the torrent showed `WouldBlock`.
- Download torrents whose file names start with an invisible byte order mark. Tofu reported their files as missing.
- Renaming a torrent with unselected files keeps their shared pieces: the engine's `.parts` file takes the name the engine expects, so nothing is downloaded again and finished files are no longer reported as modified.
- Moving or renaming a torrent no longer leaves the engine's hidden `.parts` file in the old folder: it follows the torrent and is never deleted, because it can hold the only copy of an unselected file's pieces. Unselecting a file during the download no longer blocks the move.
- Seed a finished pack again after a restart when a small file of it, such as a subtitle or `.nfo`, was not selected. Tofu looked for that file and showed "Storage unavailable". A torrent that an earlier version already stopped this way needs **Retry storage** once.
- Never run a removal again after it failed. A deletion refused because its drive was unplugged came back at the next start and could delete the files of a torrent kept or added again since, and the app did not open while the drive was missing. Only a removal interrupted by a crash now completes at the next start, for the exact torrent it was for.
- Settle a torrent's interrupted move before it moves again. When the target drive is away and the original is intact, the torrent goes on with its original, and Tofu only removes its own copies once the drive returns. Every copy and the database are flushed to the drive before a move or a separation of shared data deletes an original, and after a crash the copy is compared with the original first, in the background while the app is open.
- Check the space for every file to copy before a move writes its first byte, also within one drive without hard links.
- Keep the other results of an RSS feed or indexer when one of them is malformed, and refuse feeds that declare XML entities.
- Open the app when an interrupted move, rename or repair of shared data cannot finish, for example because an old file changed since. Only the torrents it concerns stay stopped, with the reason, until **Retry storage** succeeds or the torrent is removed. A copy is deleted only while another one with the same content exists. The other torrents of the same move start normally, and a torrent marked as shared only because of files left by the move can be written again.
- Keep seeding until a limit you set is reached. Seeding stopped silently after sharing twice the torrent's size, after 24 hours, or after seven times the download time, while the torrent still showed as seeding.
- Keep the connection open while one torrent is verified or located. A check that lasted more than ten seconds was reported as an error although it went on.
- Restart a torrent once after its files are moved or renamed. The queue could start it at the same moment, which left a complete torrent in error with "The torrent is already active".
- Start torrents that list more than 16 trackers: the first 16 are announced and the full list is kept. Previously such a torrent made adding others fail and stopped the app from opening at the next launch.
- Report a torrent the engine refuses as an error on that torrent instead of stopping startup, the queue and other additions. An action on one torrent no longer fails because the engine could not start or stop another.
- Show the app's standard spinner and one consistent label while an update downloads, and keep the button's color. The previous ring suggested a progress that the updater does not report.
- Keep more than five completed torrents seeding, and stop reporting their intact files as missing or invalid after a restart. The engine's own queue parked them before their check finished.
- Hide AniList and Transmission from the sidebar while their plugin is disabled, and update it live in every open window.
- Hide disabled sources from the source order in preferences and automation rules, keeping their saved rank for when they are enabled again.
- Stop making an automation wait for a better version from a disabled source.
- Keep the torrent worker available when an HTTPS source closes TCP without completing TLS shutdown in the embedded desktop runtime.
- Keep a download running when one peer sends corrupt data, or answers too slowly while a magnet link resolves, and stop losing UDP packets on Windows.
- Refuse local and private addresses for the `xs` metadata sources of magnet links, including after a redirect or a DNS answer. Behind a proxy, which resolves names itself, only literal addresses are checked.
- Update the zigtorrent SDK to `0.1.5`: a peer is no longer dropped when verifying and writing a piece to a slow disk takes longer than its timeout, and picking a system-reserved port on Windows no longer writes a stack trace to stderr. On Windows, a paused, removed or finished torrent also gives its memory back.
- Update the zigtorrent SDK to `0.1.6`. Downloads from distant peers use much more of the connection. Several stalls end: a v2 or hybrid download calls a lost peer again, a slow but steady peer is no longer dropped, and one refused UDP packet no longer ends a transfer. Another program, such as Sonarr, can copy a finished file while Tofu still downloads or seeds. The check of a torrent runs even when every place in the engine is taken. On Windows, a running torrent uses less memory.
- Update the zigtorrent SDK to `0.1.7`. A torrent that stopped on a full disk, a missing drive or a file in the way can resume without being added again. Pausing, removing and closing no longer wait for trackers that do not answer. Unselecting then selecting a finished file works in packs of more than 64 files. A tracker address that the engine refuses no longer stops its torrent: the address is listed with the reason. BitTorrent v2 downloads and the check of existing files are faster.
- Show "Checking" while a finished torrent reads its files again after a pause, and run the actions of a finished download only once.
- Publish the result of background update checks to open windows, so the update button no longer spins indefinitely when the interface loads during the startup check.
- Show the state of an in-app update after each step: the update button now follows the download and offers the restart, and a failed download is logged and shown in its tooltip.
- Never write over a file that Tofu did not create. Selecting a file again, or starting a torrent, now stops with a message that names the file when another one took its place. Verifying the torrent accepts the file when its data matches; repairing the download replaces it.
- Delete a `.torrent` file after adding it only when it is still the file that was read, and never when a torrent of the library uses it.
- Administrators can only choose folders inside the storage locations. A Transmission server asks for its password again when its address changes, and a removed device loses access at once.
- Count what a torrent sent and received just before a pause or before Tofu stops. The last quarter of a second could be missing from the totals and the ratio.
- Show the size of a torrent added by magnet link when Tofu cannot start it, instead of 0 B.
- Keep a torrent usable when it is paused right after its files were ticked or unticked. Tofu could take its own file for a modified one and ask for a repair.
- Resume a download at once after Tofu checked files whose date had changed. It called its peers before it could download, they hung up, and the download waited several seconds.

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

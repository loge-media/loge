# Loge Desktop

Streaming for one person on one laptop: no Docker, WSL, VM, terminal or runtime to install. State: 2026-12-26, Linux x64,
macOS on Apple Silicon and Windows x64. Early: 0.3.0-rc.1 is a test version, on the
[releases page](https://github.com/loge-media/loge/releases).

| System | Package | Where it opens |
|---|---|---|
| Linux, x86-64: Debian 12, Ubuntu 22.04 or newer | `.deb` | your browser |
| macOS 13.5 or newer, Apple Silicon | `.dmg` | a window of its own |
| Windows 10 or 11, x64 (tried on 11 only) | installer | a window of its own |

Install it, start "Loge", answer three questions and press "Watch". It can be reached from this computer only. How to make the
package: [Packaging](#packaging). What nobody has tried yet: [Open](#open).

## Approach

The server edition starts containers and wires them. The desktop edition starts Jellyfin, AIOStreams and Loge's own player as processes of
the user and runs the same wiring steps and the same panel.

| Part | Server | Desktop |
|---|---|---|
| Configuration | `loge.yaml`, whole schema | same file and schema; storage, access, mode, plugins and hardware are fixed (`src/desktop/config.ts`) |
| Services | containers (`src/reconcile.ts`) | child processes (`src/desktop/supervisor.ts`): own process group, restart after a crash, log rotation |
| Wiring | `src/wire/` | same steps; differences go through `ctx.native` (`src/native.ts`) |
| Player | `loge player` in a container, Jellyfin's web app next to it | same player as a process, in Loge's own window on macOS and Windows; no requests, no profiles, no sign-out |
| Panel | port 8080, password | 127.0.0.1, signed in by the launcher; the pages for storage, access, hardware and the existing stack are left out, updates have a page of their own ([Updates](#updates)) |
| Run result | `src/engine.ts` | `src/desktop/host.ts`, same result format: a second Apply reports zero changes |

There is no new streaming engine.

### The player

"Watch" is Loge's own player ([player.md](player.md)): the same `loge player` process and pages as on a server, started from
the bundle's Node (`serviceSpecs` in `src/desktop/services.ts`) and supervised like the other two.

- It listens on 127.0.0.1:28090, its inner listener for settings and hand-offs on 127.0.0.1:28091. Its settings come with
  Apply (the wiring step "player connect"), and "Watch" brings them up to date too, so it need not wait for a run after an
  update or a moved port. An install from before the player gets the plugin, the two ports and that step by itself at the
  first start of the new version.
- **Signing in:** the panel's page `/open#to=watch` asks `POST /api/desktop/watch` until Jellyfin and the player run and
  get their settings. The answer is the player's address, with a one-time code in the fragment unless the browser has a
  session there already (each new one is a device in Jellyfin's list). The
  cookie's name is the install's own, for two installs in one browser. A player page without a session goes back to that
  page by itself, once: a session that is lost again within 20 seconds shows a page with "Try again" instead of a loop.
  In an ordinary browser a link from elsewhere to `/open#to=watch` shows a button; only the launcher's ticket, a click in
  the panel or Loge's own window go straight on.
- **Left out**, because one person uses it and there is no Seerr: requests, profiles, the name in the greeting, "Sign out".
- `LOGE_PLAYER_PANEL` makes it the desktop edition: its pages know the way to the settings (`data-panel` in `index.html`),
  and it answers to its own `Host` only (421). Both come from the environment and not from its settings, so they are right
  before the first Apply and after a port has moved.
- Jellyfin's own web app stays within reach: "Open" next to Jellyfin under Services, for its dashboard or as a second way to
  watch.

The start page suggests films and series, from the first visit on (docs/player.md §2.7a). For that the player asks the
AIOStreams on this computer for TMDB's lists; what was watched stays here.

### The window

On macOS and Windows Loge has a window of its own: a small native program around the web engine the system has anyway,
WebKit (Safari's) on the Mac and WebView2 (Edge's, part of Windows 10 and 11) on Windows. Linux still opens the default
browser.

| | macOS | Windows |
|---|---|---|
| Program | `Contents/MacOS/Loge`, Objective-C (`scripts/desktop/files/macos/Loge.m`) | `Loge.exe`, C# on .NET Framework 4.8 (`scripts/desktop/files/windows/Loge.cs`) |
| Compiled by | the Command Line Tools' clang | `csc.exe`, which every Windows has in `C:\Windows\Microsoft.NET` |
| Engine | WKWebView: HLS, HEVC, AC-3 and E-AC-3 natively | WebView2 (Chromium): H.264, AAC; HEVC with Windows' HEVC extension |
| Adds | about 100 KB | 1 MB (WebView2's SDK files) |

What the window does:

- It runs `loge-desktop start --window`, which starts Loge unless it runs and prints the addresses as one line of JSON
  (`WindowStart` in `src/desktop/main.ts`). Until then it shows `scripts/desktop/files/splash.html`, and that page again with
  the error when Loge does not start, or with "Loge has stopped" when Loge ends while it is open; "Start Loge again" there. An app opened from the disk image
  (below) shows a page of its own: where to move Loge, and no button.
  At the first start after an update the launcher prints `{"progress": …}` lines before its answer (`Checking` in
  `src/desktop/update/handover.ts`): the page then says which version is checked, which one comes back if it does not
  work, what it waits for and for how long; after two minutes, that this takes too long and in how many minutes the old
  version is back at the latest.
- Once the wizard is through, a start goes straight on to the player (`/open#to=watch`, above), in the window as in the
  browser on Linux. So does "Finish" at the end of the wizard. Before that, a start opens the wizard.
- **The bar** at the top belongs to the pages: "Watch | Settings" is part of the panel's (`web/src/ui/shell.tsx`) and of the
  player's (`player/src/features/shell/window-mode.tsx`), at the same place in both, also in a browser on Linux. ⌘1, ⌘2 and
  ⌘, in the Mac's menu, Ctrl+1, Ctrl+2 and Ctrl+, in the Windows window (`web/src/lib/window-bar.ts`); a browser keeps
  its own keys. There is no "Sign out": the one account is signed in by the launcher.
- **macOS:** the page reaches up to the window's top edge and the three window buttons lie on its bar. An empty toolbar
  makes the title bar as high as the bar (52 points), so that macOS centres the buttons in it. The window sets
  `data-window="mac"` on every page, and the pages keep 92 points free on the left; in full screen it takes both back. An
  element with `data-window-bar` moves the window (the page asks for it by a message) and a double click there does what the
  system's setting says. The start page is moved the same way.
- **Windows** keeps its normal title bar above the page.
- Pages without that bar (Jellyfin's own) get one from the window, with "‹ Loge" back to the settings.
- Closing the window ends Loge, as quitting the app does on the Mac. During a start it only hides the window: opening
  Loge again (the Dock, the start menu) shows it with what it waits for, and once the start is over the window ends Loge,
  unless it was opened again. It stops its own Loge only (`stop --pid N --version V`): a window of a version that did not
  work leaves the old one running that has come back meanwhile, and so does a window whose Loge was restarted elsewhere
  (`loge-desktop restart` in a terminal). Quitting the app on the Mac (⌘Q) during a start calls the start off: the window
  writes a line to the launcher, which ends the Loge it has started (`src/desktop/calloff.ts`). Only the first start after
  an update still goes on to its end, without the window: cut short, it would count as a version that does not work. A
  logout on the Mac does not wait for that end. Windows
  shutting down is never held up: Loge gets four seconds, then the job ends the rest.
- Opening Loge again in the seconds it takes to end: it ends undisturbed, and then the same window comes back and starts it
  once more. It is never a second process, so no second Loge can meet the first on the data folder. Nothing starts again
  when the installer closes Loge (`--quit`), when an update takes over, or when the session ends. On Linux there is no
  window: the second launcher waits until the Loge that is ending is gone (`main.ts`).
  On the Mac, macOS now and then asks a second time whether the app may quit, right after the answer (about one close in 50 hung on
  macOS 15): once Loge has ended, that is answered at once, or the app would stay behind without a window.
- The panel leaves out its "Quit Loge" in the window: it tells
  the window by ` LogeDesktop/<version>` at the end of the user agent (`web/src/lib/edition.ts`). In the browser (Linux, or
  an address typed elsewhere) nothing changes.
- Only Loge's pages on 127.0.0.1 open inside; other http and https addresses go to the default browser, every other kind of
  link nowhere. Frames inside a page may show other web pages (a trailer in Jellyfin), never another kind of link.
  Full screen, autoplay, the file dialog for a preset and the panel's confirmations work.
- Windows: one window per data folder (a second start brings it to the front); Loge, and what it starts, are in one job
  with the window, which Windows ends with the window even when the window crashes. `Loge.exe --quit` closes it and ends
  Loge; the installer uses that before it replaces files.

Why not Electron or Tauri: Electron would add Chromium (100 MB more to download, a third of today's package) for the same
pages; Tauri would need Rust on every build machine. Neither changes anything below the window. The window being Loge's
own leaves room for more, for example mpv under a transparent web page as Stremio does on these two engines, for formats
the web engine does not play.

### Life cycle

Linux: `loge-desktop` (menu entry "Loge") starts the background process unless it runs, and opens the player in the browser
(the wizard until Loge is set up). Closing the browser leaves Loge running. "Quit Loge" in the panel or in the entry's context menu ends everything; the
panel's page then says that Loge has stopped and asks nothing more. `loge-desktop
start|stop|restart|status` do the same in a terminal, and `loge-desktop --help` lists them; on the Mac `Loge.app/Contents/MacOS/Loge start|…`, on Windows
`loge-desktop.cmd` in the install folder. macOS and Windows: the window, see above.

- One instance per data folder: a lock on `instance.lock`, an empty SQLite database in it. The system frees it with the process.
- The launcher talks to it over a Unix socket that only the user can reach (Linux: the runtime folder, macOS: `run/` in the data folder), from the first moment to the last: "stop"
  works while Loge starts, and "start" waits for a Loge that is stopping. Windows: a named pipe whose name is new and random
  at every start (every user can list pipe names, so a fixed one could be taken first by somebody else); the launcher reads
  it from `control` in the data folder, with a key that is new at every start too. Every answer proves the key (an HMAC of
  the launcher's random number), so whoever takes the name of a Loge that has ended cannot answer in its place.
- Removing the Linux package ends a Loge that still runs from it, of every user, and what it has started
  (`scripts/desktop/files/prerm`). Another version over the installed one, by hand or by Loge's own update, leaves it
  running: dpkg tells the two apart, and the next start replaces it.
- If Loge itself is killed, the next start ends the services it left behind and what they had started, by process group and
  start time. On Windows they end with it: Node keeps what it starts in a job of its own.
- A service counts as running only when its own process holds the port; another program there gets no password.
- Jellyfin's account is created as soon as Jellyfin is up. Until then its setup would be open to every page in the browser. The
  language chosen later in the wizard follows with Apply.
- Apply names the services it still waits for, and gives up on one that does not answer after two minutes (ten for
  AIOStreams with its anime data), with the path of its log. A Jellyfin that says it is still starting (any answer but
  "Unhealthy", also while it converts its database) is slow, not stuck: it gets ten minutes, and Apply says so. Apply waits for the attempts
  to create Jellyfin's account only once Jellyfin answers, and no longer than those ten minutes in all. After an Apply that
  gave up, the next one goes on from there.
- A Jellyfin that answers `Unhealthy` for 30 seconds without a break counts as failed: Apply and the check of a new version
  end then, and the next Apply starts it anew. A slow conversion does not look like that. In Jellyfin 12.2 the page that
  answers during the start says `Degraded` until the start ends in an error it does not recover from
  (`SetupServer.SoftStop`, called only where `Program.StartServer` catches one); then it says `Unhealthy` for ten minutes
  and ends. Tried with 200,000 made-up films whose names it had to convert: `Degraded` in all of 972 answers over 100
  seconds, `Unhealthy` within a second of a conversion that fails. To be looked at again with a new major version.
- AIOStreams answers only when its anime data sets are loaded: 100 MB at the first start. They are on only when anime is picked in
  the wizard; Apply restarts it when that changes, and then waits up to ten minutes.
- Jellyfin ends at once with less than 2 GB of free disk space. Loge checks that first and says so.
- A Jellyfin that was cut off while it changed its database (the computer switched off, a kill) would wait for its own lock at
  every later start. Before each start Loge looks for one, puts back the copy that Jellyfin made before the change, and keeps the
  database as it was in `jellyfin/data/loge-copy.<date>T<time>`; its log says so. If it cannot, Jellyfin does not start and the
  panel says why (`src/jellyfin-lock.ts`, docs/updates.md). The panel does not answer while it copies; with a database of
  several GB the launcher may give up waiting for it (after 90 seconds) although Loge goes on.
- AIOStreams leaves lock files when it is ended while it loads its data sets, and would wait five minutes for them; they
  are removed before it starts.
- The ports are 28080 (panel), 28090 and 28091 (player), 28096 (Jellyfin) and 28300 (AIOStreams). A taken one moves to the next free one, stays there,
  and the services are wired again.
- Jellyfin loses a SIGTERM during its first seconds and then never ends; Loge waits until it is up before stopping it.

### Data

`~/.local/share/loge-desktop` (0700): `loge.yaml`, `state.json`, `panel.db`, `secrets/`, `jellyfin/`, `aiostreams/`, `player/`, `logs/`.
The cache is in `~/.cache/loge-desktop`. Removing the package keeps both. `LOGE_DESKTOP_DATA=/folder` uses another folder and is
an install of its own.
The folder can be moved: the next start sets the stream libraries up again at the new place; Jellyfin then treats films opened
before as new ones, so their watch state may be lost. Backup: quit Loge and copy the folder (the panel's backup needs the server's password sign-in).
`backup/` holds the daily copies of the settings, as on a server ([Backup and moving](backup.md#the-daily-copies)).

On macOS: `~/Library/Application Support/Loge` and `~/Library/Caches/Loge`; the window keeps its cookies in
`~/Library/WebKit/io.github.loge-media.desktop`. On Windows: `%LOCALAPPDATA%\Loge` (not the roaming profile), with
`cache\` and the window's WebView2 data in `window\`; a new folder gets an access list for this user, the system and
administrators, and one where somebody else may enter is refused (`loge-helper.exe protect|private`).

### Linux, macOS and Windows

| | Linux | macOS | Windows |
|---|---|---|---|
| Processes, ports, who signs in | `/proc` (`src/desktop/proc-linux.ts`) | `ps` and `lsof` (`src/desktop/proc-macos.ts`) | `loge-helper.exe` (`scripts/desktop/files/windows/helper.cs`, `src/desktop/proc-windows.ts`): process list, TCP table, the account of a connection's process |
| Ending a service | SIGTERM to its process group, SIGKILL after 20 s | same | Ctrl+Break in its own invisible console (Jellyfin ends in order; `src/desktop/aiostreams-windows.ts` turns it into AIOStreams' SIGTERM), then the process and what it started. The helper sends it only when nobody else is in that console: the Loge background process has none, so each service gets its own; run from a terminal (or in the tests) they share it, and the break would end the others and the terminal too, so they are ended the hard way |
| Browser, messages, language | `xdg-open`, `notify-send`, `LANG` | `open`, a dialog, the system's setting (`src/desktop/system.ts`) | the window shows errors; Node's locale is the system's |
| Start | shell script | `Contents/MacOS/Loge`, the window | `Loge.exe`, the window |
| ICU for .NET | in the bundle | the system's | the system's |

The Mac app refuses to run from the disk image or from the temporary copy macOS makes of an app that was not moved: its
window asks to move Loge to the Applications folder. Closing it leaves an installed Loge that runs meanwhile alone.

Windows specifics: AIOStreams' Node is started with `--use-system-ca`, so a virus scanner or a company network that
inspects encrypted connections works there as in the browser. pnpm's links between packages cannot go into an installer:
the Windows build installs flat (`node-linker=hoisted`), drops the links and `.bin` folders, and
`src/desktop/aiostreams-windows.ts` resolves AIOStreams' two workspace packages instead. yEnc, a compiled addon for usenet
that Loge never sets up, is replaced by a module that fails only when used. `loge.yaml`'s paths may be Windows paths on
Windows only.

### Reachable from this computer only

- The panel listens on 127.0.0.1 and answers only to that `Host` (421 otherwise, against DNS rebinding).
- Jellyfin: `network.xml` is written before every start, so a change in its dashboard does not last. Discovery is off.
- AIOStreams has no setting for its address: `src/desktop/loopback.ts` is loaded before it and changes `listen`.
- `scripts/desktop/smoke.ts` samples `/proc/net` while everything starts and runs: all listeners must be 127.0.0.1.

Signing in: the launcher gets a one-time ticket (one minute) over the control socket and puts it in the address' fragment.
The browser's command line shows that address to
every user of the computer, so the panel's API answers only connections of its own user. There is no
password form. "Watch" and Jellyfin's "Open" give the next page a one-time code, which it trades for a session; links from
other sites do not start that. The player answers any local connection, as Jellyfin does: without a session it shows
nothing but its version and language. Loopback is not a
boundary between users of one computer: another user can reach the ports, but needs the ticket or the Jellyfin login;
AIOStreams' own page is open to them, its stored configuration is not. Programs of the same user can read the data folder.
Two gaps towards other users of the computer remain: the second between Jellyfin's start and the creation of its account at
the very first start, and Jellyfin's port while Loge is stopped, where a page that is still open would show them its session.

## Packaging

### Linux

`pnpm desktop:build` needs Linux x64, Node 24, tar, xz, unzip and dpkg-deb. It writes to `dist/desktop/`:

- `loge-desktop/` runs from any folder: `loge-desktop` (launcher), `app/` (Loge), `runtime/` (the programs), `licenses/`. About 790 MB.
- `loge-desktop_<version>+desktop1_amd64.deb`, about 260 MB: `/opt/loge-desktop`, `/usr/bin/loge-desktop`, menu entry, icon.

Downloads are pinned by SHA-256 in `scripts/desktop/components.json`. AIOStreams publishes no binaries, so it is built from its
source with its lockfile and kept in `~/.cache/loge-desktop-build`. Build a release with an empty `--cache` folder: what lies
in the cache is trusted. The build fails when a program needs a newer glibc than 2.34
(Jellyfin's SQLite needs that one). A unit test keeps the versions equal to `versions.json`.

The `.deb` came first because it installs with a double click, resolves the four system libraries (fontconfig, OpenSSL,
libstdc++, libgcc) and brings the menu entry. AppImage needs FUSE 2, which current Ubuntu does not install; Flatpak would
need its own rules for child processes. The package has no repository; Loge looks for
newer ones itself ([Updates](#updates)). A newer `.deb` over the old one by hand keeps the data, too; the next start of Loge replaces
the running one and wires again (each build has an id, also under the same version).

### macOS

`pnpm desktop:build --target macos-arm64` on a Mac, or on Linux with `--mac SSH_HOST`. Then only the steps a Mac must do run
there, in `~/Library/Caches/loge-desktop-build`: compile the window and AIOStreams' yEnc addon, sign, make the disk image. It needs the
Command Line Tools and 1.2 GB; the large archives it fetches from their makers itself, with the same pinned hashes. The build fails when a
program needs a newer macOS than 13.5 (the bundled Node's minimum) or a library that is neither in the app nor in the system.

- `Loge.app`, about 660 MB; `Loge_<version>+desktop1_arm64.dmg`, about 250 MB.
- The signature is "ad hoc". A Mac that downloaded the image blocks the app until the user allows it in System Settings → Privacy &
  Security. For others it needs a Developer ID and notarisation: [release.md](release.md#signing-the-mac-app-on-github).
- Intel Macs: every component exists for them; the pins and a test are missing.

### Windows

`pnpm desktop:build --target windows-x64 --windows SSH_HOST` on Linux, with `makensis` (Debian: `nsis`) on the PATH and a
Windows 10 or 11 reachable over ssh with OpenSSH. Windows only compiles `Loge.exe` and `loge-helper.exe` with its own
`csc.exe`, in `%LOCALAPPDATA%\loge-desktop-build`; everything else (downloads, AIOStreams for win32, the app) is done on
Linux. The build fails for a program that is not for x64, an addon of another system where Node would load it, a link, or
a path longer than 190 characters (the install folder adds some 60 to Windows' old limit of 260).

- `windows/Loge/`, about 1.25 GB; `Loge-Setup-<version>+desktop1-x64.exe`, about 270 MB. Packing takes some 9 minutes
  (LZMA, one thread); `--no-package` skips it.
- The installer is for the user only: no administrator, no UAC prompt. `%LOCALAPPDATA%\Programs\Loge`, a start menu and a
  desktop shortcut, an entry in "Installed apps". Installing over an older version closes its window and ends Loge first,
  and keeps the data; when Loge does not end, the installer stops without changing anything. Uninstalling removes the
  installer's files only and asks whether to delete the data too. "No" is what Enter picks, and a silent uninstall (`/S`)
  keeps the data without asking; the last page says where it is. The installer speaks German where Windows does, and
  English elsewhere, and so does the page of the window while Loge starts (`splash.html`).
- Unsigned: SmartScreen shows "Windows protected your PC" for a downloaded installer until "More info → Run anyway". For
  others it needs a code signing certificate (an EV or Azure Trusted Signing identity, some 10 USD a month and up).
- `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe` is the C# 5 compiler of .NET Framework 4.8, which Windows 10
  and 11 have; it is deprecated but part of every release. WebView2's runtime is part of Windows 11 and of Windows 10 since
  2021; where it is missing, the window says so and opens Microsoft's page.

## Updates

Loge Desktop replaces itself, on all three systems, with releases that Loge's own key has signed
([release.md](release.md#the-updates-signature)). The public keys, the one releases are signed with and a
[reserve](release.md#the-reserve-key), are in `scripts/desktop/update.json`; a build without any asks nobody, offers
nothing and says where new versions are.

What the user sees (settings → Updates, `web/src/routes/_app/loge-update.tsx`):

- A check some seconds after the start and every 6 hours, or "Check now". Finished versions; beta versions only when chosen.
- The version with its changes; it is downloaded in the background (can be turned off) and never installed without a click:
  "Restart and install", or "Install at the next start".
- How the last one ended, and for 7 days the way back to the version before, with the settings and data from that moment.

### What is trusted

`loge-release.json` is signed with [minisign](https://jedisct1.github.io/minisign/) (Ed25519 over BLAKE2b-512). The signature
covers version, channel, and per platform the package's name, address, size and SHA-256. Loge checks it with Node's OpenSSL
against the keys in its own bundle (`app/update.json`; several, for the change to a new one). No signature, one by another
key, a dry run, a version that is not newer, a channel that does not fit the version, or an address without https: no
offer, or no installation. Signature and hash are checked after the download and once more right before the
installation, and the new program is unpacked only then, from the file that was just checked: an unpacked folder that
lay there is never used. There is no way around it, and no installation "without check".

A release published without its signature (by mistake: `publish.yml` makes it a draft again) does not stop the updates.
Loge skips it and offers the newest signed release before it, if that is newer than the installed one. If there is none,
it stays at its version, shows "Loge X.Y.Z was published without its signature" in the update page, and checks again
later; a signed version is offered once there is one. An offer that was already there is kept.

What the system checks stays as it is: on a Mac the new app must pass `codesign --verify --strict`, and once the installed app is
signed with a Developer ID, by the same team; the Windows installer must have the same publisher once `Loge.exe` is signed. Loge
removes no quarantine and changes no setting of the system.

### How it goes

The running Loge only downloads and notes the consent. The launcher starts the update when no Loge runs: a tool of its own,
copied to `updates/tool` in the data folder, because nothing of the program may be in use (`src/desktop/update/tool.ts`;
the files are listed in `journal.ts`).

While the tool takes over, the window (on Linux the terminal or a notification) says that Loge is being updated and that
settings and data stay; on the way back it says instead that they come back as they were before the update (`back` in
`Turn`, `handover.ts`).

1. Loge ends in order. The tool takes the locks of the data folder and of the update.
2. Signature, version, hash; room on the disk; unpack the new program; copy the data (without caches and logs).
3. Swap: on macOS the two apps change places in one step (`Loge exchange`, so that there is no moment without `Loge.app`), on
   Windows a rename of the program's folder; on Linux `pkexec` asks for the password, and a root part
   (`root.ts`) checks everything again with the installed package's keys, in a folder only root can open, before `apt-get` installs it.
4. The new version starts and has to prove itself: panel, Jellyfin and player run, AIOStreams runs or is alive (see below).
5. If it does not, the old program and the old data come back and the old version opens.

- **Cut short** (power, killed): the journal says how far it was. Before the swap it is given up; in the middle of the swap the
  old version comes back at the next start (Windows: at the next sign-in, too, because its launcher may be the part that is
  missing); after the swap the new version proves itself at its next start.
- **The window closed, or killed, while the new version proves itself, or the Mac's user logged out:** that goes on without it, and Loge opens again when the old
  version is back, with the reason (below). A window that seems to stay is waited for once, also when the way back is
  refused and tried again later, and does not keep the old version away.
- **After the way back** the page where Loge opens (`web/src/routes/open.tsx`, before the player or the start page) says
  once that the new version did not work here and the old one is back with the settings and data from before; "OK"
  marks it seen, as under Settings, Updates.
- **Opened several times** meanwhile: one launcher prepares the tool, the others wait for it and end.
- **The older way back** stays until the next update is confirmed. An update that was refused, found no room, was cut short
  or did not work leaves it as it was.
- **A way back that is refused** (the password dialog closed) ends there; the version that works opens again. Only when
  the program was replaced in part does the next start go on with it.
- **A version that did not work** and whose way back needs a password on Linux: Loge asks at each start until it is given, for the
  data may be the new version's already.
- **macOS that does not let the old version come back** (App Management): a dialog says so and where to allow it, also
  when a swap that failed half way cannot be undone. Nothing opens until then; the next start after that brings the old
  program and its data back, at once and without waiting for the tool that ended. The dialog closes by itself after five
  minutes; opening Loge again meanwhile shows no second one on top of it.
- **Linux, other packages:** Loge repairs its own package only. While other packages are unfinished an update does not start
  (apt would finish them, too) and says which; a way back then goes through `dpkg` for Loge's package alone.
- **Linux without a password dialog:** `pkexec` gets the password from the desktop's polkit agent (it runs with
  `--disable-internal-agent`); some light desktops and window managers start none. Before Loge ends for an update or a
  way back, it asks polkit whether one runs in the session (`pkcheck`, then a registration over the system bus that
  polkit refuses while the session has its agent; `src/desktop/update/polkit.ts`). Without one, it says so and stays,
  instead of stopping, copying the data and opening the old version again. The tool asks again before it copies
  anything, for an update that runs at the next start. When it cannot be told (no `busctl`, no login session) the
  update goes as before.
- **Programs Loge cannot replace** (a folder that was not installed, an app the account may not change, a package without
  `pkexec`): it says so and links the package.

### Limits

- AIOStreams can load for minutes at its first start. A new version whose AIOStreams is still "starting" after 90 seconds,
  with everything else running, counts as good. One that never gets further is not noticed by the update; the way back
  by hand remains.
- The check of a new version waits up to 10 minutes for a service that is slow or does not answer. It ends sooner only when
  a service gives up: one that ended five times, or a Jellyfin that says for 30 seconds without a break that its start
  failed (`Unhealthy`; see "Life cycle").
- The list of releases comes from GitHub over https. Whoever could change it can hide a new version, but not offer an
  older or a changed one.
- Another program of the same user can change that user's own files, Loge's app included, as with every installation for one user.
  On Linux the installed program is root's.
- Installing takes Loge away for a while: some 20 seconds on Linux, about a minute on a Mac, up to three minutes on Windows (a
  small VM), where unpacking 40,000 files takes longest. Loge opens again by itself.

## Licences

This is a list of facts, not legal advice.

| Component | Licence | How it is used |
|---|---|---|
| Loge | AGPL-3.0-only | |
| AIOStreams 2.36.0 | AGPL-3.0 | separate process, unmodified source; the loopback preload is Loge's |
| Jellyfin 12.2 with web app | GPL-2.0 | separate process, unmodified; two files of Loge lie next to the web app |
| Gelato 0.26.27.0 | GPL-3.0 | loaded by Jellyfin |
| jellyfin-ffmpeg 8.1.3-2 (GPL build) | GPL-3.0 | separate program |
| Node 24.18.1 | MIT and others | |
| ICU 72.1.0.3 (Microsoft's build) | Unicode/ICU | libraries for .NET on Linux; the user's system may have none |
| WebView2 SDK 1.0.4402.50 | BSD-3-Clause (Microsoft) | Windows: two .NET libraries and the loader next to `Loge.exe`; the engine is the system's |

The bundle has the licence texts and a component list with sources in `licenses/`. The build and the smoke test check that
none is missing ([docs/release.md](release.md#notices)). Before anything is published:

1. **Gelato inside Jellyfin** (settled 2026-12-22). Gelato is GPL-3.0 and runs in Jellyfin's process. Jellyfin's
   repository says GPL-2.0, but its maintainers treat the code as GPL without a fixed version and its binaries as
   GPL-3.0 ([jellyfin#8226](https://github.com/jellyfin/jellyfin/issues/8226),
   [jellyfin#16653](https://github.com/jellyfin/jellyfin/issues/16653)); the packages a plugin builds against
   (`Jellyfin.Controller`, `Jellyfin.Model`, …) are published as GPL-3.0-only, and Jellyfin's own plugins are GPL-3.0.
   So a package may ship both, under GPL-3.0, with their source (point 2). Not legal advice.
   `pnpm desktop:build --without-gelato` still leaves Gelato out; setup then installs it from its own repository, as the
   server edition does (tested, about 10 s longer).
2. **Source offer** (done 2026-12-25). Each release attaches the source of every GPL, AGPL, LGPL and MPL component
   of the packages, of exactly the pinned version and with what its build linked in, one archive per component
   ([docs/release.md](release.md#sources)); `licenses/README.md` names them.
3. **Notices** (done 2026-12-26). The npm packages of Loge are listed with their texts in `licenses/npm-packages.txt`, the
   libraries and fonts of its web pages in `licenses/web-panel.txt` and `web-player.txt`, the libraries inside ffmpeg in
   `licenses/ffmpeg-libraries.md`; the one MPL-2.0 npm package (lightningcss) has its source in the release. Jellyfin's NuGet packages are listed with their licences and texts in
   `licenses/jellyfin-nuget.md`; five of them are LGPL or MPL, and their source is in the release's Jellyfin archive.
4. **fdk-aac inside ffmpeg** (open, needs legal advice). See below.
5. **Codecs.** The GPL ffmpeg includes H.264, HEVC and AAC encoders; patents are a question per country.
6. **Names.** "Jellyfin" is used to say what is inside, not as the product's name.

As with the server edition, Loge contains no films and hosts none. Which accounts and sources are used is up to the user.

### fdk-aac: what there is to choose from

The facts:

- The ffmpeg for Linux and Windows is built with `--enable-gpl --enable-version3 --enable-libfdk-aac` and links
  `fdk-aac-stripped`, a version of Fraunhofer's AAC library without the HE-AAC parts. The Mac's build has no fdk-aac.
- Its licence (`licenses/ffmpeg-libraries.md`) allows passing it on in source and binary form under conditions of its own,
  and says that it gives no patent licence.
- FFmpeg's `LICENSE.md` calls that licence incompatible with the GPL, versions 2 and 3, and says that a build with both may
  not be passed on. Its `configure` therefore lists `libfdk_aac` as "nonfree".
- jellyfin-ffmpeg takes it off that list with a patch of its own (`0026-remove-fdk-aac-from-nonfree.patch`) and publishes
  such builds. Whoever ships one of them relies on that reading.
- The server edition does not pass on an ffmpeg: Docker pulls Jellyfin's own image from its makers.

The ways, none of them taken yet:

| Way | What it means | What it costs |
|---|---|---|
| Keep it as it is | Loge relies on jellyfin-ffmpeg's reading, against FFmpeg's | nothing; the question stays open |
| Build ffmpeg without fdk-aac for Linux and Windows | the same source and recipes with that one library left out; Jellyfin then uses ffmpeg's own AAC encoder, as it can on the Mac | two builds of our own to make, test and keep up to date; AAC sound comes from another encoder |
| Ask jellyfin-ffmpeg for a build without it | as above, made by them | depends on them |
| Do not ship ffmpeg; fetch jellyfin-ffmpeg from its makers' release on the first start | Loge no longer passes it on; the hash stays pinned | the first start needs the network and more time; whether this settles the question is itself a legal one |

## Logs

`loge.log` is Loge itself, and each service has a file next to it:

| System | Folder |
|---|---|
| Linux | `~/.local/share/loge-desktop/logs` |
| macOS | `~/Library/Application Support/Loge/logs` |
| Windows | `%LOCALAPPDATA%\Loge\logs` |

## Checks

- `test/desktop.test.ts`, `test/desktop-supervisor.test.ts`: ports, folders, configuration, tickets, what the panel refuses,
  processes. They run on Linux, macOS and Windows; on Windows with `LOGE_DESKTOP_HELPER` set to a built `loge-helper.exe`, and
  not from a PowerShell in the same console (the Ctrl+Break test would reach it: `Start-Process -WindowStyle Hidden`).
- `test/desktop.e2e.ts`: the wizard, "Watch" and "Quit" in Chromium with the real panel and player and a simulated
  Jellyfin; the same pages as the Windows and the Mac window see them: keys, moving the window, the space for the Mac's
  buttons at three widths, signing in again.
- `test/desktop-player.test.ts`: a real `loge player` on loopback: settings, hand-off, host names, what "Watch" waits for.
- `test/desktop-update.test.ts`: signatures (also one of the real minisign program), downloads, the swap, both ways back, every
  place where it can be cut short, with folders in place of the program.
- Updates with real packages: build two versions with a throwaway key (`desktop:build --update FILE --as-version V`, `FILE` as
  `scripts/desktop/update.json` with `http://127.0.0.1:PORT` addresses, the only ones allowed without https), sign their
  manifest with `minisign`, serve the folder. Never with a real installation's data folder.
- `scripts/desktop/window-smoke.ts` (Windows and macOS, no installation): the real window with a stand-in for Loge behind it,
  closed and opened again, also while it starts and while a new version is checked, and during an update; on the Mac also a made-up logout; on Windows also with `--quit` and at the end of a session.
  Also that Loge's page comes up when it is there before the window's own has loaded, and that the window says so when it does not answer. CI compiles both
  windows and runs it for pull requests and master (the jobs `window-windows` and `window-macos`).
- `pnpm desktop:smoke`: the built bundle with the real services and a made-up add-on that serves a generated film:
  setup, second Apply, the player (sign-in, suggestions, search, play, another audio track, subtitles, going on watching), direct play, transcoding, one service restarted, crashes, port conflict, restart, stop during
  the start, a moved data folder, quit. Runs on Linux, on a Mac (`node scripts/desktop/smoke.ts /path/to/Loge.app`) and on
  Windows (`node scripts\desktop\smoke.ts %LOCALAPPDATA%\Programs\Loge`, after the installer). Needs network, because
  AIOStreams' metadata add-on is a public instance.

## Open

**Linux**
- Not tried: a real desktop session (menu entry, `xdg-open`, notifications), Wayland and Snap browsers, suspend, Fedora/Arch/openSUSE
  (the folder should run there; an `.rpm` does not exist), hardware transcoding (off; VAAPI needs the user in the `render` group and a detection).
- arm64: every component exists for it, the pins and the build do not.
- Autostart and a tray icon are left out. Loge runs until it is quit or the session ends.

**Windows**
- Tried on one Windows 11 Enterprise (x64, German, VM with 4 GB): the installer (silent), the unit tests and
  `desktop:smoke` against the installed folder.
- The window with its real WebView2, driven over its debugging port (2026-12-22): wizard, player, search, playback of
  H.264 with AAC, the slider, the other audio track (by its tone), subtitles, full screen, going on watching, the keys,
  Jellyfin's page and the way back.
- Not tried: the window by hand and on a visible desktop (the tests ran over ssh, without a desktop session), Windows 10, a downloaded installer with SmartScreen, an ARM Windows (the x64 build would run emulated), a virus scanner
  other than Defender, sleep, hardware transcoding (off; D3D11VA or QSV would be the way).
- Unsigned (see Packaging); WebView2 without the HEVC extension plays H.265 only after Jellyfin transcodes it.
- A process that a service started through another one that has ended since is no longer found as the service's
  (Windows keeps no process groups): ended with Loge (the job), not at a restart of that one service. Jellyfin starts
  ffmpeg itself, so it does not happen today.
- The window's single-instance check and `--quit` work within one Windows session: an installer run in a second session
  of the same user cannot close a window in the first (it stops Loge, and the window then shows "stopped").

**macOS**
- Tried on one Mac (M3, macOS 26): the unit tests, `desktop:smoke`, a start through LaunchServices. On GitHub's macOS 15:
  `desktop:smoke` against the app from the disk image, without the window.
- The window with its real WKWebView, driven from inside and looked at (2026-12-22): the wizard, the bar in the panel and
  the player at 1280 and 720 points, clicks on it, ⌘1 and ⌘comma, a double click on it, search, playback of H.264 with AAC,
  jumping, the other audio track, subtitles, the film's and the window's full screen, going on watching, Jellyfin's page
  and the way back. Made-up events cannot move a window: dragging it by the bar needs a hand.
- The window's web data (cookies) is per app, not per data folder: two Loge with different data folders at once share it.
- A notarised image with the quarantine of a download (2026-12-24): macOS asks once whether to open the app and says that Apple
  found nothing; after "Open" everything runs from its place, and it does not ask again. Not tried without a network.
- Quit with ⌘Q during the check of a new version, and then a logout that is called off: the app is gone, and Loge runs on without
  a window once the check is over. Opening Loge brings the window back.
- In about the last tenth of a second before the app has ended, a click on its icon is lost (macOS reports error −600); the
  next one opens Loge.
- Not tried: macOS 13 and 14, the window on macOS 15, sleep, the firewall,
  hardware transcoding (off; VideoToolbox would be the way).

**All**
- Updates were tried with real packages and a throwaway key: Linux in a Debian container with polkit and apt, Windows on one
  VM over ssh (also installed the normal way by an account without administrator rights), macOS on one Mac (M3, macOS 26),
  there with the window closing and opening again, too. On all three: updates that work, that do not (Jellyfin broken,
  launcher broken), changed packages, a cut at different steps, Loge opened several times at once, and both ways back.
  Not tried: the password dialog itself on Linux, on Windows the window closing and opening again around an update, and on macOS
  App Management refusing the swap. The window's view of the check (progress, hiding during the start, the notice after
  the way back, 2026-12-25) ran in the tests and the browser only, not yet in the real windows around an update.
- With little room on the disk a streamed film that Jellyfin repacks can still fill it: the watch the server has
  ([player.md](player.md#27f-room-for-conversions)) needs its containers.
- Real debrid services and public add-ons are the user's; the automated tests do not touch them.

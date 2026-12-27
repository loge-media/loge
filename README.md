# Loge

Self-hosted media at home, without the weekend of wiring.

One container starts a control panel. Everything else happens in the browser: storage (local paths or SMB/NFS), access (LAN,
own domain with automatic HTTPS, your existing proxy, or your tailnet when the host runs Tailscale), and which parts you want. Loge then creates the containers and wires
them together: Jellyfin, requests, downloads, streaming, subtitles, and optional music and audiobooks. It also ships its own
player app for films, series and music.

Loge ships **no content sources**. Indexers, add-ons and debrid accounts are yours to bring; the panel lists what the underlying
tools (Prowlarr, AIOStreams) offer and you pick. A debrid key is checked with the service at every Apply and once a day;
the Services page turns red when the key is rejected or premium has ended, and warns a week before it ends.

Status: early. There is no release yet: the server image follows the `master` branch, and Loge Desktop has no download to
offer. License: AGPL-3.0. Design notes: [docs/player.md](docs/player.md) (the player),
[docs/updates.md](docs/updates.md), [docs/desktop.md](docs/desktop.md), [docs/profiles.md](docs/profiles.md) and
[docs/release.md](docs/release.md).

## Run

Needs Docker 20.10 or newer (Engine API 1.41+); Loge speaks the daemon's own API version up to 1.47. Use Docker 28 or
newer if you can: older versions let a device on your LAN reach container ports directly, past Loge's Caddy (Apply and
`loge doctor` warn about it and say what helps; the services keep their own login either way).

```sh
docker run -d --name loge --restart unless-stopped -p 8080:8080 \
  -v /var/run/docker.sock:/var/run/docker.sock -v loge-data:/data \
  ghcr.io/loge-media/loge-server:latest
docker logs loge          # prints the one-time setup token
```

If Loge cannot use Docker's socket, the log says why and what to change in the command.

The Docker socket (`/var/run/docker.sock`) lets Loge create and change containers. It also makes Loge as powerful as root on
this host: whoever controls Loge's panel controls the machine. So give the panel a password of its own, and open it to the
internet only if you have to. None of the services gets the socket, only Loge and, for the
minutes of an update, its helper.

On a rented server, or any other host with a public address, publish the panel on the server itself only
(`-p 127.0.0.1:8080:8080`) and open it through SSH: `ssh -L 8080:localhost:8080 <server>`, then `http://localhost:8080`.
Port 8080 speaks plain http, so your password would otherwise cross the internet unencrypted. Afterwards choose your own
domain or Tailscale under access; the panel then has an https address of its own.

On a Synology, [docs/synology.md](docs/synology.md) says what to choose in the setup.

Open `http://<host>:8080`, enter the token and create the admin account (your Loge login; the panel keeps its password
only as a hash). The wizard then asks for storage (a folder on the
host, or a NAS share over SMB/NFS, each with a write test; a folder that already has files keeps its owner, and the
panel offers to run Loge as that owner), access (LAN, own domain with automatic HTTPS, your own proxy, or Tailscale),
hardware transcoding (the GPU it finds is picked for you), language and region (taken from your browser), installs
everything, lets you pick your sources from the catalogs of Prowlarr and AIOStreams and applies them on the same page,
and ends with a test that plays a public-domain film when streaming is on (streaming without any stream add-on fails
the test instead of passing unchecked). How you watch (stream, download, or both) is yours to pick: none is
preselected. The "Existing stack" step shows up only when media containers already run on the host, or a container
holds a port one of Loge's services needs. After the test, and on "Services", the panel says how to watch on a TV: the
Jellyfin app, the server's address on your network, and which login to use. A small (i) next to a word explains it. Afterwards the same pages are
the settings, and "Services" shows status, logs and restart for every container, plus the plugins' periodic jobs. One of
them, "Check the download apps", turns red once an hour when Prowlarr, Sonarr or Radarr report an error of their own
(download client unreachable, root folder missing, ...) or the media folder has less than 5 % or 10 GiB free (a
warning below 15 %).

If the media folder's disk is not mounted, Apply stops and makes nothing in its place, and Doctor says so. Once it is
mounted, Apply also restarts the services that had started without it. Loge recognises this by its own folders (Movies,
TV, ...) and writes no marker into yours.

Optional plugins are switched on under "Mode & presets": Requests (Seerr), Subtitles (Bazarr, with downloads), Audiobooks
and podcasts (Audiobookshelf) and, in hybrid mode, Keep favourites (a film marked as favourite in Jellyfin is downloaded and
kept, unless Jellyfin has it as a file already). Switching one off stops its containers and keeps their data.

**Without internet:** "Download" on a film or an episode in Loge's player makes a small file for the way (480p is about
470 MB an hour, 720p twice that) or gives you the original. The server converts one film at a time and pauses while
somebody watches something it has to convert. Finished files are deleted after a day or three and take 20 GB at most;
`player.downloadsGb` in `loge.yaml` changes that, and 0 switches it off.

**Updates:** until the first release, `:latest` is the newest build of `master`; to update, pull it and create the `loge` container
again with the same options (with Compose: `docker compose pull`, then `docker compose up -d`), then press Apply. Nothing is copied before that, so [make a backup](#backup-and-moving) first. From the first release on, each one (image tag `X.Y.Z`) pins a tested version of every service. The "Updates" tab checks once a
day for a newer release and lists what it changes; "Update" restarts Loge on the new image through a short-lived helper
container (if the new one does not come up, the old one is started again), then the services with a new pin restart once.
Before that, `/data` and those services' volumes are copied to `/data/update/`, and "Roll back" returns to the previous
release from that copy (changes made since the update are lost). Only the newest copy is kept. After a good
Apply, Loge removes the images it pulled for earlier versions, except those that copy needs; images you had already, or that
any container uses, stay. Jellyfin's cache volume is
not copied (Jellyfin rebuilds it), and "Update" refuses to start when the copies would not fit in the data folder with
1 GB to spare. If you run Loge with
Compose (also through Portainer or a NAS's container app), the panel does not swap it: the "Updates" tab says which image
to set in your Compose file. The same goes for Watchtower or a container you make anew by hand: when Loge starts as a newer
release, it copies `/data` and those services' volumes and brings the services along by itself. There is no "Roll back" for
such an update. When Loge starts as an older release than before, it leaves the services alone and says so. `LOGE_IMAGE` points the release check at another repository (a mirror).
Moving an install from before the first release: [docs/updates.md](docs/updates.md#installs-from-before-the-first-release).
A Docker call that gets no answer for 60 s fails with "Docker did not answer …" instead of holding the run lock (pulls may
stay silent for 10 minutes, helper containers for their own time limit); `DOCKER_TIMEOUT_MS` raises the 60 s on a slow host.
A run whose lock looked stale for over a minute (a paused container, a clock step) and was taken over by another run
stops before its next container or step with a failed "loge / lock" step (what it did until then stays in its result),
so the two do not go on changing the same containers side by side.

The panel writes `/data/loge.yaml`; secrets stay in `/data/secrets/` (0600). Everything the panel does can also run
without it:

```sh
docker run --rm --volumes-from loge "$(docker inspect -f '{{.Image}}' loge)" apply
```

reconciles `loge.yaml` once, prints a table and exits (non-zero if a step failed). Running it again is safe. With
`--dry-run` after `apply` it only says what it would do to each container (create, recreate and why, start, stop) and which
images it would pull, and changes nothing; `--json` prints that as JSON. The command
takes the image and the folders of your Loge container (named `loge` here), running or stopped. Do not use an image
without a version there: it can be another release, and `apply` is not a way to update. It copies nothing first, so it
stops without changing anything when the installed release is another one. Images from before this check do not stop.
Without a panel, name the release each time, from the first run on:
`docker run --rm -v /var/run/docker.sock:/var/run/docker.sock -v loge-data:/data ghcr.io/loge-media/loge-server:X.Y.Z apply`
([docs/updates.md](docs/updates.md#loge-apply-and-the-installed-release)). Only one run
changes containers at a time: while the panel (or a plugin job) runs, `apply` prints who is running and exits with code 3,
and the panel refuses Apply while a CLI run is going (`/data/run.lock`; a lock without a heartbeat for a minute is taken
over). Ctrl-C or `docker stop` ends `apply`, `job` or `export` with code 130 or 143 and releases the lock right away;
`import` finishes what it started and ends with its usual code. Helper containers an interrupted run left behind are
removed by a later start or run: a stopped one after 2 minutes, a running one once its own time limit has passed.

| Service | Port | Login |
|---|---|---|
| Panel | 8080 | your Loge login (setup) |
| Jellyfin | 8096 | the login for apps; "Open" in the panel signs you in |
| Seerr | 5055 | the login for apps (it is Jellyfin's); "Open" in the panel signs you in |
| Sonarr / Radarr / Prowlarr | 8989 / 7878 / 9696 | a Loge session, then the login for apps; "Open" signs you in |
| rdt-client (with debrid) or qBittorrent | 6500 / 8081 | the login for apps |
| AIOStreams | 3000 | user + password in `secrets/aiostreams.password`, uuid in `state.json` |
| Bazarr (Subtitles) | 6767 | a Loge session, then the login for apps; "Open" signs you in. Pick subtitle providers under Settings → Providers |
| Audiobookshelf (Audiobooks) | 13378 | the login for apps |

**Two logins.** Your Loge login is for the panel and for Loge's own player. The services get a login of their own, made up by Loge: the same
user name with a generated password (`/data/secrets/services.pass`). The panel shows it under Services → Logins as the
"login for apps": that is what a Jellyfin app on a TV or phone asks for. It is the administrator of Jellyfin and the
other services, so keep it to your own devices and add a profile for everyone else in the house (Settings → Profiles):
own history, own list, a PIN if they want one, and TVs sign in with a code ([docs/profiles.md](docs/profiles.md)). At
home the player starts with those profiles and asks nobody for a login; the same page can switch that off. The services do
not have your Loge password. The player passes it on to the panel, which checks it, and keeps nothing; only when the
panel cannot check it (it does not answer, or cannot make the session) does the player ask Jellyfin instead, which then
sees what you typed. It can be changed in the same place as the login for apps, which also signs the player out where
you used it.

Loge's Caddy answers on the port of every service (the containers themselves publish none), so the panel's session
cookie, which a browser sends to every port of a host, never reaches a service. In front of the *arr apps and Bazarr it
also lets a request through only with a Loge session (signed in to the panel; without one the browser is sent to the
panel's sign-in); their own login stays on behind it, and the panel signs your browser in. That happens on a sign-in
page at `/.loge/signin` on each service's port, which the panel's "Open" button uses (Jellyfin and Seerr: Jellyfin Quick
Connect, authorised by Loge; the *arr apps and Bazarr: the panel logs in and hands over the app's own cookie). The
apps on TVs and phones keep using the same address. With access mode "existing proxy" none of this happens: every
service keeps its own port and login, and your proxy is in front. With the player on, name your proxy's address under
Access: only then does the player tell your visitors apart (for its limit on wrong passwords) and notice HTTPS (for its
sign-in cookie).

Forgot your Loge password? Nothing can show it any more, but whoever has Docker on the host can set a new one:
`docker run --rm --volumes-from loge "$(docker inspect -f '{{.Image}}' loge)" password` prints it once and signs every browser out.

Other web services on the same host get the panel's cookie from your browser too (cookies do not know ports). The
cookie alone opens nothing in the panel: its API also wants a token that only the panel's own page holds. It still
passes Caddy's check in front of the *arr apps, so sign out of the panel when you are done if you do not trust
everything that runs on this host.

With an own domain, Loge's Caddy also serves `watch.<domain>` (Jellyfin), `requests.<domain>` (Seerr), `books.<domain>`
(Audiobookshelf) and `loge.<domain>` (panel) on ports 80/443; the download apps and Bazarr stay LAN-only.

With the player on, Loge's apps find the server by themselves in your home network: a small container without data or rights
(`loge-discovery`) announces its address there. It can be switched off under Access; it does not work with Docker Desktop.
An app that is signed in also learns the server's other addresses (Tailscale, own domain) and uses them on the way. Access
shows a QR code with these addresses, for the first sign-in; it has no password in it.

Jellyfin sees each visitor's real address through Caddy: devices at home play in full quality, visitors from the
tailnet count as away from home ("Auto" in the apps adapts to the line). If a router on your LAN passes remote devices
on under its own address (a Tailscale subnet router), list that address under Access → Advanced.

With Tailscale on the host (offered only then; MagicDNS and HTTPS certificates on in the tailnet), Tailscale Serve
publishes them on the machine's tailnet name instead: `https://<name>.<tailnet>.ts.net` (Jellyfin), `:8443` (Seerr),
`:10443` (Audiobookshelf), `:7443` (Loge's player) and `:9443` (panel), for devices in your tailnet only. Loge adds only these entries to Serve
(you tick that in the panel) and removes them again when you switch to another way.

These host ports are fixed for now. If one is already taken, only the service it is for stays closed; everything else
runs on. The run names the container that holds the port (or tells you how to find the program on the host); free the port
and run Apply again, or switch that service off. A service that Docker could not start after a restart
of the host because its port was taken for a moment is started again by the panel, which tries once a minute, ten times.

**Something wrong?** `docker run --rm --network loge --volumes-from loge "$(docker inspect -f '{{.Image}}' loge)" doctor`
checks Docker, `/data`, every container, the last run (panel or `loge apply`; a run cut off by a restart shows as
failed), the jobs, the last release check and update, and the clock, and changes nothing. A key in `loge.yaml` that Loge
does not know, for example a typo, is named there and by `apply`; it is ignored and stops nothing. For an issue, take the "Support report" on the panel's Doctor page: names and addresses
are replaced in it. The command's output leaves out keys and passwords only, not the names of folders, hosts and containers. Without `--network loge` it still runs, but cannot ask the services whether they answer;
`--json` prints the same list as JSON, and the exit code is 1 when a check failed.
The logs of the last 10 runs are in `/data/logs` and under "Download log" below a run's result, a service's own log is on the
Services page; keys, passwords and links to files are replaced by `***` in both.

**What does Loge run?** `docker run --rm --volumes-from loge "$(docker inspect -f '{{.Image}}' loge)" compose > compose.yaml`
writes its containers as a Compose file, to read, to compare after an update, or to go on without Loge: it uses the
same volumes. Secrets are left out; the file names each one and where its value is. Loge itself does not use the file, and it
must not run next to Loge.

`docker run --rm ghcr.io/loge-media/loge-server --help` lists every command, `version` prints Loge's version.

**Messages when something breaks (off by default).** Loge's jobs look after the debrid account, the download apps and more. With an
address in `/data/loge.yaml` Loge sends one message there when a job fails twice in a row, when it works again, and when it has a
warning (premium ends in a week):

```yaml
notify: { url: https://push.example/loge-alerts }
```

Any push service or webhook that takes a `POST` with text works (the title comes as the header `Title`; a login goes in front of the
host, `https://user:password@…`). The message names the job, never a film, a person or a server; the reason is in the panel under
Services. A job that goes back and forth sends at most one of each kind a day, and `loge doctor` says when a message did not arrive.
Keep the address to yourself: whoever knows it can often read along.

The image has a Docker health check (`GET /api/health` of the panel every 30 s), so `docker ps`, Portainer or an Uptime
Kuma Docker monitor show the Loge container as `healthy` or `unhealthy`; one-shot runs such as `doctor` or `export` pass it.
That check is about the panel only. To hear when any part of Loge is down, add an HTTP monitor (Uptime Kuma, Gatus) for
`http://<host>:8080/api/health/stack`: it answers `200` while every container Loge runs or uses is up and no regular job has
failed, else `503`. It needs no sign-in and tells nothing but `{"ok":true}` or `{"ok":false}`; the panel says what is wrong. The
answer can be 30 seconds old, and while an Apply or an update is at work it stays as it was.

## On one laptop, without Docker

Loge Desktop is for one person on one computer who only wants to stream: Loge's player, Jellyfin, AIOStreams and Gelato run as
background programs of your user, reachable from this computer only. Install it, start "Loge", answer three questions, press "Watch".

| System | Package | Opens in |
|---|---|---|
| Linux on x86-64: Debian 12, Ubuntu 22.04 or newer | `.deb` | your browser |
| Mac with Apple Silicon: macOS 13.5 or newer | `.dmg` | a window of its own |
| Windows 10 or 11 on x64 (tried on Windows 11 only) | installer (`.exe`) | a window of its own |

It is early, and there is no download yet: `pnpm desktop:build` makes the package. Once there are releases, Loge Desktop looks for new
ones itself and installs one when you say so, if Loge's key has signed it. What it does, what it ships under which licences and
what is open: [docs/desktop.md](docs/desktop.md).

## Playing away from home (bitrate and buffering)

Measured on a 4-core test VM with software transcoding:

- **Pick the quality yourself when you are away.** In the Jellyfin player's quality menu (e.g. 5 Mbps) Jellyfin
  transcodes to that rate, for downloaded and for streamed titles alike; a 4-core CPU did that at 2–5× real time.
  On a 6 Mbit/s line, a 4K title stalled 16 times in two minutes on "Auto" and played through at 5 Mbps.
  Loge leaves transcoding allowed for its Jellyfin user and sets no remote bitrate limit (Jellyfin's default).
- **"Auto" does not lower the quality by itself.** Behind Loge's Caddy and Tailscale Serve, Jellyfin sees every
  client as part of the local network, so the apps never test the connection and Jellyfin's remote bitrate limit never
  applies. Until that changes, choose the bitrate by hand on a slow connection.
- **Server side** needs no tuning. What Jellyfin converts or repacks for a device it writes to the disk first. Loge switches on
  Jellyfin's throttle and its deleting of old segments (once; switch them off in Jellyfin and they stay off), and with less
  than 5 GB free it holds back a conversion that is far ahead of its viewer
  ([docs/player.md](docs/player.md#27f-room-for-conversions)). When the connection to the debrid service drops, Jellyfin starts a new transcode
  at the next segment the player asks for; with the player's usual 30 s buffer that was not even noticed.
- **Subtitles on streamed titles:** the first time a text subtitle that is part of the file is shown, Jellyfin reads
  the *whole* file once to get it (a 24 GB release: 24 GB from your debrid service). The video starts meanwhile and the
  subtitle appears when the read is done; a player that burns the subtitle into the picture (some TV apps, ASS
  subtitles) waits for it, which took 3½ minutes for a 4K film. Releases often mark an English subtitle as "default";
  set Jellyfin → Settings → Subtitles → "Subtitle mode" to "Only forced" or "None" if you do not want them.
- **A bigger buffer in the app**, where the app allows it:
  - *Jellyfin Media Player* (desktop, mpv): Settings → mpv configuration at the bottom, or an `mpv.conf` in its data
    folder (Linux `~/.local/share/jellyfinmediaplayer/`, Windows `%LOCALAPPDATA%\JellyfinMediaPlayer\`, macOS
    `~/Library/Application Support/Jellyfin Media Player/`), e.g. `cache=yes`, `demuxer-max-bytes=500MiB`,
    `demuxer-readahead-secs=120`.
  - *Kodi* with the Jellyfin add-on: Settings → Services → Caching (Kodi 21 and later; before, `advancedsettings.xml`).
  - The web player and the official Android, iOS and TV apps have no buffer setting; Android can hand playback to an
    external player such as mpv or VLC, which have their own cache settings.

## Already running Jellyfin, Sonarr, Radarr, Bazarr or Seerr?

Loge finds them by their image (linuxserver, hotio or official; any container name, Compose or not) and can use them
instead of creating its own: the panel's "Existing stack" page (in the wizard it appears when Loge finds one), or from
the shell

```sh
docker run --rm -v /var/run/docker.sock:/var/run/docker.sock -v loge-data:/data ghcr.io/loge-media/loge-server adopt
```

lists what it finds, whether it can read the API keys, what Loge would add and what it would change in your containers,
which host ports Loge's own services need that a running container already holds, and prints the `adopt:` section for `loge.yaml`. Loge never pulls, recreates, stops, restarts or removes a container it
did not create. Jellyfin can be adopted alone; Sonarr, Radarr and Prowlarr only together with it and as a whole (Loge
then sets up none of the download side itself). Your Seerr or Jellyseerr can be adopted together with the Jellyfin it
belongs to, your Bazarr together with your Sonarr and Radarr; Loge then creates none of its own and only adds a missing
Radarr/Sonarr server or connection to yours. Overseerr works with Plex only and is left alone.

## Backup and moving

`export` writes the settings of an install into one file, `import` puts them into an empty `loge-data` volume: on a new
host, or after the volume was lost.

```sh
# on the old host: writes ./loge-<version>-<date>-<time>.json.gz
docker run --rm --volumes-from loge -v "$PWD":/out "$(docker inspect -f '{{.Image}}' loge)" export --out /out

# on the new host, before Loge runs there (stop it first if it does)
docker run --rm -v loge-data:/data -v "$PWD":/in ghcr.io/loge-media/loge-server import /in/loge-<version>-<date>-<time>.json.gz
```

In one line, without a file in between: `--out -` writes to stdout, and `import -` reads from stdin (`docker run` needs `-i`
for that). Everything else `export` says goes to stderr.

```sh
# from the old host straight to the new one
docker run --rm --volumes-from loge "$(docker inspect -f '{{.Image}}' loge)" export --out - |
  ssh newhost docker run -i --rm -v loge-data:/data ghcr.io/loge-media/loge-server import -

# into a file only you can read (made with >, it gets your shell's permissions, hence the umask)
(umask 077; docker run --rm --volumes-from loge "$(docker inspect -f '{{.Image}}' loge)" export --out - > loge-backup.json.gz)
```

**Encrypted**, for a copy that leaves the host: put a passphrase of at least 12 characters into a file (here `./pass`) and
give that file to both commands. The passphrase itself never goes on the command line, where others on the host could see it.

```sh
# writes ./loge-<version>-<date>-<time>.json.gz.enc
docker run --rm --volumes-from loge -v "$PWD":/out -v "$PWD/pass":/pass:ro "$(docker inspect -f '{{.Image}}' loge)" \
  export --out /out --passphrase-file /pass

docker run --rm -v loge-data:/data -v "$PWD":/in -v "$PWD/pass":/pass:ro ghcr.io/loge-media/loge-server \
  import /in/loge-<version>-<date>-<time>.json.gz.enc --passphrase-file /pass
```

Keep the passphrase somewhere other than on this host, for example in a password manager: **without it nobody can open the
file**, and it cannot be recovered. A wrong passphrase or a damaged file is refused and changes nothing. Unencrypted files,
also older ones, are imported without it. The copies Loge makes by itself are not encrypted; they lie next to the same
secrets in `/data`.

Without a shell on the host, "Download backup" on the panel's Updates page gives you the same file (it asks for your
Loge password again and keeps no copy on the host); restoring it still goes through `import` as above.

Then start Loge as under "Run", sign in with your Loge login and press Apply: the services are created and wired again
with the same logins and API keys. Without `--out` the file goes to `/data/backup/` (an update or "Roll back" leaves that
folder alone), which only helps while the volume still exists.

**Loge also keeps copies by itself**, as the same kind of file in `/data/backup/`: one a day, the last 7 of them (the job
"Back up the settings" on the Services page; `backup: { keep: 14 }` in `loge.yaml` changes the number, `keep: 0` switches
it off), and one of the settings an `import --force` replaces. The daily ones help after a change gone wrong, not after a
lost disk: copy the folder to another machine for that. Loge deletes only its own daily files (`loge-auto-…`).

```sh
# which copies there are, and one of them back
docker exec loge ls /data/backup
docker stop loge
docker run --rm --volumes-from loge "$(docker inspect -f '{{.Image}}' loge)" import /data/backup/loge-auto-<version>-<date>-<time>.json.gz --force
docker start loge   # then press Apply
```

- **Household profiles**: on the same server they keep their Jellyfin accounts with history, PIN and password as they are
  now; someone who joined after the backup is switched off, not deleted. On a new server without the old Jellyfin volumes
  they get new accounts, and whoever had a PIN or password needs a new one (page Profiles): Loge does not know it. A
  user of the same name that Loge did not make is never touched; Apply says so.
- `export --out /out` stops when nothing is mounted at `/out` (`-v "$PWD":/out`), as the file would be gone with the
  container.
- The file holds `loge.yaml`, everything in `/data/secrets/`, `state.json` and the panel accounts (`panel.db`), so **every
  secret of the install** is in it: the services' password, API keys, debrid key (your Loge password only as a hash). It is written with mode 0600 and belongs to
  root; keep it as safe as a password.
- Not in it: the data of the services (Jellyfin's watched state and users, the *arr databases, download history) and your
  media. Back up the `loge-*` Docker volumes and the media folder yourself. Files that `loge.yaml` names outside
  `/data/secrets/` are not in it either; `export` lists them.
- `import` only writes files, it starts and changes no container. From `state.json` it takes the panel's own entries
  only; what earlier runs noted about the services is left out, so the first Apply checks and sets up every service again. It refuses when the volume already holds a `loge.yaml`;
  `--force` then replaces the settings, all secrets and the panel accounts with those from the file. It saves the replaced
  ones to `/data/backup/…-before-import.json.gz` first (and changes nothing when that fails) and prints how to get them back. It also refuses a
  file written by a newer Loge than the one importing it.
- Like `apply`, both exit with code 3 while an Apply or a plugin job is running; run them again afterwards.
- After a crash or power cut, a file in `/data/secrets/` can be left empty or `state.json` cut short. Loge then stops
  with a message that names the file instead of making a new key or starting over, and `doctor` lists it. Restore it with
  `import` from a recent export, or delete the empty secret so the next Apply makes a new one (a service whose login or
  API key it held then needs that login set again).
- `/data/state.json.lock` lets only one Loge process at a time change `state.json` (the panel and an `apply` or `job`
  container). The lock is held by the operating system and ends with the process, also when it is killed, so the file
  never needs to be removed by hand; removing it while a Loge process runs would let a second one write next to it.
  `state.json.lock.next` next to it is the queue: who waits for the lock gets it before a process that just had it.
  Neither holds data or is in an export. If a change has to wait more than 5 s for others, it is not saved and the step that made it fails with a message that says so; run it again.

### Settings in a volume without a name

Started without `-v loge-data:/data`, Loge keeps its settings in a volume that Docker names with 64 random digits. Everything
works, also "Update" in the panel, until the container is removed and made again by hand: the new one gets a new, empty
volume. Loge says so in its log, on its pages and in `doctor`. To move everything to the volume `loge-data`:

```sh
docker stop loge
# copies everything; stops with a message if loge-data already holds something
docker run --rm --volumes-from loge -v loge-data:/new --entrypoint sh "$(docker inspect -f '{{.Image}}' loge)" \
  -c 'if [ -n "$(ls -A /new)" ]; then echo "loge-data is not empty" >&2; exit 1; fi; cp -a /data/. /new/'
docker rename loge loge-old
```

Then start Loge as under [Run](#run). When your settings are all there, `docker rm -v loge-old` removes the old container and
its volume. Loge's services keep running meanwhile; with Compose, add `loge-data:/data` to the file instead of the last step.

## Removing Loge Server

This deletes Loge, its services and everything they noted (watched state, users, download history). Your films and series
stay: these steps delete nothing in the media and downloads folders, whether they are on this host or on a NAS. If you may
want to come back, [make a backup](#backup-and-moving) first; it holds the settings and logins, not the watched state.

1. **Tailscale:** if Loge is reached through it, choose "Only at home (LAN)" under Access and press Apply. That takes Loge's
   entries out of Tailscale Serve; without Loge you would have to do it by hand.
2. **Your own containers** that Loge uses (page "Existing stack") are not touched below, but they are on Loge's network. Take
   each one off it: `docker network disconnect loge <container>`. What Loge added inside them (connections, a library, a
   plugin) stays; the page lists it.
3. **The rest,** on the host. `loge` and `loge-data` are the names from the [install command](#run); with Compose, use yours.

   ```sh
   docker rm -f loge
   docker rm -f loge-previous          # only there after an update that was cut off
   docker ps -aq --filter label=loge.managed=true | xargs -r docker rm -f -v    # the services
   docker ps -aq --filter label=loge.helper=true | xargs -r docker rm -f -v     # helpers, if one was left behind
   docker volume ls -q --filter label=loge.managed=true | xargs -r docker volume rm
   docker volume rm loge-data          # Loge's settings, accounts and keys
   docker network rm loge
   ```

   Before the volumes go, `docker volume ls --filter label=loge.managed=true` shows which ones that are. The images stay until
   you remove them (`docker image ls`, `docker image rm`).

Loge Desktop is removed like any other program of your system. The Windows uninstaller asks about its data; on Linux and macOS the
data stays in the folder that holds [`logs`](docs/desktop.md#logs) until you delete it, and so does the cache (`~/.cache/loge-desktop`,
`~/Library/Caches/Loge`).

## Development

[CONTRIBUTING.md](CONTRIBUTING.md) is the short way in, [SECURITY.md](SECURITY.md) says how to report a security problem.

```sh
pnpm install
pnpm typecheck && pnpm lint && pnpm test
pnpm exec playwright install --only-shell chromium  # once for the browser tests
pnpm test:e2e           # build the panel and run the Chromium wizard tests
pnpm check:sources      # fails if any tracked file names an indexer or stream add-on (hashed denylist)
LOGE_DATA=./data node src/main.ts serve   # panel on :8080 against the local Docker socket; not on a host that runs Loge
pnpm dev:web                              # UI with hot reload on :5173, /api proxied to :8080
LOGE_DATA=./data node src/main.ts apply   # one reconcile run of ./data/loge.yaml
LOGE_DATA=./data node src/main.ts job favourites   # run one plugin job now
docker build -t loge:smoke . && scripts/smoke.sh   # end-to-end against real Docker; not on a host that runs Loge
pnpm release:dry        # a release folder (checksums, download manifest, notes) without publishing anything
```

Releases (server image, Loge Desktop for Linux, macOS and Windows, checksums and the website's download manifest) come
from `.github/workflows/release.yml`, as a draft for a tag: [docs/release.md](docs/release.md).

The wizard tests use a fresh data directory per scenario, the built panel, a loopback Hono server and Chromium.
They exercise setup, storage checks, resuming after reload, automatic source selection, final checks and the Services
page for downloads, hybrid mode and audiobooks. Docker, provisioning, catalogs and external account and playback
checks are simulated. No running stack or accounts are needed.

The unit tests fake Docker. `scripts/smoke.sh` (CI job "smoke") runs the built image against a real daemon, first with
Jellyfin only: apply twice, a second apply against the run lock, doctor, a leftover helper, then export, a wiped host, import and
apply again; then Radarr and Prowlarr behind Caddy (no session: sign-in redirect and 401, with the session: open) and a
Jellyfin sign-in through the sign-in page; last a foreign Jellyfin, Sonarr and Radarr under odd names that Loge adopts
without recreating or restarting them, and then their own Seerr and Bazarr as well (Loge runs no container of its own
any more). No image is pushed from a commit that fails it.

The server runs its TypeScript directly on Node 24 (type stripping): Hono, better-auth (SQLite via `node:sqlite`), `yaml`,
`zod`. The UI (React, TanStack Router/Query, Tailwind) is built with Vite into `web/dist` (`pnpm build:web`, done by the
Dockerfile) and calls the API through Hono RPC.

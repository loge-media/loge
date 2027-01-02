# Updates

- [Updating by hand](#updating-by-hand)
- [From the first release on](#from-the-first-release-on)
- [What stays on the disk](#what-stays-on-the-disk)
- [How it works inside](#how-it-works-inside), for people who want to know, or whose update got stuck:
  [Loge under Compose](#loge-under-compose), [the image changed outside the panel](#when-the-image-is-changed-outside-the-panel),
  [when the helper dies](#when-the-helper-dies),
  [when Jellyfin was cut off while it changed its database](#when-jellyfin-was-cut-off-while-it-changed-its-database),
  [old images](#old-images), [files](#files)
- [Installs from before the first release](#installs-from-before-the-first-release)

## Updating by hand

There is no finished release yet: `:latest` is the newest build of `master`, and 0.3.0-rc.1 is a test version with the tag
`:0.3.0-rc.1`. The "Updates" page looks for finished releases (`X.Y.Z`) only. It shows neither a newer build under the tag `latest` or `edge` nor a newer test version (`X.Y.Z-rc.1`), so you fetch
those yourself. Loge copies nothing before an update that keeps the version number, so [make a backup](backup.md) first.

- **Compose:** `docker compose pull`, then `docker compose up -d`.
- **`docker run`:** `docker pull ghcr.io/loge-media/loge-server:latest`, then `docker rm -f loge` and [the same command](install.md#docker-run)
  as on the first day. The settings are in the volume `loge-data` and stay.
- **A test version** has a tag of its own that never moves: put the newer one in your Compose file or in the commands.

Then press Apply in the panel (Settings → Apply), so that the services follow.

## From the first release on

Each release (image tag `X.Y.Z`) pins a tested version of every service. The "Updates" page checks once a day for a newer one and
lists what it changes.

**"Update" in the panel** restarts Loge on the new image through a short-lived helper container. If the new one does not come
up, the old one is started again. Then the services with a new version restart once. Before that, `/data` and those services'
volumes are copied to `/data/update/`. "Roll back" returns to the previous release from that copy; changes made since the
update are lost.

**Under Compose** (also through Portainer or a NAS's container app) the panel does not swap Loge: the page says which image to
set in your Compose file. The same goes for Watchtower or a container you make anew by hand. When Loge starts as a newer release,
it copies `/data` and those services' volumes and brings the services along by itself. There is no "Roll back" for such an update.

When Loge starts as an older release than before, it leaves the services alone and says so. `LOGE_IMAGE` points the release
check at another repository (a mirror).

## What stays on the disk

Only the newest copy is kept. "Update" refuses to start when the copies would not fit in the data folder with 1 GB to spare.
Jellyfin's cache volume is not copied, because Jellyfin rebuilds it.

After a good Apply, Loge removes the images it pulled for earlier versions, except those that copy needs. Images you had
already, or that any container uses, stay.

## How it works inside

How Loge moves to another release and back. Cited from `src/update.ts`.

A release is an image tag `X.Y.Z` of Loge's own image (`ghcr.io/loge-media/loge-server:X.Y.Z`), built by CI from a git tag `vX.Y.Z`. There is none yet, only
the test version `0.3.0-rc.1`: until the first one `:latest` is the newest build of `master`.
Its `versions.json` is the tested set: Loge's version and the pinned image of every service. Updating Loge means running a
newer image; the services follow because their pinned image is part of the spec hash.

- **Release check:** the controller reads its own container (image, mounts, ports), asks that image's registry for the
  tag list (anonymous token, like `docker pull`; plain HTTP only where the Docker daemon itself treats the registry as
  insecure) and takes the newest `X.Y.Z` above its own version. A new release is pulled once, its `versions.json` read from
  the image, and the panel shows what changes ("Radarr 6.4.3 → 6.4.4"). Checked at start and every 24 h; "Check now".
  `LOGE_IMAGE` overrides the repository (a mirror, a local registry).
- **Update** (button on the new "Updates" tab): refused while a run is active or when Loge does not run in a container.
  The controller takes the run lock (`run.lock`), pulls the image, writes a plan to `/data/update/plan.json` and starts a short-lived helper container from its *own* (known
  good) image, with its mounts, on the loge network. The helper:
  1. stops the controller, takes over the run lock and copies `/data` (without `update/`, `backup/`, locks and temp files)
     to `/data/update/<from>-<time>/data`;
  2. renames it to `<name>-previous` and creates `<name>` from the same settings (env, mounts, ports, restart policy, user
     labels; only what differs from the old image's defaults) with the new image. It is on the same networks before it
     starts, with the aliases, the fixed address and the driver options set there; addresses Docker assigned are not kept.
     A MAC address set by hand is not either: Docker does not tell it from an assigned one. A Loge that was started
     without `-v loge-data:/data` keeps its volume: the helper and the new container get it by the name Docker gave it;
  3. waits up to 3 min for the new panel to answer with the new version, then removes `<name>-previous`;
  4. if it does not: logs the new container's last lines into the plan, removes it, restores `/data`, renames and starts the
     old one again ("rolled back automatically"). If Docker refuses to start the old one because one of its networks was
     removed meanwhile, or another container took its fixed address, it runs without that network and the Updates tab
     names it: `docker network connect` brings it back.
- **One thing at a time:** from the button until the new controller starts its own Apply, the run lock is held, first by
  the controller, then by the helper. Apply, jobs, `loge apply`, `loge job`, backups and a service's Restart button
  refuse meanwhile. `loge apply` saves its result in `state.json` before it lets go of the run lock. When a restore puts
  the copy of `/data` back, it also holds the lock of `state.json` (`state.json.lock`) while it swaps the files: a write
  that is under way finishes first, and one that starts later reads the restored file. Under that lock the restore only
  renames (the current files aside, the copy in, or all back if a rename fails); removing what it replaced comes after,
  so a slow disk cannot hold up the run lock's heartbeat.
- **After the swap** the new controller sees the plan and runs Apply by itself (visible on the Updates and Apply pages).
  Before a container is recreated because its *image* changed, its named volumes are copied into
  `/data/update/<from>-<time>/volumes/` (the container is stopped first, so databases are consistent; media is never copied).
  Networks a user connected to a service's container (`docker network connect`) are kept, with aliases and a fixed
  address: they are noted in `state.json` before the old container goes, until the new one runs, so an Apply that breaks
  off in between loses nothing. If such a network is gone or the address is taken, the service starts without it and the
  step says so. What was set on the `loge` network itself is not kept.
  If a copy fails, the service runs on with its old image and the step fails. Any later Apply, also `loge apply`, copies
  what is still missing while the rollback is offered, and never copies a volume twice.
  A service whose container is missing (an earlier Apply removed it and could not create the next one) is copied too,
  before anything touches its volumes, unless `state.json` says it already ran on the new image. Volumes that do not
  exist or are empty are passed over, so a service that is new in a release starts without a copy.
- **Failed steps** are tried again twice, 20 s apart (a service with a new image may answer late). If some still fail, the
  update counts as failed: the page says how many, the rollback stays offered, and "Apply again" (or any other Apply)
  finishes it. The update then turns to done.
- **What a copy holds** is listed in its `manifest.json`: every file of the settings and every volume, with size and
  SHA-256. A volume is listed once all volumes of its service are complete, before the service gets its new image. A
  missing, emptied or changed file is found before anything is stopped or deleted. The new release writes the manifest for
  a copy an older release's helper made, as its first step. A backup without a manifest is not offered as a rollback. If a
  copy is damaged, a service that would need it keeps its image; deleting that folder below `/data/update/` gives up the
  way back and lets the next Apply go on.
- **Roll back** (button, while the last update's backup exists, however many attempts failed since). The helper
  1. reads the whole backup and compares it with its manifest, before it stops anything;
  2. stops Loge and the services concerned, and copies the present settings and volumes to `/data/update/now`;
  3. restores the settings and volumes of the backup and starts the previous image, which then runs Apply and puts the
     services back on its pins.

  If a step fails, settings and volumes go back to what `now` holds before any service starts: a newer image never starts on
  the older data. If even that fails, the services concerned stay stopped, every Apply is refused, and Loge tries again at
  its next start or with "Roll back". A rollback needs room for one more copy of these volumes.
  Changes made since the update (new requests, watched state) are lost, the panel says so. Only the last backup is kept.

## Loge under Compose

"Update" does not start for a container that Compose made (its labels `com.docker.compose.project` and `.service`).
A swap would keep those labels, and Compose would go on taking the container for its own: `docker compose up -d` leaves it
alone until something in the file changes, and then creates it anew with the image in the file. That can be an older
release on data a newer one has used. The Updates tab says instead what to change in the file.

A container that an earlier release of Loge swapped is recognised by its label `com.docker.compose.image`, which names
another image than the one it runs, while it runs from a version tag (another tool that changed the tag leaves the same
trace). The tab then asks to
correct the file. "Roll back" stays possible for such an update.

## When the image is changed outside the panel

Compose, Watchtower, or a container made anew by hand (`src/external-update.ts`). Each start of the panel compares its own
version with the release `state.json` recorded at the start before, once the setup is finished:

- **A newer one:** before anything writes to `/data`, it is copied to `/data/update/<from>-<time>/`, and the change is noted
  as an update whose swap is done. From there everything goes as after "Update": one Apply, the volumes of a service copied
  before it gets its new image, failed steps tried again twice. It does not start when the copies would not fit. If
  `/data` could not be copied at the start, the next Apply does it before it changes any service.
- **An older one** (somebody set the image back): no service is changed, because data that a newer version has used may be
  of no use to an older one. The Updates tab says so and names the release to return to. Pressing Apply nevertheless brings
  the older versions in, after a copy of the volumes.
- **The same one:** nothing happens. Two builds with the same version number but other pins are not told apart; press Apply.

It is tried once per change. If Loge is restarted while the services follow, it goes on at the next start, three times at
most; then, or when steps still fail, the Updates tab says so and "Apply again" finishes it. "Roll back" is not offered: the
image it would need belongs to Compose, or is not known. The copies stay in `/data/update/`; older ones go once the
services run on their new versions.

## `loge apply` and the installed release

An image brings its own pins, so `loge apply` from another release would change the services without the copies above. It
therefore looks, under the run lock and before it changes anything, which release is installed:

1. A container that runs Loge's panel on the same `/data` decides (a running one before a stopped one). The same image,
   or a panel that answers with the same version, is fine. Another version, no answer, or a stopped container of another
   image: `apply` stops with exit code 1.
2. Without such a container the release counts that `state.json` recorded (each start of the panel and the first
   `loge apply` do), else the last finished update. Another one: `apply` stops.
3. No Loge services and no data of theirs: a first install, which goes ahead and is recorded.
4. Services or data, but nothing that tells the release (installed by a release without this check, and no panel): `apply`
   runs, but no service that has a container or data gets another image. A run without failures records the release.

To go on after a refusal, use the image of the installed release ([the usual command](command-line.md#how-to-run-a-command) takes it from the container), and
the "Updates" tab to change the release.

What this cannot stop: images and binaries from before this check, which know nothing of it. Replacing Loge's own container
is another way to change the release, see "When the image is changed outside the panel".

## When the helper dies

Killed, out of memory, or a power cut. Look first, delete nothing:

```
docker ps -a --filter name=loge --format '{{.Names}}  {{.Status}}  {{.Image}}'
```

- **`loge-updater` is `Up`:** it is still at work, wait. Copying large volumes takes a while.
- **`loge` runs:** nothing to do. The release that runs finishes the update, or closes it as failed.
- **`loge` is stopped (`Exited`), there is no `loge-previous`:** `docker start loge`.
- **There is `loge-previous` but no `loge`:** `docker rename loge-previous loge && docker start loge`.
- **`loge` says `Created` and there is `loge-previous`:** the new container was made but never started. Move it aside, do not
  remove it:

  ```
  docker rename loge loge-unstarted && docker rename loge-previous loge && docker start loge
  ```

  `loge-unstarted` holds no data of its own. Once Loge works again, and `docker ps -a` still shows it as `Created`, it can
  go with `docker rm loge-unstarted` (without `-f` and `-v`).

Loge then puts its settings back at its start, and after a cut short rollback also the services' data, before it starts
them. With large volumes the panel takes a while to appear; `docker logs loge` shows what it does. After that everything is
as before the attempt: to go on, press "Update" or **"Roll back" once more**.

## When Jellyfin was cut off while it changed its database

A new Jellyfin changes its database at its first start; a large library takes minutes. It copies the database first, to
`data/SQLiteBackups/` in its volume, and puts a lock into it, as a row in a table. A power cut or a kill at that moment leaves
the lock and half a change behind. Every later start then waits without an end: Jellyfin's page stays at "starting". Taking out
the row is not enough, because some of the changes fail at the half that is there already.

**The next Apply ("Try again") repairs that** (`src/jellyfin-lock.ts`). While Jellyfin does not answer, Loge looks every 45 seconds
whether a copy in `SQLiteBackups` has the same lock in it. Only a start that found the lock there can have made such a copy, so
whoever took it is gone. Without one the change may still be going on, and Loge waits and touches nothing. Then Loge stops
Jellyfin, puts back the copy from before the change, and starts it: Jellyfin makes the whole change again. Nothing is lost,
since Jellyfin did not run in between. If the repair fails, for example because no copy is surely the right one, the database
stays the one it was and the run says why. Loge does nothing of this to a Jellyfin of your own that it only uses.

The database as it was is kept in Jellyfin's volume, in a folder that the run names: `data/loge-copy.<date>T<time>` (UTC). Delete it
once your films, series and watched marks are all there. Jellyfin leaves its own copies from the starts that were cut off or
waited as well; they are as large as the database each.

```
docker exec loge-jellyfin sh -c 'ls -d /config/data/loge-copy.* /config/data/SQLiteBackups/*'
docker exec loge-jellyfin rm -r /config/data/loge-copy.<date>T<time>
```

If the run says it could not repair it: after an update from the panel, "Roll back" returns to the release before, with
Jellyfin's data from before the update. Otherwise put a copy back by hand. The right one is from the start that was cut off,
not from one of the starts after it: those have the lock and the half change in them. The names are the times (UTC).

```
docker stop loge-jellyfin
docker run --rm -v loge-jellyfin-config:/config --entrypoint sh "$(docker inspect -f '{{.Image}}' loge)" -c \
  'cd /config/data && cp -p SQLiteBackups/<name>_jellyfin.db next.db && mkdir as-it-was && cp -p jellyfin.db* as-it-was/ &&
   rm -f jellyfin.db-wal jellyfin.db-shm && mv next.db jellyfin.db'
docker start loge-jellyfin
```

## Old images

After every Apply without failures (also the one after an update or a rollback) Loge removes images of earlier versions,
one line in the log says which (`src/images.ts`). A failure there changes nothing about the run. It removes an image only when
all of this holds, and never with force:

- **Loge pulled it itself.** Each pull is noted by name and id in `/data/update/images.json`. An image that was on the host
  before, that was pulled again or got another name since, is taken for somebody else's. The small helper image, and what a
  Loge without this list pulled, stay too; `docker image ls` shows them, `docker image rm` removes them.
- **No container uses it,** running or not, Loge's or anybody's.
- **It is not needed:** not a pin of this release, not the release on offer, and not what a copy in `/data/update/` ran on.
  Those are Loge's image of that release and the images named in the copy's `state.json`. If a copy does not tell, all stay.

## Files

- `plan.json` and `history.json` (the last ten updates) are written through a temp file and a rename. One that does not
  parse anyway is moved aside as `<name>.broken-<time>` with a log line, so the Updates tab and the next start keep
  working (the history then starts empty, and "Roll back" stays hidden until the next update).
- **CI:** a tag `vX.Y.Z` builds and pushes the commit sha only, and fails if `versions.json` says another version;
  "Publish" on its release adds `:X.Y.Z` (and `:latest` for the newest stable one), so a server sees a version only
  once it is published. `master` pushes the commit sha and moves `:edge`, and `:latest` until the first release has
  its image (docs/release.md, "Image tags").

## Installs from before the first release

### One password for everything

The first builds had one password for your Loge login and for the login of every service. The first Apply of a newer one (it runs by
itself after "Update") gives the services their generated login, sets it in Jellyfin, the *arr apps, Bazarr, the download
client and Audiobookshelf, and deletes the plain-text copy of your password (`secrets/admin.pass`). Your Loge login stays as
it is; since the services have seen that password, change it under Services → Logins. Apps that are signed in to Jellyfin
stay signed in; a new sign-in needs the login for apps. A roll-back to such a build brings the old file back, but not the
old password inside the download client and Audiobookshelf: Apply there fails at their login step until you update again.

### Image name

Since 2026-12-23 the image is `ghcr.io/loge-media/loge-server`. Before that, CI pushed `ghcr.io/loge-media/loge`, a
private package that stays private and gets no new images. The release check reads the tags of the name Loge runs from,
so an install on the old name sees no newer release. Nothing changes for it by itself. To move it:

1. Export the configuration first ([`loge export`](backup.md)).
2. Recreate the controller container with the same options (name, ports, the `/data` volume, environment, restart policy)
   and the **same image it runs now**, plus `-e LOGE_IMAGE=ghcr.io/loge-media/loge-server`. With Compose: add the
   variable and run `docker compose up -d`. The version does not change, so Apply has nothing to do.
3. The Updates tab now checks the new name. "Update" moves to the next release with the copy of `/data` and the volumes
   and with "Roll back", as above. The variable is kept on the new container and does no harm there. With Compose, the tab says what to change in the
   file instead (see "Loge under Compose").

If the version the install runs is already tagged under the new name, step 2 can use `ghcr.io/loge-media/loge-server:X.Y.Z`
instead, without the variable. Don't start a *newer* release by hand: "Roll back" is not possible then.

Not there yet: release notes in the panel (a link to the GitHub release only), automatic updates of the server, signed server
images.

# Updates

How Loge moves to another release and back. Cited from `src/update.ts`.

A release is an image tag `X.Y.Z` of Loge's own image (`ghcr.io/loge-media/loge-server:0.3.0`), built by CI from a git tag `vX.Y.Z`.
Its `versions.json` is the tested set: Loge's version and the pinned image of every service. Updating Loge means running a
newer image; the services follow because their pinned image is part of the spec hash.

- **Release check:** the controller reads its own container (image, mounts, ports), asks that image's registry for the
  tag list (anonymous token, like `docker pull`; plain HTTP only where the Docker daemon itself treats the registry as
  insecure) and takes the newest `X.Y.Z` above its own version. A new release is pulled once, its `versions.json` read from
  the image, and the panel shows what changes ("Radarr 6.4.3 → 6.4.4"). Checked at start and every 24 h; "Check now".
  `LOGE_IMAGE` overrides the repository (a mirror, a local registry).
- **Update** (button on the new "Updates" tab): refused while a run is active or when Loge does not run in a container.
  The controller writes a plan to `/data/update/plan.json` and starts a short-lived helper container from its *own* (known
  good) image, with its mounts, on the loge network. The helper:
  1. stops the controller and copies `/data` (without `update/`) to `/data/update/<from>-<time>/data`;
  2. renames it to `<name>-previous` and creates `<name>` from the same settings (env, mounts, ports, restart policy, user
     labels; only what differs from the old image's defaults) with the new image;
  3. waits up to 3 min for the new panel to answer with the new version, then removes `<name>-previous`;
  4. if it does not: logs the new container's last lines into the plan, removes it, restores `/data`, renames and starts the
     old one again ("rolled back automatically").
- **After the swap** the new controller sees the plan and runs Apply by itself (visible on the Updates and Apply pages).
  Before a container is recreated because its *image* changed, its named volumes are copied into
  `/data/update/<from>-<time>/volumes/` (the container is stopped first, so databases are consistent; media is never copied).
- **Roll back** (button, while the last update's backup exists): the same helper swap to the previous image, which first
  restores `/data` and the copied volumes; the old controller then runs Apply and puts the services back on its pins.
  Changes made since the update (new requests, watched state) are lost, the panel says so. Only the last backup is kept.
- `plan.json` and `history.json` (the last ten updates) are written through a temp file and a rename. One that does not
  parse anyway is moved aside as `<name>.broken-<time>` with a log line, so the Updates tab and the next start keep
  working (the history then starts empty, and "Roll back" stays hidden until the next update).
- **CI:** a tag `vX.Y.Z` builds and pushes `:X.Y.Z` and fails if `versions.json` says another version; `master` keeps
  pushing `:latest` and the commit sha.

## Image name

Since 2026-12-23 the image is `ghcr.io/loge-media/loge-server`. Before that, CI pushed `ghcr.io/loge-media/loge`, a
private package that stays private and gets no new images. The release check reads the tags of the name Loge runs from,
so an install on the old name sees no newer release. Nothing changes for it by itself. To move it:

1. Export the configuration first (`loge export`, see the README).
2. Recreate the controller container with the same options (name, ports, the `/data` volume, environment, restart policy)
   and the **same image it runs now**, plus `-e LOGE_IMAGE=ghcr.io/loge-media/loge-server`. With Compose: add the
   variable and run `docker compose up -d`. The version does not change, so Apply has nothing to do.
3. The Updates tab now checks the new name. "Update" moves to the next release with the copy of `/data` and the volumes
   and with "Roll back", as above. The variable is kept on the new container and does no harm there.

If the version the install runs is already tagged under the new name, step 2 can use `ghcr.io/loge-media/loge-server:X.Y.Z`
instead, without the variable. Don't start a *newer* release by hand: that skips the copy that "Update" makes.

Not in B2.2: release notes in the panel (a link to the GitHub release only), automatic updates, signed images (B3).

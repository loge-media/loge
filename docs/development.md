# Development

[CONTRIBUTING.md](../CONTRIBUTING.md) is the short way in and says what a pull request needs. [AGENTS.md](../AGENTS.md) says
where things are and which rules they follow. [SECURITY.md](../SECURITY.md) says how to report a security problem.

- [Commands](#commands)
- [The pictures](#the-pictures)
- [What the tests cover](#what-the-tests-cover)
- [What it is made with](#what-it-is-made-with)

## Commands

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
from `.github/workflows/release.yml`, as a draft for a tag: [Releases](release.md).

## The pictures

```sh
pnpm docs:pictures           # all pictures of the README, into docs/images
node scripts/pictures/main.ts tour   # one of them again, without a new build
```

The script (`scripts/pictures/`) opens the built pages of the player and the panel in Chromium and photographs them. It needs
neither Docker nor the internet. Films, series and posters are invented and drawn by the script; use no real titles, posters
or logos of others. The product's name is left out where the pages allow it. Run it after a change to the look, and look at
the result before you commit it.

## What the tests cover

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

## What it is made with

The server runs its TypeScript directly on Node 24 (type stripping): Hono, better-auth (SQLite via `node:sqlite`), `yaml`,
`zod`. The UI (React, TanStack Router/Query, Tailwind) is built with Vite into `web/dist` (`pnpm build:web`, done by the
Dockerfile) and calls the API through Hono RPC.

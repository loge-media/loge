# Working on Loge

Loge is a Docker controller with a setup panel. Keep the CLI and panel on the same configuration, planning and execution path. The README is the short way in, and `docs/README.md` lists the pages for users and the design notes. When a command or a page of the panel changes, change them there. The design notes in `docs/` also contain proposals, so check the implementation and tests before assuming a feature ships.

## Where changes belong

- `src/config.ts` validates the desired state, including rules across sections. The panel merges sections in `src/panel/desired.ts`. Validate the merged state before replacing or removing live credentials. Keep trial values separate. A draft may be incomplete before the first valid configuration.
- `src/engine.ts` owns the run lock and coordinates storage, adoption, reconciliation, health and wiring. Count a failed health check in the run result even when dependent steps are skipped. A second successful Apply against an unchanged installation should report zero changes.
- `src/reconcile.ts` manages Loge-owned containers. Preseed must be repeatable until the first successful start. Test recovery on the next Apply after an interrupted operation, including failed cleanup.
- `src/adopt/inspect.ts` reads service metadata and `src/adopt/report.ts` explains planned changes. Keep discovery read-only. `src/adopt.ts` applies the adoption. Never manage the lifecycle of a user's existing containers. Keep the preview in sync with what Apply changes.
- Describe services, steps and jobs in `src/plugins/`. Put upstream API calls in `src/wire/`. Keep shared UI metadata in `src/plugins/meta.ts` free of server imports. Each wiring step has a stable `StepId` unique within its service. Use that ID for policy and the step text for display. Explicitly review which steps may run on adopted services.
- `src/panel/api.ts` composes Hono routes. Keep domain handlers in the setup, source or operation routers. Reuse validation and middleware from `src/panel/routes.ts`. Check the inferred RPC types in the web build. Wizard and settings pages share the routes under `web/src/routes/_app/`. Change navigation in `web/src/lib/steps.ts`. TanStack generates `routeTree.gen.ts`.
- `src/desktop/` is Loge Desktop (docs/desktop.md): the same configuration, wiring and panel, with processes instead of containers. Shared code sees it only through `src/native.ts` (`ctx.native`, `NativeHost`); keep Docker calls out of paths it reaches. Its versions in `scripts/desktop/components.json` must match `versions.json`.
- `src/desktop/update/` is Loge Desktop's own update (docs/desktop.md, "Updates"): only releases signed by a key in `scripts/desktop/update.json` (the public half; a build without a key does not update itself). Tests use a key and an `update.json` of their own. `tool.ts` and `root.ts` run outside the program: they import nothing but that folder, `control.ts` and `fsutil.ts`. Never test with a real installation's data folder.
- `.github/workflows/release.yml` and `scripts/release/` make a release (docs/release.md): only packages that were built and smoke-tested, named in `scripts/desktop/names.ts`; it only drafts. Validate workflow changes with `actionlint` and `pnpm release:dry`.
- `src/releases.ts` discovers versions. `src/update.ts` handles swaps, snapshots and rollback. Pin service images in `versions.json`. Preserve existing configuration files, saved state and backups across upgrades.

## Development and verification

Use Node 24 or newer and the pnpm version pinned in `package.json`. The production server runs TypeScript directly. Keep it erasable and use explicit `.ts` imports. Keep real content source names, credentials and personal infrastructure out of code, logs, docs and fixtures. Use synthetic catalog entries.

- Install with `pnpm install --frozen-lockfile`.
- For a bug fix, first reproduce the failure with a focused test. Check the retry and persisted state as well as the initial error.
- Run `pnpm typecheck`, `pnpm lint`, `pnpm check:sources` and `pnpm test`. Biome formats the code. Use `pnpm exec biome check --write <paths>` on the files you changed.
- For panel changes install Chromium once with `pnpm exec playwright install --only-shell chromium`, then run `pnpm test:e2e`. This builds the SPA and exercises it against a temporary panel on loopback. Provisioning and external services are simulated. The player's touch tests also run in WebKit, the engine of every iPhone, where `playwright install webkit` works; elsewhere they are skipped, and CI runs them.
- After a change to the look of the player or the panel, make the README's pictures again with `pnpm docs:pictures` and look at them (docs/development.md).
- CI also runs `scripts/smoke.sh` and `scripts/smoke-nas.sh` against the built Docker image. Use a disposable Docker environment for those tests. Their cleanup removes containers and volumes by name and label.

- For changes that reach Loge Desktop (its folder, the wiring of Jellyfin and AIOStreams, the panel's shared routes) run `pnpm desktop:build --no-package` and `pnpm desktop:smoke` on Linux x64: the real services from the bundle in a temporary folder, no Docker, about a minute each. A change to what differs on macOS (`proc-macos.ts`, `system.ts`, the launcher, `scripts/desktop/build.ts`) needs the same on a Mac: `--target macos-arm64 --mac SSH_HOST`, then `smoke.ts` there.

## Independent review

For new features, have a second model review the diff read-only. Supply the intended behaviour, affected code, tests run and known limitations. Ask for concrete failure cases and missing regression tests. Verify findings against the code and rerun relevant checks after fixes. Report any unavailable review or untested integration explicitly.

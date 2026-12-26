# Contributing

Thank you for looking into this. Bugs and ideas: [open an issue](https://github.com/loge-media/loge/issues/new/choose).
Security problems: [SECURITY.md](SECURITY.md), never an issue. For anything larger than a fix, ask in an issue first, before you
write it.

## Set up

Node 24 or newer, and the pnpm version from `package.json` (with Node 24, `corepack enable` brings it).

```sh
pnpm install --frozen-lockfile
LOGE_DATA=./data node src/main.ts serve   # the panel on :8080, against your local Docker
pnpm dev:web                              # its pages with hot reload on :5173
```

**Not on a computer that already runs Loge.** "Apply" in that panel works on your real Docker, and a data folder of its own
separates nothing there: the containers and volumes have the same names, so it would rebuild or stop the ones you use.

## Before a pull request

```sh
pnpm typecheck && pnpm lint && pnpm check:sources && pnpm test
pnpm test:e2e       # for a change to the panel or the player; once before: pnpm exec playwright install --only-shell chromium
```

`pnpm exec biome check --write <files>` formats. CI runs the same checks, and the built image against a real Docker.
[AGENTS.md](AGENTS.md) says where things are and which rules they follow; it is written for people as well as for coding agents.

- One topic per pull request, in English. Say first what changes for the person who uses Loge, then how you tested it. Add
  before and after pictures when something visible changes.
- A bug fix comes with a test that fails without it.
- Loge names and ships no content sources. No names of indexers or stream add-ons in code, tests, docs or issues; `check:sources`
  looks for them. Use made-up titles and entries.
- No private data: no real host names, addresses, keys or user names, also not in logs and screenshots.
- A new library or service: give its licence in the pull request.

Your contribution comes under the licence of the project, [AGPL-3.0](LICENSE).

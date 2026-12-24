# Releases

State: 2026-12-22. A release of Loge is the server image and Loge Desktop for Linux, macOS and Windows, built from one
commit by `.github/workflows/release.yml`. Every package in it was built in that run and passed its smoke test; what
is missing is named in the release with its reason. The workflow never publishes: for a tag it makes a **draft**,
and a person reads it and presses "Publish".

**Run on GitHub so far: macOS only.** A dry run on 2026-12-22 built the `.dmg` on macos-15 in under nine minutes, and the app from
it passed `desktop:smoke` there (75 checks). The Linux and Windows jobs have never run on GitHub's runners, nor has a tag.

## What a release contains

| File | Made by | Tested by | Signature |
|---|---|---|---|
| `loge-desktop_<v>_linux-x64.deb` | `pnpm desktop:build` on ubuntu-24.04 | `desktop:smoke` against the unpacked `.deb` | none (no repository) |
| `Loge-<v>-macos-arm64.dmg` | `pnpm desktop:build --target macos-arm64` on macos-15 (Apple Silicon) | `desktop:smoke` against the app copied out of the image | ad hoc, not notarised |
| `Loge-Setup-<v>-windows-x64.exe` | `Loge.exe` and `loge-helper.exe` compiled on windows-2022, the rest on ubuntu-24.04 | installed silently on windows-2022, `desktop:smoke` against the installed folder | none |
| `loge-<v>-source.tar.gz` | `git archive` of the tagged commit | | |
| `ghcr.io/loge-media/loge-server:<v>` (not a file) | `ci.yml`, called by the release | `scripts/smoke.sh`, `scripts/smoke-nas.sh` | none (BuildKit provenance attached) |
| `SHA256SUMS` | `release.ts assemble` | every file above and the two below | |
| `loge-release.json` | `release.ts assemble` | `release.ts verify` | |
| `loge-release.json.minisig` | a person, before publishing | `release.ts signature` | Loge's update key |
| `RELEASE_NOTES.md` | `release.ts assemble` | | |

GitHub's build provenance (Sigstore) is attested for every file of the draft, `gh attestation verify <file> --repo
loge-media/loge`. A private copy of the repository would need GitHub Enterprise Cloud for that: the step is skipped there, and the notes and `"attested"` in the manifest say whether there is one.

To host the files elsewhere, set the repository variable `LOGE_RELEASE_BASE_URL` (for example
`https://downloads.example/loge`). The manifest then links `<base>/download/v<v>/<file>` and `<base>/latest/download/loge-release.json`; copying the files there in that
layout is not part of the workflow.

The file names carry Loge's version and the platform and nothing a link would have to escape. The packages themselves
keep their revision: the `.deb` is version `<v>+desktop1`, as are the app and the installer (`scripts/desktop/names.ts`
has both names; `build.ts` writes the one, the release renames to the other).

## How it runs

```
version ─┬─ ci (check → smoke → image; pushes :<v> only for a tag)
         ├─ linux-x64 (build → smoke → describe)
         ├─ macos-arm64 (build → smoke → describe)
         └─ windows-programs (csc on Windows) → windows-x64 (build on Linux) → windows-smoke (install → smoke → describe)
                                  ↓ all of them, whatever their result
                               assemble (only what arrived; SHA256SUMS, manifest, notes; verify) → artifact release-<v>
                                  ↓ tag, ci passed, assemble passed
                               draft (attestations, gh release create --draft)
```

- **Tag `vX.Y.Z`** (`versions.json` must say `X.Y.Z`, `version` fails otherwise): everything, image pushed, draft made.
  A version with a suffix (`1.0.0-beta.1`) is a pre-release: the draft is marked so, and Loge's own update check, which
  takes `X.Y.Z` tags only, does not offer it; Loge Desktop does where beta versions were chosen. Running the workflow again for the same tag updates the draft, and refuses
  once the release is published.
- **By hand** (Actions → release → Run workflow): a dry run, on whatever branch or tag is chosen. Only a pushed tag
  publishes (`version` and the draft job both check the event). Nothing is pushed or released; the release folder is the
  run's artifact `release-<v>`, its notes are in the run's summary. Inputs: which desktop packages (an unknown name
  fails), Gelato in or out, and `require-signed`.
- `describe` puts each package under its release name and writes `meta.json`: checksum, signature, whether the smoke
  test ran, where it was built. `assemble` hashes everything again and refuses a package whose checksum changed since,
  whose signature is not what its job said, that is of another version or name, or whose job succeeded without it.
- A platform whose job failed is left out and named in "Not in this release". The core (`ci`) must pass for a draft.

`ci.yml` no longer runs for tags itself: the release calls it (`workflow_call`, input `publish`), so that the image of a
tag is pushed only by the run that also builds the desktop packages. Master and pull requests are as before.

## Signatures and what is missing

Nothing is signed by a certificate today. The pipeline says so instead of failing: `signing.status` in the manifest
(`signed`, `ad-hoc`, `unsigned`, read from the file where this is possible: Authenticode on Windows, dpkg-sig on the
`.deb`, `codesign -dvv` on the Mac), and a section "Signatures" in the notes with what a user will see.

| Platform | Today | What a user sees | What signing needs |
|---|---|---|---|
| Windows | unsigned | SmartScreen: "Windows protected your PC" → "More info → Run anyway" | a code signing identity (Azure Trusted Signing or an EV certificate); `signtool` or `osslsigncode` on the installer and `Loge.exe`, before `describe` |
| macOS | ad hoc | Gatekeeper blocks it; System Settings → Privacy & Security → "Open Anyway" | a Developer ID (99 USD a year) and the two steps [below](#signing-the-mac-app) |
| Linux | unsigned | nothing; the package belongs to no repository | an apt repository with a signed `Release` file |
| Docker | unsigned | nothing | cosign (keyless with GitHub's OIDC) |

Run with `require-signed` to make a release fail while a desktop package is not signed with a certificate (ad hoc does
not count). Today that always fails; it is meant for the first release after signing exists. The image is not part of
the check: it is pulled by digest.

### Signing the Mac app

By hand and only when wanted; `build.ts` and the workflow go on signing ad hoc. On the Mac whose login keychain has the
"Developer ID Application" certificate with its key, in its own Terminal (over ssh the keychain is locked):

```sh
security find-identity -v -p codesigning                               # the 40 digits in front of the name
scripts/desktop/sign-macos.sh --app Loge.app --out signed --identity 40DIGITS
```

It works on a copy, and signs every program in it, the inner ones first, each with the hardened runtime and Apple's time stamp. Only
Node and Jellyfin get a right, `allow-jit`: they make machine code while they run. Rights that the makers had put on
(Node's `get-task-allow`, for one, which Apple refuses) go. Then it checks each signature, team and right at the
program's place in the app, starts each program, packs and signs the image, and checks again what is in it. Alone in another
folder a program can pass and still be refused by Apple: a folder named like the program in it counts as a bundle. `--test` in place of `--identity` does the same without a certificate.
macOS asks whether `codesign` may use the key: "Always Allow", or it asks for each of the 30 programs.

Then to Apple, which looks through it and has to say yes before Gatekeeper lets it pass:

```sh
xcrun notarytool store-credentials loge-notary                         # once: Apple ID, team, an app-specific password
scripts/desktop/notarize-macos.sh signed/Loge_X.Y.Z+desktop1_arm64.dmg loge-notary
```

This uploads the image, after a question, names what Apple found, and attaches the answer to the image. That changes the file, so
the release has to be put together again, with **all** its packages: `assemble` makes the manifest, checksums and notes from
what lies in `--in`, and a platform missing there is missing in the release. On the same Mac, in a checkout of the tag:

```sh
gh run download RUN -D run                                             # of the release's run: desktop-*/ and release-X.Y.Z/
rm -r run/desktop-macos-arm64
node scripts/release/release.ts describe --target macos-arm64 --package signed/Loge_X.Y.Z+desktop1_arm64.dmg \
  --app signed/Loge.app --gelato left-out --smoke passed --built-on "GitHub Actions macos-15, signed by hand" \
  --out run/desktop-macos-arm64
mkdir in && mv run/desktop-* in/
node scripts/release/release.ts assemble --in in --out release-X.Y.Z --version X.Y.Z --commit SHA_OF_THE_TAG \
  --source run/release-X.Y.Z/loge-X.Y.Z-source.tar.gz --docker-digest sha256:DIGEST_FROM_THE_OLD_MANIFEST
gh release upload vX.Y.Z release-X.Y.Z/* --clobber
gh release edit vX.Y.Z --notes-file release-X.Y.Z/RELEASE_NOTES.md
```

- `--app` is the signed app itself: the kind of signature is read from it. `--smoke passed` only after `desktop:smoke` passed with it;
  `--gelato` as the run had it. A platform that the run left out needs its `--missing ID=REASON`, or `--job TARGET=failure`.
- Leave out `--attested`. The attestations of the run are for the files the run made: neither the exchanged image nor the
  new manifest, checksums and notes are covered, and `gh attestation verify` refuses them. The other packages stay covered.
- [The updates' signature](#the-updates-signature) comes last, over the new manifest.

Good to know:


- The same fingerprint listed twice is one certificate that is there twice. The digits name it; if `codesign` calls it "ambiguous" all
  the same, nothing was signed. Do not delete one before it is clear which has the key.
- From the first version with a Developer ID on, an installed Loge takes only updates signed by the same team.
- Tried on one Mac with `--test`: `desktop:smoke`, an update from an ad hoc Loge to this one, and the way back.
- Tried with a real certificate (2026-12-24): signing and starting every program, also under the rule that a program loads only
  libraries of its own team, which `--test` has to switch off. Apple refused that first image for one program,
  `jellyfin/jellyfin`; since then the folder is `runtime/jellyfin-server` and the programs are checked at their places.
- Tried with the image Apple accepted (2026-12-24): Gatekeeper with the quarantine of a download, an update from an ad hoc Loge to it
  and back by hand, and one to a signed version that does not work, with the way back by itself. macOS allowed each swap without asking.
- The ticket is on the image, not on the app in it. An update needs none, for what Loge downloads has no quarantine.

### The updates' signature

Loge Desktop installs only what this signature covers ([desktop.md](desktop.md#updates)). It is separate from the
certificates above: it tells Loge that a release is Loge's, not Windows or macOS.

Loge knows the public keys in `keys` of `scripts/desktop/update.json`; a build takes them along. It checks Ed25519
signatures only. The person who releases keeps the secret key, `loge-ed25519.key`, and its password on a computer of their
own. Both go nowhere near the repository or GitHub, and are kept twice: without them no installed Loge can be updated any
more. Only versions built with the key update themselves; older ones need one installation by hand.

A key pair is made once, with minisign 2 and a password, in a folder without older keys:

```sh
minisign -G -E -p loge-ed25519.pub -s loge-ed25519.key
```

- `-E` is needed: since minisign 2, `-G` alone makes an SLH-DSA key, which Loge refuses.
- When one of the two files exists, minisign stops. Never add `-f`: it would replace that key for good.
- The second line of `loge-ed25519.pub` belongs in `keys`. It starts with `RW`; `U0` would be an SLH-DSA key.
- For a change to a new key, ship a release with both in `keys` first.

For each release, on the draft, before "Publish":

```sh
gh release download vX.Y.Z -D release-X.Y.Z
pnpm release:verify release-X.Y.Z                                     # what is signed is what was built
minisign -S -s loge-ed25519.key -m release-X.Y.Z/loge-release.json -t "loge X.Y.Z"
node scripts/release/release.ts signature release-X.Y.Z                # would an installed Loge take it?
gh release upload vX.Y.Z release-X.Y.Z/loge-release.json.minisig
```

`-s` names the key and with it the kind of signature; minisign does not take `-E` as well. An Ed25519 key writes
`loge-release.json.minisig`. A `.minisig2` file comes from an SLH-DSA key: delete it and sign with the right key.

The signature comes from a person and not from the workflow, so that access to the repository is not enough to reach
installed computers. A run again for the same tag makes a new manifest and removes the old signature: sign it again. A
published release without a signature is not offered. The notes a user reads in Loge are `changes` in the manifest, signed with it.

Platform limits stand in the manifest per package (`requires`) and as `unavailable` entries: Linux ARM64, Intel Macs,
Windows on ARM and an ARM64 server image do not exist yet (`scripts/release/manifest.ts`, `NOT_BUILT`). Further limits
of each platform: [docs/desktop.md](desktop.md#open).

### Before a release is published

The draft lists these under "Open before this is published" (`BLOCKERS` in `scripts/release/manifest.ts`), from
[docs/desktop.md](desktop.md#licences):

1. **Source offer** for the GPL and AGPL programs: Loge's own source is attached; the upstream sources of the pinned
   versions are linked in each package's `licenses/README.md`, not attached.
2. A collected notice for Jellyfin's NuGet dependencies.

Gelato inside Jellyfin is no longer on the list: it may ship under GPL-3.0 with its source, see
[docs/desktop.md](desktop.md#licences). Release builds still leave it out unless the workflow is run with
`gelato: bundled`; setup then installs it from its own repository. `gelato` in each package's entry says which.

## The download manifest (for the website)

`loge-release.json`, schema 1, in every release:

- Of one release, never changing: `https://github.com/loge-media/loge/releases/download/v<v>/loge-release.json`.
- Of the newest published, non-pre-release one: `https://github.com/loge-media/loge/releases/latest/download/loge-release.json`.
  GitHub's "latest" skips drafts and pre-releases; for a beta the website names the tag.

```json
{
  "schema": 1, "name": "Loge", "version": "0.2.2", "tag": "v0.2.2", "channel": "stable", "dryRun": false,
  "commit": "…", "created": "2026-12-21T…Z",
  "links": { "release": "…/tag/v0.2.2", "manifest": "…", "latestManifest": "…", "checksums": "…/SHA256SUMS", "notes": "…" },
  "packages": [
    { "id": "desktop-linux-x64", "edition": "desktop", "target": "linux-x64", "os": "linux", "arch": "x64", "format": "deb",
      "label": "Linux (x86-64), .deb", "file": "loge-desktop_0.2.2_linux-x64.deb",
      "url": "https://github.com/loge-media/loge/releases/download/v0.2.2/loge-desktop_0.2.2_linux-x64.deb",
      "size": 262000000, "sha256": "…", "packageVersion": "0.2.2+desktop1", "requires": "…", "install": "…",
      "signing": { "status": "unsigned", "detail": "…" }, "smoke": "passed", "builtOn": "GitHub Actions ubuntu-24.04",
      "gelato": "left out" },
    { "id": "server-docker", "edition": "server", "format": "oci-image", "image": "ghcr.io/loge-media/loge-server:0.2.2",
      "digest": "sha256:…", "pull": "ghcr.io/loge-media/loge-server@sha256:…", "platforms": ["linux/amd64"], "signing": { … } },
    { "id": "source", "edition": "source", "format": "tar.gz", "file": "loge-0.2.2-source.tar.gz", "url": "…", "size": 0, "sha256": "…" }
  ],
  "unavailable": [ { "id": "desktop-macos-arm64", "label": "macOS (Apple Silicon), .dmg", "reason": "…" } ],
  "blockers": [ "…" ]
}
```

What the website does with it:

- Shows a download only for an entry of `packages`; `url` does not change once published (the tag's own path). Never
  builds a link itself from a version.
- Ignores a manifest with `"dryRun": true`: its links do not exist.
- Shows the `sha256` next to the button and `signing.status` with the platform's warning when it is not `signed`.
- Names `unavailable` with its `label` and `reason` instead of a button ("not available for Intel Macs yet").
- Reads the manifest when it is built (GitHub's download links do not answer a browser's cross-origin request).

## A dry run on this computer

```sh
pnpm release:dry                                   # source, manifest, checksums, notes; everything else listed as missing
pnpm release:dry --build-linux --smoke --docker    # also: the .deb (without Gelato), its smoke test, the image (not pushed)
pnpm release:dry --deb FILE --dmg FILE --setup FILE  # packages built elsewhere, smoke "not run"
pnpm release:verify dist/release-dry/v<v>          # check a release folder again
```

The result is `dist/release-dry/v<v>/`, with `"dryRun": true` and the GitHub links it would have. For packages built
elsewhere two things are stated, not read: the `.dmg`'s signature (ad hoc, as `build.ts` makes it; this computer
cannot look inside a disk image) and, for the `.dmg` and the installer, whether Gelato is in it (`--prebuilt-gelato
bundled|left-out`, default `bundled` as `build.ts` builds). The `.deb` is looked into. `--out` and `assemble --out`
replace only a folder they made themselves. `--cache DIR` for
`desktop:build`; for a release, an empty one. `--build-linux` needs what `pnpm desktop:build` needs (docs/desktop.md).
macOS and Windows cannot be built here without a Mac and a Windows: `desktop:build --mac`/`--windows` makes them, and
`--dmg`/`--setup` takes them in.

The workflows themselves: [actionlint](https://github.com/rhysd/actionlint) with shellcheck on the PATH,
`actionlint .github/workflows/*.yml`. `test/release.test.ts` checks that every desktop target is built, smoke-tested,
described and handed to `assemble`, that only the draft job releases, and that `ci.yml` pushes a tag's image only when
called with `publish`.

## Desktop changes before they are integrated

Loge Desktop is developed on its own branch (`desktop-prototype`), often with uncommitted work. The release depends on
it at a few points; check them when the branches meet, before a tag:

1. **Commit first.** Uncommitted changes are not in a release: `git archive`, the builds and the checksums are of the
   commit. Merge or rebase the desktop branch with this one in a branch of its own, never in the other's worktree.
2. **Where both change the same files.** This side changed `scripts/desktop/build.ts` (package names through
   `scripts/desktop/names.ts`; `--windows-programs DIR`, which stages the window's files in
   `<out>/windows-programs.staged` and does not cache them; the csc commands moved to `scripts/desktop/files/windows/compile.ps1`)
   and `.github/workflows/ci.yml`. A desktop change to the compiler call goes into `compile.ps1` now, not into `build.ts`;
   one to a package's name into `names.ts`. A new file in `files/windows/` is compiled or copied as before.
3. **Names and versions.** `pnpm test` (`test/release.test.ts`, `test/desktop.test.ts`): `build.ts` has no name of its
   own, components equal `versions.json`. A new target needs an entry in `names.ts`, `PLATFORMS` in `manifest.ts`, and a
   job in `release.yml`; the test fails until all three exist.
4. **What the platform jobs assume:** the `.deb` runs unpacked from `opt/loge-desktop`; the `.dmg` lies in
   `~/Library/Caches/loge-desktop-build` on the Mac that built it and holds `Loge.app`; the installer takes `/S` and
   installs to `%LOCALAPPDATA%\Programs\Loge`; `smoke.ts` takes the folder or app as its argument. A change to any of
   these (for example the installer stopping when a Loge still runs) is a change to `release.yml` too.
5. **Then, on the merged branch:** `pnpm typecheck && pnpm lint && pnpm test`, `pnpm desktop:build --no-package` and
   `pnpm desktop:smoke` (Linux), the same on a Mac or Windows when their files changed (AGENTS.md), `pnpm release:dry
   --build-linux --smoke`, `actionlint`, and a dry run of the workflow on GitHub (Run workflow on the branch) before the first tag.

## Open

- The Linux and Windows jobs have not run on GitHub. Most likely to need work: Windows' `Ctrl+Break` handling of the smoke
  test inside a runner's console, and the duration of the Windows installer (LZMA, some 9 minutes).
- A draft is made even when every desktop job failed, as long as the checks and the image passed: it then holds the
  source and names the image. Its notes say what is missing.
- The workflow signs with no certificate, see above. No apt repository.
- The server image is linux/amd64 only.
- `package.json`'s `version` (0.1.0) is not used; `versions.json` is the version.

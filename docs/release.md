# Releases

State: 2027-01-01. The first test version is 0.3.0-rc.1, a pre-release; there is no finished release yet. A release of Loge is the server image and Loge Desktop for Linux, macOS and Windows, built from one
commit by `.github/workflows/release.yml`. Every package in it was built in that run and passed its smoke test; what
is missing is named in the release with its reason. The workflow never publishes: for a tag it makes a **draft**,
and a person reads it, signs it for updates and presses "Publish".

**Run on GitHub so far: dry runs, from branches.** Those of 2026-12-24 (51686232809) and 2026-12-25 (51708199527) built the packages for
Linux, macOS and Windows and passed `desktop:smoke` with each; the later one also collected the source archives. Never
run: a dry run of all three on `master`, a tag, `macos-sign` (it signs the Mac app), `draft`, and `publish.yml`.

[First release](#first-release) is the checklist: what is set up once, what the workflow does, what a person does
before "Publish", and what to do when something fails.

## What a release contains

| File | Made by | Tested by | Signature |
|---|---|---|---|
| `loge-desktop_<v>_linux-x64.deb` | `pnpm desktop:build` on ubuntu-24.04 | `desktop:smoke` against the unpacked `.deb` | none (no repository) |
| `Loge-<v>-macos-arm64.dmg` | `pnpm desktop:build --target macos-arm64` on macos-15 (Apple Silicon), then signed and notarised in `macos-sign` | `desktop:smoke` against the app copied out of the finished image | Developer ID and notarised, or ad hoc when there are no credentials |
| `Loge-Setup-<v>-windows-x64.exe` | `Loge.exe` and `loge-helper.exe` compiled on windows-2022, the rest on ubuntu-24.04 | installed silently on windows-2022, `desktop:smoke` against the installed folder | none |
| `loge-<v>-source.tar.gz` | `git archive` of the tagged commit | | |
| `ghcr.io/loge-media/loge-server:<v>` (not a file) | `ci.yml`, called by the release | `scripts/smoke.sh`, `scripts/smoke-nas.sh` | none (BuildKit provenance attached) |
| `SHA256SUMS` | `release.ts assemble` | every file above and the two below | |
| `loge-release.json` | `release.ts assemble` | `release.ts verify` | |
| `loge-release.json.minisig` | a person, before publishing, with `pnpm release:sign-draft` | `release.ts signature` | Loge's update key |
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
version ─┬─ ci (check → smoke → image; pushes :<sha> only for a tag, built without caches)
         ├─ linux-x64 (build → smoke → describe)
         ├─ macos-arm64 (build → smoke, ad hoc) ──→ macos-sign (environment "release": sign → notarise → staple
         │                                                        → smoke of the finished image → describe)
         └─ windows-programs (csc on Windows) → windows-x64 (build on Linux) → windows-smoke (install → smoke → describe)
                                  ↓ all of them, whatever their result
                               assemble (only what arrived; SHA256SUMS, manifest, notes; verify)
                                  ↓ tag, ci passed, assemble passed
                               draft (attestations, gh release create --draft)
                                  ↓ always
                               cleanup (deletes every artifact that holds a program)
```

- **Tag `vX.Y.Z`** (`versions.json` must say `X.Y.Z`, `version` fails otherwise): everything, image pushed under its
  commit, Mac app signed, draft made. A version with a suffix (`1.0.0-beta.1`) is a pre-release: the draft is marked so, and Loge's own
  update check, which takes `X.Y.Z` tags only, does not offer it; Loge Desktop does where beta versions were chosen.
  Running the workflow again for the same tag updates the draft, and refuses once the release is published.
- **By hand** (Actions → release → Run workflow): a dry run, on whatever branch or tag is chosen. Only a pushed tag
  publishes (`version` and the draft job both check the event). Nothing is pushed or released; the run keeps the
  artifact `described-<v>` (manifest, checksums, notes, seven days), its notes are in the run's summary. Inputs: which
  desktop packages (an unknown name fails), Gelato in or out, `require-signed`, and `sign-macos`
  ([Trying the signature](#trying-the-signature)).
- `describe` puts each package under its release name and writes `meta.json`: checksum, signature, whether the smoke
  test ran, where it was built. `assemble` hashes everything again and refuses a package whose checksum changed since,
  whose signature is not what its job said, that is of another version or name, or whose job succeeded without it.
- **A tag needs every desktop package.** A platform whose job failed stops the release in `assemble` (`--require-all`),
  with the reason. To release without one on purpose, set the repository variable `LOGE_RELEASE_ALLOW_PARTIAL` to
  `true` for that run, and delete it afterwards: the platform is then left out and named in "Not in this release". A
  dry run always goes on without it. The core (`ci`) must pass for a draft.
- **Checksums come last.** The Mac's notarisation ticket is stapled to the disk image, which changes its bytes. So
  `macos-sign` comes before `assemble`, and the checksums, the manifest and the attestations are of the stapled image:
  nothing changes a file after it is hashed.

`ci.yml` no longer runs for tags itself: the release calls it (`workflow_call`, input `publish`), so that the image of a
tag is pushed only by the run that also builds the desktop packages. Master and pull requests are as before.

## Signatures and what is missing

The pipeline says what is signed instead of failing: `signing.status` in the manifest (`signed`, `ad-hoc`,
`unsigned`, read from the file where this is possible: Authenticode on Windows, dpkg-sig on the `.deb`, `codesign -dvv`
on the Mac), and a section "Signatures" in the notes with what a user will see.

| Platform | Today | What a user sees | What signing needs |
|---|---|---|---|
| Windows | unsigned | SmartScreen: "Windows protected your PC" → "More info → Run anyway" | a code signing identity (Azure Trusted Signing or an EV certificate); `signtool` or `osslsigncode` on the installer and `Loge.exe`, before `describe` |
| macOS | Developer ID and notarised once the [credentials](#credentials-for-the-mac) are in the environment "release"; ad hoc until then | signed: nothing; ad hoc: Gatekeeper blocks it, System Settings → Privacy & Security → "Open Anyway" | done in `macos-sign` |
| Linux | unsigned | nothing; the package belongs to no repository | an apt repository with a signed `Release` file |
| Docker | unsigned | nothing | cosign (keyless with GitHub's OIDC) |

Run with `require-signed` to make a release fail while a desktop package is not signed with a certificate (ad hoc does
not count). Until Windows is signed that always fails. The image is not part of the check: it is pulled by digest.

The manifest names a Mac signature by its team only: `Developer ID Application (TEAMID), notarised (ticket stapled)`.
The certificate of an individual Apple account carries its holder's name. That name is still in every signed program,
where `codesign -dv` shows it to anyone who downloads the app; only an organisation's account avoids it.

### Signing the Mac app on GitHub

`macos-arm64` builds and tests the app ad hoc, with no credentials. When the run is to be signed (a tag, or
`sign-macos` by hand) it hands the disk image to `macos-sign`, the only job that sees a secret:

- It runs in the environment **"release"**: GitHub waits until a required reviewer approves the job, and gives its
  secrets only to runs of a ref the environment allows (tags `v*`). Its rights are `contents: read`, nothing else.
- The certificate goes into a keychain of the job's own, with a random password. The `.p8` key of the notary service
  is written in the step that notarises and deleted at its end. Right after that a step that runs whatever happened
  before it deletes the keychain, and fails if a Developer ID is still there. Only then the smoke test runs.
- Nothing of the certificate reaches the log: `security import` is silent, and the certificate's name is masked
  (`::add-mask::`) before `codesign`, `spctl` or `notarytool` can print it. Apple's notary log (`.notary.json`), which
  names it as well, is deleted and never uploaded. Only the team ID is printed.
- `scripts/desktop/sign-macos.sh --keychain` signs the app's 30 programs and the disk image;
  `scripts/desktop/notarize-macos.sh --yes --key … --key-id … --issuer …` uploads it to Apple, waits (an hour at
  most), staples the ticket and asks Gatekeeper.
- Then the finished image as a user gets it: marked as downloaded (quarantine), Gatekeeper's verdict on the image and
  the app copied out of it, `stapler validate`, `codesign --verify --deep --strict`, and `desktop:smoke`. `describe`
  reads the signature from that app and the ticket from the image.
- **Without credentials** the app stays ad hoc, is named so in the manifest and the notes, and the run shows a warning
  "macOS app not signed" in its annotations and summary. The release does not stop for it; `require-signed` makes it.

### Credentials for the Mac

Set up once, by the holder of the Apple Developer account, on their Mac. Every value goes straight from the Mac into
GitHub's form; none of it belongs in a chat, a ticket, a file in the repository or a shell history.

1. **The certificate.** Keychain Access → login → My Certificates → "Developer ID Application: …" (with its key below
   it) → right-click → Export → format "Personal Information Exchange (.p12)", into a new folder, say
   `~/Desktop/loge-ci`. Give it a new, long password; a password manager makes and keeps it.
2. **The notary key** (instead of an app-specific password: it can be revoked alone and needs no Apple ID).
   [App Store Connect](https://appstoreconnect.apple.com/access/integrations/api) → Users and Access → Integrations →
   App Store Connect API → Team Keys. The first time, the account holder requests access there. Then "+", name
   "Loge notary (GitHub)", access **Developer**, Generate. Download the `AuthKey_<KEY ID>.p8` into the same folder: it
   can be downloaded once only. Note the **Key ID** of the row and the **Issuer ID** above the table.
3. **The environment.** github.com/loge-media/loge → Settings → Environments → **release** (it exists already: the
   maintainer approves, tags `v*` only). Under "Environment secrets", "Add environment secret" for each:

   | Name | Value | On the Mac |
   |---|---|---|
   | `MACOS_CERTIFICATE_P12` | the `.p12`, as base64 | `base64 -i ~/Desktop/loge-ci/*.p12 \| pbcopy`, then paste |
   | `MACOS_CERTIFICATE_PASSWORD` | the password from step 1 | from the password manager |
   | `APPLE_API_KEY_P8` | the whole `.p8` file, its text | `pbcopy < ~/Desktop/loge-ci/AuthKey_*.p8`, then paste |
   | `APPLE_API_KEY_ID` | the Key ID | |
   | `APPLE_API_ISSUER_ID` | the Issuer ID | |

   And under "Environment variables": `APPLE_TEAM_ID`, the ten characters of the team (Membership details at
   developer.apple.com). Not a secret; `macos-sign` refuses a certificate of another team.
4. **Clean up.** `pbcopy < /dev/null` (empties the clipboard), then drag `~/Desktop/loge-ci` into the Trash and empty it.
   The `.p12` password stays in the password manager; the `.p8` exists only in GitHub from now on (a lost one is
   revoked in App Store Connect and made anew).
5. **Check** in Settings → Environments → release: five secrets and one variable, "Required reviewers" with one name,
   "Deployment branches and tags: Selected", the rule `v*` (tag). The values cannot be shown again, only replaced.

The `notarytool` profile with an app-specific password (`xcrun notarytool store-credentials`) is for signing by hand
only (below), and stays in that Mac's keychain.

### Trying the signature

The environment gives its secrets to tags `v*` only, so a dry run from a branch with `sign-macos` stops at
`macos-sign`. To try it before the first release, without a tag:

1. Settings → Environments → release → Deployment branches and tags → "Add deployment branch or tag rule", type
   **branch**, the name of the branch to try (for example `release-pipeline`). The required reviewer stays.
2. Actions → release → Run workflow, that branch, `sign-macos` ticked (the other inputs as they are). Approve
   `macos-sign` when GitHub asks. The run is a dry run: nothing is pushed, released or published.
3. Read the run: the summary's "Signatures" says `Developer ID Application (TEAMID), notarised (ticket stapled)`, the
   log of `macos-sign` shows the team and no name. `cleanup` deletes the signed image at the end; `described-<v>` is
   left, and can be deleted by hand (below).
4. Delete the branch rule from step 1 again, the same day.

The same works on a tag that exists already (Run workflow on the tag is a dry run, too), once there is one.

### Signing by hand

On a Mac whose login keychain has the "Developer ID Application" certificate with its key, in its own Terminal (over
ssh the keychain is locked); for a try of a build outside a release:

```sh
security find-identity -v -p codesigning                               # the 40 digits in front of the name
scripts/desktop/sign-macos.sh --app Loge.app --out signed --identity 40DIGITS
xcrun notarytool store-credentials loge-notary                         # once: Apple ID, team, an app-specific password
scripts/desktop/notarize-macos.sh signed/Loge_X.Y.Z+desktop1_arm64.dmg loge-notary
```

`sign-macos.sh` works on a copy, and signs every program in it, the inner ones first, each with the hardened runtime
and Apple's time stamp. Only Node and Jellyfin get a right, `allow-jit`: they make machine code while they run. Rights
that the makers had put on (Node's `get-task-allow`, for one, which Apple refuses) go. Then it checks each signature,
team and right at the program's place in the app, starts each program, packs and signs the image, and checks again
what is in it. Alone in another folder a program can pass and still be refused by Apple: a folder named like the
program in it counts as a bundle. `--test` in place of `--identity` does the same without a certificate. macOS asks
whether `codesign` may use the key: "Always Allow", or it asks for each of the 30 programs.

`notarize-macos.sh` asks before it uploads, names what Apple found, staples the ticket and shows Gatekeeper's verdict
(with the team, not the holder's name). A release is not made this way any more: the workflow signs before it hashes.

Good to know:

- The same fingerprint listed twice is one certificate that is there twice. The digits name it; if `codesign` calls it "ambiguous" all
  the same, nothing was signed. Do not delete one before it is clear which has the key.
- From the first version with a Developer ID on, an installed Loge takes only updates signed by the same team.
- Tried on one Mac with `--test`: `desktop:smoke`, an update from an ad hoc Loge to this one, and the way back.
- Tried with a real certificate (2026-12-24): signing and starting every program, also under the rule that a program loads only
  libraries of its own team, which `--test` has to switch off. Apple refused that first image for one program,
  `jellyfin/jellyfin`; since then the folder is `runtime/jellyfin-server` and the programs are checked at their places.
  Apple then notarised version 0.2.2 (by hand, with a profile).
- Tried with the image Apple accepted (2026-12-24): Gatekeeper with the quarantine of a download, an update from an ad hoc Loge to it
  and back by hand, and one to a signed version that does not work, with the way back by itself. macOS allowed each swap without asking.
- The ticket is on the image, not on the app in it. An update needs none, for what Loge downloads has no quarantine.
- Tried on GitHub (2026-12-31, a dry run from a branch): `macos-sign` with the API key. Signed, notarised by Apple,
  ticket stapled, the smoke test of the finished image passed, and no name in the log.

### The updates' signature

Loge Desktop installs only what this signature covers ([desktop.md](desktop.md#updates)). It is separate from the
certificates above: it tells Loge that a release is Loge's, not Windows or macOS.

Loge knows the public keys in `keys` of `scripts/desktop/update.json`; a build takes them along. It checks Ed25519
signatures only. The person who releases keeps the secret key, `loge-ed25519.key`, and its password on a computer of their
own. Both go nowhere near the repository or GitHub, and are kept twice. When they are lost, only the
[reserve key](#the-reserve-key) can still sign updates; without either, no installed Loge can be updated any more. Only
versions built with the key update themselves; older ones need one installation by hand.

A key pair is made once, with minisign 2 and a password, in a folder without older keys:

```sh
minisign -G -E -p loge-ed25519.pub -s loge-ed25519.key
```

- `-E` is needed: since minisign 2, `-G` alone makes an SLH-DSA key, which Loge refuses.
- When one of the two files exists, minisign stops. Never add `-f`: it would replace that key for good.
- The second line of `loge-ed25519.pub` belongs in `keys`. It starts with `RW`; `U0` would be an SLH-DSA key.
- For a change to a new key, ship a release with both in `keys` first, signed with a key that installs already know,
  and sign with the new key only after a long while. An installed Loge looks at the newest release only: when that is
  signed with a key it does not know, it offers no older one. So an install that skipped the release with both keys
  stays where it is once it sees only releases signed with the new key.

For each release, on the draft, before "Publish", in a checkout of the repository (`gh` signed in, `minisign` installed):

```sh
pnpm release:sign-draft vX.Y.Z --key /path/outside/the/checkout/loge-ed25519.key
```

`scripts/release/sign-draft.ts` does what was five commands:

1. Refuses in CI, a key inside the checkout, and a release that is not a draft.
2. Downloads the draft into a new temporary folder and checks it as `release:verify` does (every file against
   `SHA256SUMS` and the manifest), that it is no dry run, is of this tag, and was built from the tag's commit.
3. Shows the packages with their signatures and smoke tests, what is missing and what is open, and asks `yes`.
4. `minisign -S` signs `loge-release.json` (minisign asks for the key's password), and the signature is checked against
   the keys in `update.json`, as an installed Loge would.
5. Asks `yes` again, checks that the release is still a draft and its files have not changed meanwhile, and uploads
   `loge-release.json.minisig` (replacing an older one). The temporary folder is deleted.

It never publishes. Until it has uploaded the signature, the draft's title says "(not signed for updates: do not
publish yet)"; after that, sign-draft gives it its own name, `Loge X.Y.Z`. GitHub has no check before "Publish", so
`publish.yml` makes the check right after it: a published release without a valid `.minisig` for its own tag is
turned back into a draft at once (job `signed`, with an error in its summary), and no image tag moves. When GitHub does
not answer that job, it fails without changing the release, and `image` does not run: run `publish.yml` by hand then. Installed Loge Desktops never take
such a release: they keep offering the newest signed one, or stay where they are and say why (see
[docs/desktop.md](desktop.md#what-is-trusted)).

By hand it is `gh release download`, `pnpm release:verify`, `minisign -S -s loge-ed25519.key -m
loge-release.json -t "loge X.Y.Z"`, `node scripts/release/release.ts signature DIR`, `gh release upload`. `-s` names
the key and with it the kind of signature; minisign does not take `-E` as well. An Ed25519 key writes
`loge-release.json.minisig`. A `.minisig2` file comes from an SLH-DSA key: delete it and sign with the right key.

The signature comes from a person and not from the workflow, so that access to the repository is not enough to reach
installed computers. A run again for the same tag makes a new manifest and removes the old signature: sign it again. A
published release without a signature is not offered. The notes a user reads in Loge are `changes` in the manifest, signed with it.

Platform limits stand in the manifest per package (`requires`) and as `unavailable` entries: Linux ARM64, Intel Macs,
Windows on ARM and an ARM64 server image do not exist yet (`scripts/release/manifest.ts`, `NOT_BUILT`). Further limits
of each platform: [docs/desktop.md](desktop.md#open).

#### The reserve key

Since 2026-12-31 `keys` holds two keys: the one releases are signed with, and a reserve. The reserve is made the same
way, with its own password, and kept apart from the first: not on the same computer and not in the same backup, so
that one mishap cannot take both. As long as the first key is there, the reserve signs nothing. Every Loge Desktop
built with both keys takes a release signed with either. Builds from before know the first key only; none of them
was published, so that concerns test builds.

- **The first key is lost** (both copies, or its password): sign the next release with the reserve
  (`--key` names it; `sign-draft` checks the signature against every key in `update.json`). Installs that know the
  reserve update as before, also one that was offline for a while. In that release, replace the lost key in `keys`
  with a new reserve. Only an install that does not know the reserve needs one installation by hand.
- **The first key is, or may be, in someone else's hands**: the reserve does not undo that. Every installed Loge
  Desktop goes on taking what the stolen key signs until it has installed a version that no longer lists it. (A
  stolen key alone does not reach them: it also takes a release published on this repository's release page.) What
  the reserve allows is to ship that version: remove the stolen key from `keys`, add a new reserve, sign the release
  with the old reserve, and publish it at once, saying why in its notes. An install that takes it trusts the stolen
  key no more, but only while that version stays installed: the way back after a failed update, and the way back by
  hand within seven days, bring back the old program with its old `keys`, and with them the stolen key. On a computer
  where an update signed with the stolen key has run, an installation by hand only gives Loge its trust back; the
  computer itself counts as compromised.
- In both cases the reserve is the release key from then on, and the new reserve is again kept apart from it. As for
  any change of key (above): the release that brings a new key is signed with one that installs already know.

### Before a release is published

The draft lists what is still open under "Open before this is published" (`BLOCKERS` in
`scripts/release/manifest.ts`). Since 2026-12-25 that is empty for a release run: the two licence points of
[docs/desktop.md](desktop.md#licences) are done as below. A dry run on this computer (`pnpm release:dry`) fetches no
sources and says so there.

### The link to the running version's source

AGPL-3.0 §13: whoever uses Loge over a network can get the source of the version that runs. The panel links to it at the foot of
every page, the player under "About Loge". The address is `github.com/<repository>/tree/<commit>` of the repository that builds, so a
fork's CI names the fork: `ci.yml` passes it to the image build (`LOGE_SOURCE`), `scripts/desktop/build.ts` finds it out. A build
from files that are in no published commit links to Loge's repository. Whoever builds a changed Loge by hand says where its
source is: `docker build --build-arg LOGE_SOURCE=https://…`, and `VITE_LOGE_SOURCE=https://…` for `desktop:build`, the
web builds and an app around the player (`player/src/lib/source.ts`).

### Sources

GPL-2.0 §3, GPL-3.0 §6 and AGPL-3.0 §6 let a program be passed on in executable form only with its complete
corresponding source, or with access to copy it "from the same place"; GPL-3.0 §1 counts the libraries a build links
in as part of that source. LGPL-2.1 §6, LGPL-3.0 §4 and MPL-1.1 §3.2 / MPL-2.0 §3.2 ask the same for the library
itself. A link to an upstream repository, which may move or vanish, is not the same. So every release attaches, next to
the packages, one archive per copyleft component of the desktop packages:

| Archive | What is in it |
|---|---|
| `source-jellyfin-<v>.tar` | Jellyfin and jellyfin-web at their tag, jellyfin-packaging at the tag that built the archives, the five NuGet packages inside Jellyfin under the LGPL or MPL (BDInfo, TagLibSharp, libse, Ude.NetStandard, UTF.Unknown), each at the commit its nuspec names, and jellyfin-web's subtitle renderer (npm `@jellyfin/libass-wasm`, LGPL-2.1-or-later for fribidi) with the libraries compiled into it |
| `source-ffmpeg-<v>.tar` | jellyfin-ffmpeg at its tag (with its build recipes), and every library its portable build links in, per platform: 64 for Linux, 37 for the Mac, 43 for Windows |
| `source-aiostreams-<v>.tar` | the tag's tarball Loge builds AIOStreams from |
| `source-gelato-<v>.tar` | only when Gelato is bundled |
| `source-lightningcss-<v>.tar` | the MPL-2.0 npm package in Loge's own `node_modules` (and its native builds) |

Each archive has a `SOURCES.md`: every file, where it came from, its pin, and which platform's build used it. Each
package's `licenses/README.md` names the archives and the release they are attached to. The manifest lists them under
`sources`, `SHA256SUMS` has them.

Size, measured 2026-12-25 for all three platforms: about 500 MB together (ffmpeg 373 MB, Jellyfin 83 MB of which 74 MB
is the subtitle renderer with its libraries' test data, AIOStreams 38 MB, lightningcss 8 MB, Gelato 2 MB), on GitHub's
release storage, not in the packages. The `sources` job takes
about ten minutes; it runs alongside the builds.

How it is made:

- `scripts/desktop/components.json` pins, per target and component, `sources`: a tarball by SHA-256, a git checkout by
  its commit (a tag is resolved once, it could move), Subversion by revision. `scripts/desktop/npm-sources.json` does
  the same for npm packages.
- ffmpeg's list is written by `node scripts/desktop/ffmpeg-sources.ts` from the pinned jellyfin-ffmpeg tag: what its
  `builder/` (Linux, in a container), `builder/buildmac.sh` (Mac) and `msys2/PKGBUILD` (Windows) fetch, for the
  target, as those scripts decide. Run it after a new ffmpeg version and read the diff. What it cannot read it refuses.
- The release's `sources` job (`node scripts/release/sources.ts fetch`) fetches everything, checks every pin, and packs
  the archives; `assemble` attaches them and refuses a release whose packages carry a copyleft component without its
  archive, an archive that changed since, or one fetched for fewer platforms. A tag without them is not drafted.
- `test/desktop-sources.test.ts` goes red for a copyleft component without sources, a component or a package inside
  Jellyfin under a licence that nobody read (a licence is copyleft, known to be permissive, or unknown, and unknown is
  red), or a pin that is not one. Two targets that pin the same commit share one archive with all that either fetches
  of it.

Exactness, as far as it can be checked:

- Jellyfin, jellyfin-web, AIOStreams, Gelato, lightningcss and jellyfin-ffmpeg: the tag of the version shipped.
  AIOStreams is built by Loge from that very tarball.
- ffmpeg's libraries: the commits and tarballs its recipe at that tag names. The binary confirms some of them by
  itself (`ffmpeg -version` says `8.1.3-Jellyfin` and lists the configure flags of the recipe; the Linux binary
  carries libass' commit `4a05d812…`, dav1d's `54706fc`, `OpenSSL 3.6.3`, `fftw-3.3.11`); the others are taken from
  the recipe, which is what built them.
- One gap upstream: Linux's `25-fftw3f.sh` fetches a commit variable that is never set, so the build took fftw3's
  default branch as it was then. The list pins the head of that branch on the build day (2026-11-03), with a note.
- jellyfin-web ships as a webpack bundle; its npm dependencies are not in a `node_modules`, so no build check sees
  them. Read by hand for 12.2 (its `package.json` and the bundle's `*.LICENSE.txt`): `@jellyfin/libass-wasm` 4.2.4 is
  LGPL-2.1-or-later and is in the archive at the commit npm names for that version (`gitHead`); jszip (MIT or GPL-3.0)
  and DOMPurify (Apache-2.0 or MPL-2.0) are taken under MIT and Apache-2.0; `libarchive.js` is MIT and builds
  libarchive, zlib, xz, bzip2 and OpenSSL 1.0.2, all permissive. Read them again for a new Jellyfin version.
- AIOStreams on Windows: pnpm's hoisted install (no links in an installer) took every project of AIOStreams' lockfile,
  its docs site too, and so Next.js and sharp with libvips (LGPL-3.0) in its Windows build, which the server never
  loads. Since 2026-12-25 the build leaves the projects that are not in the runtime out of the lockfile first
  (`scripts/desktop/lockfile.ts`); Windows then has what Linux has.
- Left out on purpose, each with its reason in the list: openssl's submodules (test suites and helpers; it is built
  with `no-tests`), all of AMF but its headers (the only part the build copies), taglib-sharp's test media, and of
  Subtitle Edit's repository all but `src/libse` (the library the package is).
- Not in the archives: the compilers and the system libraries of the build machines (GCC's runtime, LLVM's libc++,
  MinGW's runtime, macOS's SDK): GPL-3.0 §1 leaves out System Libraries, and those are under licences with a runtime
  exception or permissive ones.

### Notices

Sources are for the copyleft parts; the licence and copyright texts belong with everything that is passed on. The builds
write them from what is really inside, and stop when a part has no text or a licence nobody read. "Known" is one list for
all of it: `COPYLEFT` and `PERMISSIVE` in `scripts/release/sources.ts`.

| Where | What | Written by |
|---|---|---|
| `web/dist/licenses.txt`, `player/dist/licenses.txt`, also at `/licenses.txt` of the panel and the player | the libraries, style sheets and fonts in each web app | `scripts/licences/vite.ts`, a plugin of both web builds |
| image: `/app/LICENSE`, `/app/licenses/` | Loge's licence; every npm package with its text; every Debian package with its version and the address of exactly that source at snapshot.debian.org; where the licences of Node are | `scripts/licences/image.ts`, the last step of the `Dockerfile` |
| desktop packages: `licenses/` | the same for the web apps and npm packages, one text per component, `jellyfin-nuget.md`, `ffmpeg-libraries.md` | `scripts/desktop/build.ts` |

- An npm package without a licence file gets its repository's text from `scripts/licences/texts` (`TEXT_BY_HAND` in
  `scripts/licences/notices.ts`). What a package has compiled into its published file is listed there too (`INSIDE`: hls.js
  contains eventemitter3 and url-toolkit). Read that list again for a new hls.js.
- `test/licences.test.ts` removes each file in turn and expects the check to fail. `scripts/smoke.sh` runs the check of
  the image again on the finished image, `desktop:smoke` that of the desktop package on the installed one.
- Not covered: AIOStreams' own web pages. Loge builds them from its source; the licence comments its bundler keeps are in
  the `*.LICENSE.txt` files next to them, its complete source is in the release, but there is no list of the libraries in them.

### Notices of the libraries inside ffmpeg

`licenses/ffmpeg.txt` is the GPL-3.0, the licence of the whole program. The libraries linked into it ask for their own
notices as well. `node scripts/desktop/ffmpeg-notices.ts` fetches every source that `components.json` pins for ffmpeg, takes
the licence files out of it and writes `scripts/desktop/notices/ffmpeg-<v>.json`: per library its licence, the texts'
SHA-256 and where each can be had. Run it after `ffmpeg-sources.ts`; a library it does not know stops it. The build fetches
the texts, checks them and writes `licenses/ffmpeg-libraries.md`. `test/licences.test.ts` goes red when the pinned sources and the notices differ.

The runtime libraries of the compilers are not in that list, for the reason given under "Exactness" above.

### Notices of Jellyfin's NuGet packages

`node scripts/desktop/nuget-notices.ts` reads `jellyfin.deps.json` of each target's pinned Jellyfin archive (95
packages and runtime packs), and for each its nuspec and the licence and notice files inside the package on nuget.org,
and writes `scripts/desktop/notices/jellyfin-<v>.json`, checked in. Seven packages name their licence in a way the
script does not read (a licence URL, a file it does not recognise): `LICENSE_BY_HAND` in the script gives theirs, with
where it was read. A licence it cannot name stops it. The build writes `licenses/jellyfin-nuget.md` of the package's
target from it, and stops when the Jellyfin it unpacks has other packages than the notice (a new Jellyfin version:
run the script again). It also stops for an npm package under a copyleft licence in the app, or in AIOStreams, that has
no source in `npm-sources.json`; it reads pnpm's store and the flat tree Windows installs alike.

Gelato inside Jellyfin is no longer on the list: it may ship under GPL-3.0 with its source, see
[docs/desktop.md](desktop.md#licences). Release builds still leave it out unless the workflow is run with
`gelato: bundled`; setup then installs it from its own repository. `gelato` in each package's entry says which.

## Hardening

- **Rights.** Both workflows start with `permissions: {}`; every job names what it needs. Writing at all: the image job
  (`packages`, only to push), `draft` (`contents`, `id-token`, `attestations`), `cleanup` (`actions`, to delete
  artifacts). The others read.
- **Third-party code** is pinned to commit SHAs, with the version as a comment. Checkouts keep no token
  (`persist-credentials: false`). [zizmor](https://docs.zizmor.sh) has no finding above "low" (`zizmor .github/workflows`).
- **Secrets** are used by `macos-sign` alone, from the environment "release". Pull requests never get them: neither
  workflow runs on `pull_request_target`, `release.yml` runs on tags and by hand only, and `ci.yml`'s pull-request runs,
  from forks too, see no secret but their read-only token. A fork cannot run `release.yml` here.
- **Caches.** GitHub keeps a cache in the scope of the ref that made it; a pull request's cache can be restored by that
  pull request only, never by a tag or by master. Master's cache can be restored by everything after it, so a release
  must not trust it either: `release.yml` restores no cache at all (no `cache:` in `setup-node`, `desktop:build` with an
  empty `--cache`), and `ci.yml` builds the image of a release with `no-cache` and neither reads nor writes the Docker
  layer cache. `ci.yml`'s check job keeps the pnpm cache: it ships nothing.
- **Artifacts** of a public repository can be downloaded by anyone signed in to GitHub while they exist. So
  `cleanup` deletes every package artifact at the end of every run, failed or cancelled too, and fails itself if one
  is still there. A dry run keeps `described-<v>` (manifest, checksums, notes; no program). Their retention, seven days,
  only counts for a run that ends without `cleanup`; it is that long because `macos-sign` waits for its approval with
  the other packages already uploaded.
- **The approval approves code.** The environment checks the ref (a tag `v*`), not what the workflow at that tag does:
  whoever can push a tag can push a `release.yml` that prints the secrets, and the approval is what stops it. Today only
  the maintainer can write to the repository. Before anyone else gets write access, approve only runs whose commit is
  on master (the run's page names it), or add a ruleset that lets only administrators create `v*` tags.
- **Credentials live for two steps.** The keychain exists from before `sign` to right after `notarise`, the notary key
  only inside that step; the smoke test and `describe`, which run the app and `node_modules`, come after both are gone.

## Image tags

Since 2026-12-25 an installed Loge server can see a version only after "Publish": it offers every `X.Y.Z` tag of its
image that is newer than its own (`src/releases.ts`), so that tag must not exist while the release is a draft.
`scripts/release/image-tags.ts` decides the tags, with tests in `test/release.test.ts`.

| What happens | Tags pushed | By |
|---|---|---|
| A commit on master | `:<sha>`, `:edge`; and `:latest` **until the first release has its image** | `ci.yml` (`image`, `latest`) |
| A tag's release run | `:<sha>` only (the version must match `versions.json`) | `ci.yml` via `release.yml` |
| "Publish" on the draft | `:X.Y.Z`, and `:latest` if it is the newest stable release | `publish.yml` |
| A pull request, a dry run | nothing | |

`publish.yml` runs on `release: published` (and by hand for a published tag, to repeat a failed run). Its first job,
`signed`, makes a release that was published without its update signature a draft again and stops there; by hand it
is skipped, because the job `image` checks the signature as well. It builds
nothing: it takes the image's digest from the release's `loge-release.json`, refuses a manifest without a valid update
signature (`.minisig`, keys in `scripts/desktop/update.json` of the tag's commit), one that lacks a platform, a dry
run's manifest, one that still lists [blockers](#before-a-release-is-published) or has Loge Desktop packages
without their [source archives](#sources), or an `:X.Y.Z` that already points to another image (a registry error counts as a refusal, only "not
found" as absent), and then adds the tags to that digest (`docker buildx imagetools create`) and checks each one. A
pre-release (`1.0.0-beta.1`) gets its own tag, which no server offers, and never `:latest`; a fix of an older line
published after a newer release gets its own tag, and `:latest` stays on the newer one.

On master, `image` builds and pushes `:<sha>`; then the small job `latest` moves `:edge`, and `:latest` as long as it
is still master's. Both go to the newest commit on master that has an image, not to the run's own: after several merges
in a row an older run may end last, and would put its older image back. The job shares the concurrency group `ghcr-tags`
with the job `image` of `publish.yml`, so the two never move `:latest` at the same time. GitHub keeps one waiting job per
group: another master run may replace a waiting `latest` (harmless, whichever is left sets the newest image) or a
waiting `image` of "Publish" (then run `publish.yml` by hand for the tag; the checklist below has it). The job `signed`
is in no group: it always runs. A tag's release run never moves either.

The tag's run and master may both push `:<sha>` for the same commit; the second one wins that tag. "Publish" goes by
the digest in the manifest, which stays in the registry untagged if it loses it: GitHub does not delete untagged
versions by itself, so don't clean up untagged versions of the package while a draft waits.

On `release: published` GitHub runs `publish.yml` as it is in the tag's commit, so it applies to tags made after
2026-12-25.

**The switch.** `latest` decides in each master run: once GitHub's latest release (`releases/latest`, which skips
drafts and pre-releases) has its own `:X.Y.Z` in the registry, it leaves `:latest` alone. Until then `:latest` follows
master as before, so the installs and testers that use it keep getting master; and if "Publish" happened but
`publish.yml` failed, `:latest` keeps following master instead of standing still. From the first release's image on,
`:latest` is that release and `:edge` is master. Nothing is to change by hand in the workflows. An error of GitHub's API
or the registry fails the job rather than guessing (the image itself is pushed by then).

What changes for an install on `:latest` then: its next pull is the release. The panel's update check compares
versions, so the first release should raise `versions.json` above what master had; an install that ran
master at the same version is then offered it as an update, with the copy of `/data` and "Roll back". Testers who want
master afterwards switch to `:edge` (it exists from this change on).

To update with the first release (not before, because until then `:latest` is master and the text is right; a
[test version](#a-test-version) changes less):

- `README.md` and `docs/install.md`: the install command stays `:latest` and now means the newest release; one line more
  for `:edge` ("master, for testers, not a release"). "No release yet" goes from the README (the note at the top, "Where
  it stands", the editions), from `docs/command-line.md` and from `SECURITY.md`.
- `docs/updates.md`: in "Updating by hand" the first sentence goes, the section stays (the panel links to it); "CI" in "Files" says master pushes `:edge` and the commit, and `:X.Y.Z` and `:latest` come with
  "Publish".
- The website's server guide: the same as `docs/install.md`, and the version number of the release it describes.
- The panel: nothing is needed, the Updates tab shows the image and offers releases by their tags. An install that runs
  `:latest`, `:edge` or a pre-release is told what the check does not see, and how to update by hand.

## First release

### Once, before it

The maintainer, on GitHub and on the Mac with the Developer ID:

- [ ] [Credentials for the Mac](#credentials-for-the-mac): five secrets and `APPLE_TEAM_ID` in the environment "release".
- [ ] [Trying the signature](#trying-the-signature) once from the branch, then the branch rule removed again.
- [ ] A dry run of all three platforms on master (Actions → release → Run workflow), green. Its job `ci` says success:
      the window jobs of `ci.yml` run for pull requests and master only, and are skipped in a release run.
- [ ] The update key pair and its [reserve](#the-reserve-key) (`minisign -G -E`), each kept twice, offline, apart
      from each other; both public keys in `scripts/desktop/update.json` `keys`, merged. Without them no Loge Desktop
      of this release can update itself later.
- [ ] The [blockers](#before-a-release-is-published) settled, or accepted for this release in words; the draft's
      notes list the [source archives](#sources).
- [ ] `versions.json` raised above the version master had, so that installs on `:latest` are offered the release
      ([Image tags](#image-tags)). Decided whether a release may leave out a platform (default: it may not).

Already there (2026-12-24): the environment "release" (the maintainer reviews each use, tags `v*` only, administrators cannot
skip the review) and a ruleset "release tags" that keeps `v*` tags from being deleted or moved. A tag is for good: a
wrong one is followed by the next version, never replaced.

### What the workflow does

`versions.json` says `X.Y.Z`; a tag `vX.Y.Z` on that commit, pushed, starts it. Then, in order: checks, smoke tests and
the image pushed under its commit only (`:<sha>`, see [Image tags](#image-tags)); the three desktop packages built and
smoke-tested; GitHub asks the maintainer to approve `macos-sign`, which signs, notarises and staples the Mac app and tests the
finished image; `assemble` hashes everything, writes the manifest and the notes and checks them, and stops if a
platform is missing; `draft` attests every file and makes the draft release; `cleanup` deletes the run's artifacts.

### Before "Publish"

- [ ] The run green; its summary's notes read. "Signatures" says the Mac app is notarised; "Not in this release" names
      only what was never built (ARM, Intel Mac).
- [ ] `pnpm release:sign-draft vX.Y.Z --key …` on the computer with the key (it checks, signs, uploads the `.minisig`).
- [ ] The `.dmg` downloaded from the draft on a Mac: it opens without "Open Anyway". The installer on a Windows
      (SmartScreen is expected), the `.deb` on a Linux.
- [ ] The draft's title is `Loge X.Y.Z` now, without "(not signed for updates: do not publish yet)". If not, the
      signature is not there: sign first.
- [ ] Then "Publish" on the draft, by hand. The website reads the manifest from then on, and `publish.yml` gives the
      image `:X.Y.Z` and `:latest` (a test version: its own tag only): check that its run is green. Red in its job `signed` means the release is a draft
      again: sign it, then publish once more.

### A test version

A version with a suffix (`0.3.0-rc.1`) goes the same way, with these differences:

- `release.yml` makes the draft a **pre-release**. Check that the box "Set as a pre-release" is ticked and "Set as the
  latest release" is not.
- "Publish" gives the image `:0.3.0-rc.1` only. `:latest` stays the newest build of master, since GitHub's latest
  release skips pre-releases ([Image tags](#image-tags)).
- No server offers it: the release check looks for `X.Y.Z` tags only. A server on `:latest` runs master with the same
  number; a server on `:0.3.0-rc.1` is offered the finished 0.3.0 once it is out, never a newer test version.
- Loge Desktop offers it on the channel "beta" only, which a test version chooses for itself; a stable one does not see
  it. The website names the tag instead of GitHub's "latest".
- The texts: README, `SECURITY.md`, `docs/install.md`, `docs/updates.md`, `docs/command-line.md` and `docs/desktop.md`
  say that there is a test version and that `:latest` is still master. The list in [Image tags](#image-tags) waits
  for the finished release.

### When something fails

- **A job is red for a reason outside the code** (a runner, Apple's or GitHub's service): the run's page → "Re-run
  all jobs". Not "Re-run failed jobs": `cleanup` has deleted the packages of the jobs that passed, and `assemble` would
  miss them. The draft is replaced while it is a draft.
- **A job is red because of the code or the workflow:** a run builds the tag's commit with the tag's workflow, so a fix
  on master does not reach it. Fix on master, raise the version, tag that. Never move a tag (the ruleset refuses it);
  delete the old draft by hand.
- **`macos-sign` waits:** it needs the maintainer's approval. Approve within seven days: then the other packages'
  artifacts expire, and `assemble` misses them (run all jobs again). After 30 days GitHub gives up on the job.
- **`macos-sign` without credentials:** the app is ad hoc, the run warns, and the release goes on. Do not publish such
  a draft once a release with a Developer ID exists: an installed Loge with one takes updates of the same team only.
  Add the secrets and run all jobs again.
- **Apple says "Invalid":** the log of `macos-sign` lists Apple's reasons (with paths, not names). Fix, run again.
- **`assemble` says a platform is missing:** its job's log says why. Fix and run again; or, to release without it on
  purpose, `LOGE_RELEASE_ALLOW_PARTIAL=true` as a repository variable for that run, deleted afterwards.
- **`cleanup` is red:** an artifact is still there. Delete it in the run's page (Artifacts) or with
  `gh api -X DELETE repos/loge-media/loge/actions/artifacts/ID`.
- **The draft is wrong after signing:** run again; the new manifest removes the old signature, sign again.
- **After "Publish":** a published release is not changed by the workflow any more. A broken one is followed by the next
  version; the website and Loge Desktop then offer that.

## The download manifest (for the website)

`loge-release.json`, schema 1, in every release (the numbers below are an example, that release does not exist):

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
  "sources": [
    { "component": "ffmpeg", "version": "8.1.3-2", "license": "GPL-3.0-or-later", "targets": ["linux-x64", "…"],
      "file": "source-ffmpeg-8.1.3-2.tar", "url": "…", "size": 0, "sha256": "…" }
  ],
  "unavailable": [ { "id": "desktop-macos-arm64", "label": "macOS (Apple Silicon), .dmg", "reason": "…" } ],
  "blockers": []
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
`actionlint .github/workflows/*.yml`, and [zizmor](https://docs.zizmor.sh), `zizmor .github/workflows`.
`test/release.test.ts` checks that every desktop target is built, smoke-tested, described and handed to `assemble`,
that only the draft job releases, that `ci.yml` pushes a tag's image only when called with `publish`, and the
hardening: `permissions: {}` and each job's rights, actions pinned to commits, secrets in `macos-sign` only and
forgotten whatever happens, no cache on the release path, `cleanup` after every job that uploads.

## Desktop changes before they are integrated

Larger changes to Loge Desktop come from a branch of their own. The release depends on it at a few points; check them when the
branches meet, before a tag:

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

- All three platforms have run on GitHub from branches only, not yet on `master` as it is now. CI does not build Loge Desktop,
  so a mistake there shows in a release run at the earliest.
- `draft` and `publish.yml` have never run; the first tag tries them.
- Windows and Linux are not signed, see above. No apt repository.
- `macos-sign` has not run on GitHub yet; nor has `notarytool` with an API key.
- The smoke test and the pushed image of a tag are two builds of the same commit, both without caches, not one image.
- The server image is linux/amd64 only.
- `package.json`'s `version` (0.1.0) is not used; `versions.json` is the version.

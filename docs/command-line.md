# Command line

The panel writes `/data/loge.yaml`; secrets are in `/data/secrets/` (0600). Apply, the checks, the jobs and the
backup also run without it. Updates with a way back, PINs and signing in a TV need the panel.
`docs/example/loge.yaml` [shows the file](example/loge.yaml).

- [How to run a command](#how-to-run-a-command)
- [`apply`](#apply)
- [`compose`: what does Loge run?](#compose-what-does-loge-run)
- [Without a panel](#without-a-panel)
- [Exit codes](#exit-codes)

## How to run a command

Commands run in a short-lived container that takes the image and the folders of your Loge container (named `loge` here), running
or stopped:

```sh
docker run --rm --volumes-from loge "$(docker inspect -f '{{.Image}}' loge)" <command>
```

Do not use an image without a version in its place: it can be another release, and `apply` is not a way to update.

| Command | What it does |
|---|---|
| `apply` | brings the containers in line with `loge.yaml`, once |
| `apply --dry-run` | says what that would change, and changes nothing |
| `doctor` | [checks the installation](troubleshooting.md#check-the-installation) |
| `compose` | prints the containers Loge runs as a Compose file |
| `adopt` | lists containers [Loge could use](existing-services.md) |
| `export`, `import` | [backup and moving](backup.md) |
| `password` | [a new password for the panel](logins-and-ports.md#forgot-your-loge-password) |
| `job <id>` | runs one of the periodic jobs now |

`help` lists every command and option, `version` prints Loge's version:

```sh
docker run --rm ghcr.io/loge-media/loge-server --help
```

## `apply`

It reconciles `loge.yaml` once, prints a table and exits. Running it again is safe.

With `--config` it reads another file. The panel then says that its own settings are not applied, until the next Apply there.

With `--dry-run` it only says what it would do to each container (create, recreate and why, start, stop) and which images it would
pull. `--json` prints that as JSON.

It copies nothing first, so it stops without changing anything when the installed release is another one
([details](updates.md#loge-apply-and-the-installed-release)).

## `compose`: what does Loge run?

```sh
docker run --rm --volumes-from loge "$(docker inspect -f '{{.Image}}' loge)" compose > compose.loge.yaml
```

writes Loge's containers as a Compose file, to read, to compare after an update, or to go on without Loge: it uses the same
volumes. Secrets are left out; the file names each one and where its value is. To go on without Loge, read the top of the
file first: Sonarr, Radarr, Prowlarr and Bazarr need their ports moved, because Caddy asks Loge who is signed in before it
opens them. Loge itself does not use the file, and it must not run next to Loge.

## Without a panel

Name the release each time, from the first run on. Until the [first finished release](../README.md#where-it-stands) that is
the test version, `0.3.0-rc.1`:

```sh
docker run --rm -v /var/run/docker.sock:/var/run/docker.sock -v loge-data:/data \
  ghcr.io/loge-media/loge-server:X.Y.Z apply
```

## Exit codes

| Code | Meaning |
|---|---|
| 0 | everything worked |
| 1 | a step or a check failed, or `apply` found another release installed |
| 2 | nothing was done: a wrong command or option, no `loge.yaml` yet, or a backup file that `import` refuses |
| 3 | [another run](troubleshooting.md#two-runs-at-once) holds the lock |
| 130, 143 | ended by Ctrl-C or `docker stop`. `apply`, `job` and `export` release the lock right away; `import` finishes what it started and ends with its usual code. |

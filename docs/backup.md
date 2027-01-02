# Backup and moving

- [Export and import](#export-and-import)
- [Without a file in between](#without-a-file-in-between)
- [Encrypted](#encrypted)
- [Without a shell](#without-a-shell)
- [After an import](#after-an-import)
- [The daily copies](#the-daily-copies)
- [Good to know](#good-to-know)
- [Settings in a volume without a name](#settings-in-a-volume-without-a-name)

A backup holds Loge's settings, logins and keys. It does not hold your films, nor what the services noted themselves, such as
Jellyfin's watched state.

## Export and import

`export` writes the settings of an install into one file, `import` puts them into an empty `loge-data` volume: on a new
host, or after the volume was lost.

```sh
# on the old host: writes ./loge-<version>-<date>-<time>.json.gz
docker run --rm --volumes-from loge -v "$PWD":/out "$(docker inspect -f '{{.Image}}' loge)" export --out /out

# on the new host, before Loge runs there (stop it first if it does)
docker run --rm -v loge-data:/data -v "$PWD":/in ghcr.io/loge-media/loge-server import /in/loge-<version>-<date>-<time>.json.gz
```

The file belongs to root and only root can read it, because every key is in it. To copy it to another computer, use `sudo`, or
make it yours first: `sudo chown "$USER" loge-<version>-<date>-<time>.json.gz`.

`export --out /out` stops when nothing is mounted at `/out` (`-v "$PWD":/out`), as the file would be gone with the container.
Without `--out` the file goes to `/data/backup/`. An update or "Roll back" leaves that folder alone, but it only helps while the
volume still exists.

## Without a file in between

`--out -` writes to stdout, and `import -` reads from stdin (`docker run` needs `-i`
for that). Everything else `export` says goes to stderr.

```sh
# from the old host straight to the new one
docker run --rm --volumes-from loge "$(docker inspect -f '{{.Image}}' loge)" export --out - |
  ssh newhost docker run -i --rm -v loge-data:/data ghcr.io/loge-media/loge-server import -

# into a file only you can read (made with >, it gets your shell's permissions, hence the umask)
(umask 077; docker run --rm --volumes-from loge "$(docker inspect -f '{{.Image}}' loge)" export --out - > loge-backup.json.gz)
```

## Encrypted

For a copy that leaves the host: put a passphrase of at least 12 characters into a file (here `./pass`) and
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

## Without a shell

"Download backup" on the panel's Updates page gives you the same file (it asks for your
Loge password again and keeps no copy on the host); restoring it still goes through `import` as above.

## After an import

Start Loge as [on the first day](install.md), sign in with your Loge login and press Apply (the Services page leads
there): the services are created and wired again with the same logins and API keys. Docker Compose warns that the volume `loge-data` exists and was not made by it; that is
right here, and it uses the volume.

What becomes of the [household profiles](profiles.md) depends on where you import:

- **On the same server** they keep their Jellyfin accounts, with history, PIN and password as they are now. Someone who joined
  after the backup is switched off, not deleted.
- **On a new server without the old Jellyfin volumes** they get new accounts, and whoever had a PIN or password needs a new one
  (Settings → Profiles): Loge does not know it.

A user of the same name that Loge did not make is never touched; Apply says so.

## The daily copies

Loge also keeps copies by itself, as the same kind of file in `/data/backup/`: one a day, the last 7 of them (the job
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

## Good to know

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

## Settings in a volume without a name

Started without `-v loge-data:/data`, Loge keeps its settings in a volume that Docker names with 64 random digits. Everything
works, also "Update" in the panel, until the container is removed and made again by hand: the new one gets a new, empty
volume. Loge says so in its log, on its pages and in `doctor`. To move everything to the volume `loge-data`:

```sh
docker stop loge
# copies everything; stops with a message if loge-data already holds something
docker run --rm --volumes-from loge -v loge-data:/new --entrypoint sh "$(docker inspect -f '{{.Image}}' loge)" \
  -c 'if [ -n "$(ls -A /new)" ]; then echo "loge-data is not empty" >&2; exit 1; fi; cp -a /data/. /new/'
```

Loge's services keep running meanwhile. Then, if you started Loge

- with `docker run`: `docker rename loge loge-old`, and start Loge [as usual](install.md#docker-run). When your settings are all
  there, `docker rm -v loge-old` removes the old container and its volume.
- with Compose: add the volume to your file [as shown here](install.md#compose), and run `docker compose up -d`. The old volume
  stays until you remove it; `docker volume ls` lists it.

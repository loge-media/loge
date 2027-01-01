# When something is wrong

- [Check the installation](#check-the-installation)
- [Logs](#logs)
- [A port is taken](#a-port-is-taken)
- [The media folder is not there](#the-media-folder-is-not-there)
- [A service cannot be downloaded](#a-service-cannot-be-downloaded)
- ["exec format error" after a power cut](#exec-format-error-after-a-power-cut)
- [Jellyfin stays at "starting"](#jellyfin-stays-at-starting)
- [Docker is slow](#docker-is-slow)
- [Two runs at once](#two-runs-at-once)
- [A message when something breaks](#a-message-when-something-breaks)
- [Monitoring](#monitoring)

For an issue, take the "Support report" on the panel's Doctor page: names and addresses are replaced in it.

## Check the installation

The page **Doctor** in the panel, or in the shell:

```sh
docker run --rm --network loge --volumes-from loge "$(docker inspect -f '{{.Image}}' loge)" doctor
```

It checks Docker, `/data`, every container, the last run (from the panel or `loge apply`; a run cut off by a restart shows as
failed), the jobs, the last release check and update, and the clock. It changes nothing.

- A key in `loge.yaml` that Loge does not know, for example a typo, is named there and by `apply`. It is ignored and stops
  nothing.
- The output leaves out keys and passwords only, not the names of folders, hosts and containers. Look through it before you
  post it, or use the Support report.
- Without `--network loge` it still runs, but cannot ask the services whether they answer.
- `--json` prints the same list as JSON. The exit code is 1 when a check failed.

## Logs

- **A run of Loge:** "Download log" below its result. The logs of the last 10 runs are in `/data/logs`.
- **A service:** "Logs" on the Services page.
- **Loge itself:** `docker logs loge`.

Keys, passwords and links to files are replaced by `***` in the first two.

## A port is taken

[The ports](logins-and-ports.md#ports) are fixed for now. If one is taken, only the service it is for stays closed; everything else
runs on. The run names the container that holds the port, or tells you how to find the program on the host. Free the port and run
Apply again, or switch that service off. A media service that holds one can perhaps [be used by Loge](existing-services.md)
instead.

A service that Docker could not start after a restart of the host, because its port was taken for a moment, is started again by
the panel. It tries once a minute, ten times.

## The media folder is not there

If the media folder's disk is not mounted, Apply stops and makes nothing in its place, and Doctor says so. Mount it and run Apply
again: that also restarts the services that had started without it. Loge recognises the folder by its own folders in it (Movies,
TV, …) and writes no marker into yours.

## A service cannot be downloaded

Docker downloads the services, about 5 GB the first time. While that goes the page says how many are ready. Loge tries each one
three times; after that the red row says what was in the way: no address for the registry (DNS), no connection, a full disk, or
Docker Hub's limit. Docker's own words are behind it. `docker pull` with the image's name on the computer Loge runs on shows
whether it works there. Then press Apply again: what is there already is not downloaded a second time.

## "exec format error" after a power cut

The power went out while Docker downloaded the services, and now one of them keeps restarting. Its red row or its log says
`exec format error`, sometimes only that it keeps restarting. Apply does not help. Files of the download that were not on the
disk yet are empty, and Docker takes the image for complete all the same. An orderly restart of the computer does no such harm.

Make Docker forget the image, on the computer Loge runs on:

```sh
# which services do not run, each with its image
docker ps -a --filter name=loge- --filter status=restarting --filter status=exited --format '{{.Names}}  {{.Image}}'

# what the service itself says
docker logs --tail 5 <name>

# for each one with this error: remove the container, then its image
docker rm -f <name>
docker rmi <image>

# once at the end: what is left of the download that was cut off
docker image prune -f
```

Then press Apply: it downloads the image again and makes the container anew.

- **Settings and data of the service stay.** They are in Docker volumes (`loge-…`) and in your media folder, outside the
  container. That is so for the front door (Caddy) too: its certificates are in the volume `loge-caddy-data`, and what it serves
  comes from Loge.
- **Do not leave out the last command.** Docker keeps the broken files for some hours after a download that was cut off, and
  would use them again. `docker image prune` looks at the whole computer: it removes every image without a name that no
  container uses, not only Loge's.

An image for another kind of processor ends with the same words. Loge's services do not get there: Docker picks the right image
by itself, and on ARM it already refuses Loge's own ("no matching manifest"), [as there is none yet](install.md).

## Jellyfin stays at "starting"

It may have been cut off while it changed its database, by a power cut for example. The next Apply repairs that:
[what it does, and what to do if it cannot](updates.md#when-jellyfin-was-cut-off-while-it-changed-its-database).

## Docker is slow

A Docker call that gets no answer for 60 s fails with "Docker did not answer …" instead of holding up the run (pulls may stay
silent for 10 minutes, helper containers for their own time limit). `DOCKER_TIMEOUT_MS` raises the 60 s on a slow host.

## Two runs at once

Only one run changes containers at a time. While the panel or a job runs, `apply` prints who is running and exits with code 3,
and the panel refuses Apply while a run from the shell is going. The lock is `/data/run.lock`; one without a sign of life for a
minute is taken over. So after a power cut in the middle of a run, Apply can say for up to a minute that this run is still going.

A run whose lock looked stale for over a minute (a paused container, a clock step) and was taken over by another run stops before
its next container or step with a failed "loge / lock" step. What it did until then stays in its result. So the two do not go on
changing the same containers side by side.

Helper containers that an interrupted run left behind are removed by a later start or run: a stopped one after 2 minutes, a
running one once its own time limit has passed.

## A message when something breaks

Off by default. Loge's jobs look after the debrid account, the download apps and more. With an address in `/data/loge.yaml` Loge
sends one message there when a job fails twice in a row, when it works again, and when it has a warning (a subscription ends in a
week):

```yaml
notify: { url: https://push.example/loge-alerts }
```

Any push service or webhook that takes a `POST` with text works. The title comes as the header `Title`; a login goes in front of
the host: `https://user:password@…`.

The message names the job, never a film, a person or a server. The reason is in the panel under Services. A job that goes back
and forth sends at most one of each kind a day, and `loge doctor` says when a message did not arrive. Keep the address to
yourself: whoever knows it can often read along.

One of the jobs, "Check the download apps", runs once an hour. It turns red when Prowlarr, Sonarr or Radarr report an error of
their own (download client unreachable, root folder missing, …) or the media folder has less than 5 % or 10 GiB free. Below
15 % it warns. That one of them has an update is left out: Loge pins their versions, and a release of Loge brings the newer ones.

## Monitoring

**The Loge container.** The image has a Docker health check (`GET /api/health` of the panel every 30 s), so `docker ps`, Portainer
or an Uptime Kuma Docker monitor show it as `healthy` or `unhealthy`. One-shot runs such as `doctor` or `export` pass it. That
check is about the panel only.

**Everything Loge runs.** Add an HTTP monitor (Uptime Kuma, Gatus) for `http://<host>:8080/api/health/stack`. It answers `200` while
every container Loge runs or uses is up and no regular job has failed, else `503`. It needs no sign-in and tells nothing but
`{"ok":true}` or `{"ok":false}`; the panel says what is wrong. The answer can be 30 seconds old, and while an Apply or an update is
at work it stays as it was.

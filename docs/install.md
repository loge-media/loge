# Install

- [What you need](#what-you-need)
- [Compose](#compose)
- [`docker run`](#docker-run)
- ["Permission denied"](#permission-denied)
- [A server on the internet](#a-server-on-the-internet)
- [What the Docker socket means](#what-the-docker-socket-means)
- [What the setup asks](#what-the-setup-asks)
- [Extras](#extras)

## What you need

- **A computer that stays on**, with an Intel or AMD processor (x86-64). There is no image for ARM yet, so no Raspberry Pi.
- **Docker 20.10 or newer** (Engine API 1.41). Use Docker 28 or newer if you can: older versions let a device in your home
  network reach container ports directly, past Loge's Caddy. Apply and `loge doctor` warn about it and say what helps. The
  services keep their own login either way.
- **Disk space** for the images, on top of your films: about 5 GB for downloads with requests and subtitles.
- **Free ports.** Loge's panel takes 8080, and each service has [a port of its own](logins-and-ports.md#ports).

On a Synology, read [this page](synology.md) as well.

## Compose

`compose.yaml`, in a folder of its own:

```yaml
services:
  loge:
    image: ghcr.io/loge-media/loge-server:latest
    container_name: loge
    restart: unless-stopped
    ports:
      - "8080:8080"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - loge-data:/data

volumes:
  loge-data:
    name: loge-data
```

```sh
docker compose up -d
docker compose logs loge     # shows the one-time setup token
```

If the log is still empty, wait a second and ask again. If it shows more than one token, the last one counts: until there is
an account, every restart of Loge makes a new one.

Keep `container_name: loge` and the volume's `name: loge-data`: the commands on the other pages use both.

Only Loge itself is in this file. It creates the other containers by itself, so they do not show up in `docker compose ps`.

**Which tag.** Until the first finished release, `:latest` is the newest build of `master`, as `:edge` is. The test version
0.3.0-rc.1 has the tag `:0.3.0-rc.1`, which never moves: put it in place of `latest` to run exactly that version. The
"Updates" page offers finished releases only, so it shows 0.3.0 once that is out, but not a newer test version
([Updates](updates.md#updating-by-hand)).

## `docker run`

The same without a file:

```sh
docker run -d --name loge --restart unless-stopped -p 8080:8080 \
  -v /var/run/docker.sock:/var/run/docker.sock -v loge-data:/data \
  ghcr.io/loge-media/loge-server:latest
docker logs loge
```

Do not leave out `-v loge-data:/data`. If you did, [the settings can be moved](backup.md#settings-in-a-volume-without-a-name).

Started this way, Loge can [update itself](updates.md) from the panel. Under Compose you change the image in your file.

## "Permission denied"

On Linux, only root and the group `docker` may use Docker. If a command ends with "permission denied while trying to connect to
the Docker daemon socket", put `sudo` in front of `docker`. Some commands on these pages have a second `docker` inside `$(…)` or
after a `|`; it needs `sudo` too.

Or add your user to the group with `sudo usermod -aG docker "$USER"`, then sign out and in again. Whoever is in that group is as
powerful as root on this computer.

## A server on the internet

Port 8080 speaks plain http, so on a rented server your password would cross the internet unencrypted. Publish the panel on
the server itself only, and open it through SSH:

- Compose: `"127.0.0.1:8080:8080"` in place of `"8080:8080"`. `docker run`: `-p 127.0.0.1:8080:8080`.
- On your computer: `ssh -L 8080:localhost:8080 <server>`, then open `http://localhost:8080`.

**This closes the panel's port only.** The services answer on [ports of their own](logins-and-ports.md#ports), on every address of
the server and over plain http. So before you install, block all incoming ports in your provider's firewall except SSH, and
for your own domain also 80 and 443. Tailscale needs none of them. A firewall on the server itself, such as `ufw`, often
does not stop ports that Docker publishes.

Then choose your own domain or Tailscale in the step "Access". The panel gets an https address of its own with it.

## What the Docker socket means

`/var/run/docker.sock` lets Loge create and change containers. It also makes Loge as powerful as root on this host: whoever
controls Loge's panel controls the machine. So give the panel a password of its own, and open it to the internet only if you
have to. None of the services gets the socket, only Loge and, for the minutes of an update, its helper.

If Loge cannot use the socket, its log says why and what to change.

## What the setup asks

Open `http://<host>:8080` and enter the token. You make up your Loge login first; the panel keeps its password only as a hash.
After that:

1. **What for:** films, series, anime, audiobooks and podcasts. For video also how you want to watch: stream, download, or
   both. None is picked for you, because both ways of streaming need a paid debrid account and downloading does not. The
   quality and the [extras](#extras) are on this page too.
2. **Storage:** a folder on the host, or a NAS share over SMB or NFS. Each is tested by writing to it. A folder that already
   has files keeps its owner, and the panel offers to run the services as that owner.
   Films you already have belong in the folder `Movies` inside it, series in `TV`: Loge looks nowhere else, and the
   test names a video it finds beside them. Best is a folder for each, such as `Movies/Example Film (2020)/` and `TV/Example Series (2020)/Season 01/`.
3. **Access:** at home only, own domain with automatic HTTPS, your own proxy, or Tailscale.
   [More on this](access.md).
4. **Hardware:** the graphics chip for converting video. One that is found is picked for you.
5. **Language** and region, taken from your browser.
6. **Who watches:** a [profile](profiles.md) for each person.
7. **Existing stack:** only when media containers already run on this host, or one of them holds a port Loge needs.
   [More on this](existing-services.md).
8. **Install:** Loge gets the images, creates the containers and connects them.
9. **Sources:** you choose your sources yourself, from the catalogs of Prowlarr and AIOStreams. Nothing is ticked for you, and
   "Continue without a source" goes on with none.
10. **Test:** every service is checked. With streaming on, a public-domain film has to play; without any stream add-on
    the test says that streaming was not tested.

At the end, and later on "Services", the panel says how to watch on a TV: the Jellyfin app, this server's address, and which
login to use. A small (i) next to a word explains it.

Afterwards the same pages are the settings. "Services" shows status, logs and a restart button for every container, and Loge's
periodic jobs.

A debrid key is checked with its service at every Apply and once a day, for the five services Loge can ask: AllDebrid,
Debrid-Link, Premiumize, Real-Debrid and TorBox. "Services" turns red when the key is refused or the subscription has ended,
and warns a week before it ends.

## Extras

Switch them on or off under Settings → What for, then press Apply. Switching one off stops its containers and keeps their data.

| Extra | What it does | |
|---|---|---|
| Requests | a page where the household asks for films and series (Seerr) | on by default |
| Subtitles | fetches subtitles for downloaded films and series (Bazarr) | on by default, with downloads |
| Keep favourites | a film marked as favourite in Jellyfin is downloaded and kept, unless Jellyfin has it as a file already | on by default, with streaming and downloads |
| Player | Loge's own app for the browser | on by default in a new setup, a preview |

Audiobooks and podcasts (Audiobookshelf) are not an extra but one of the things to pick at the top of the same page.

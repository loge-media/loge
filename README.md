<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg">
  <img src="docs/images/logo-light.svg" width="80" height="80" alt="Logo: a ring in four colours">
</picture>

# Loge

**Your own media server at home. One container, set up in the browser.**

[![CI](https://github.com/loge-media/loge/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/loge-media/loge/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)
[![Image: ghcr.io](https://img.shields.io/badge/image-ghcr.io-2496ed)](https://github.com/loge-media/loge/pkgs/container/loge-server)

[Quick start](#quick-start) · [Which edition](#which-edition) · [Documentation](docs/README.md) · [Website](https://loge-media.com)

<img src="docs/images/player.webp" alt="The player's start page: a large picture of the film you were watching, with Resume and Details, and a row of films to continue below it">

</div>

Loge installs [Jellyfin](https://jellyfin.org) and the services around it, connects them, and keeps them running. You answer a few
questions in the browser; there are no configuration files to write and no API keys to carry from one service to the next.

- **New to this?** You need a computer that stays on and has Docker. Loge does the rest and explains the words it uses.
- **You know Jellyfin already?** Loge sets up and connects the services you would otherwise connect by hand, and can
  [use the containers you have](docs/existing-services.md).

> [!NOTE]
> **Loge is early.** 0.3.0-rc.1 is a test version; there is no finished release yet, and things still change. Please read
> [where it stands](#where-it-stands) before you rely on it.

The films and posters in these pictures are invented.

## What you get

- **Films and series on every screen.** In the Jellyfin app on TVs, phones and tablets, and in any browser.
- **A player of its own,** for the browser: continue where you stopped, pick sound and subtitles before the start, download a
  film to watch without internet. It is a preview; a new setup has it on, and one click leaves it out.
- **A page for requests.** The household asks for a film or a series there.
- **A profile for everyone,** with their own history and favourites, and a PIN if they want one.
- **Audiobooks and podcasts,** if you want them.
- **One place to look after it.** See what runs, read logs, find out what is wrong, make a backup.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/tour-still.webp">
  <img src="docs/images/tour.webp" alt="Ten seconds in the player: scrolling the start page, opening a film, pressing Play">
</picture>

The same pages on a phone:

<img src="docs/images/phones.webp" alt="Three phone screens: the start page, a series with its episodes, and the wall of film posters">

**Loge contains no films and hosts none.** It works with the files you have. Which accounts and sources you use is up to you, and
so are the rights to what you watch. Posters, descriptions and more come from the internet: [the whole list](docs/network.md).

<a id="run"></a>

## Quick start

You need:

- a computer with an Intel or AMD processor
- [Docker](https://docs.docker.com/engine/install/) with Compose. Docker 28 or newer is best;
  [older ones work](docs/install.md#what-you-need), with a warning
- about 5 GB of disk space for the services, and a folder or a NAS share for your films

**1.** Make a folder and put this into it as `compose.yaml`:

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

**2.** Start it, and read the setup token from the log:

```sh
docker compose up -d
docker compose logs loge
```

If the log is still empty, wait a second and ask again. If it shows more than one token, the last one counts: until there is an
account, every restart makes a new one.

If it says "permission denied", your user may not use Docker yet: put `sudo` in front, or [see here](docs/install.md#permission-denied).

**3.** Open `http://<address of this computer>:8080` and enter the token (on Linux, `hostname -I` shows the address first). The setup
asks what you want to watch and how, where your films are, and who watches. Then it installs what is needed for that. How long
that takes depends mostly on your internet connection.

Films you already have belong in a folder `Movies`, series in `TV`, both inside the media folder you pick:
[an example](docs/install.md#what-the-setup-asks).

<img src="docs/images/setup.webp" alt="The first page of the setup: films, series, anime or audiobooks, and below it the choice between streaming, downloading or both">

At the end the page tells you the address and the login for the Jellyfin app on your TV. "Watch now" opens Loge's own player and
asks who is watching, if you set up profiles. An installation from before the player was on by default has it under Settings → What
for: tick **Player**, and then press Apply.

> [!IMPORTANT]
> The Docker socket makes Loge as powerful as root on that computer. Give the panel a password of its own, and do not open
> port 8080 to the internet. On a rented server, [start like this](docs/install.md#a-server-on-the-internet).

Without Compose, on a NAS, or stuck? [Install](docs/install.md) · [Synology](docs/synology.md) ·
[When something is wrong](docs/troubleshooting.md)

## Which edition

- **Loge Server**, for a computer or NAS that stays on, and the whole household. **Usable now, early.** This is what the quick
  start installs. For Intel and AMD processors; no ARM yet.
- **Loge Desktop**, for one person on one computer: streaming only, without Docker. **A test version** for Linux, macOS and
  Windows ([which versions](docs/desktop.md)), on the [releases page](https://github.com/loge-media/loge/releases); or
  [build it yourself](docs/desktop.md#packaging).
- **Apps for phones and tablets**, for your Loge server on the go. **A prototype, not public yet.** Until then use the Jellyfin
  apps, or Loge's player in the phone's browser.

## What it is made of

Loge does not reinvent these projects. It installs them, connects them and looks after them, and it only installs what your
choices need.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/parts-dark.svg">
  <img src="docs/images/parts-light.svg" width="640" alt="How the parts connect: TVs, phones and browsers reach Jellyfin, the player and Seerr through Caddy. Seerr passes requests to Sonarr and Radarr, which search through Prowlarr and hand over to the download client. The files, with subtitles from Bazarr, go to Jellyfin. AIOStreams brings streams to Jellyfin.">
</picture>

| You choose | Loge adds |
|---|---|
| always | Jellyfin, Caddy |
| Download | Sonarr, Radarr, Prowlarr, a download client (qBittorrent, or rdt-client with a debrid account), FlareSolverr, Recyclarr |
| Stream | AIOStreams, and the Gelato plugin in Jellyfin |
| Requests | Seerr |
| Subtitles | Bazarr |
| Audiobooks and podcasts | Audiobookshelf |

The panel shows all of them in one list. "Open" takes you into a service, signed in where the service allows it.

<img src="docs/images/services.webp" alt="The panel's Services page: ten services, all running, with buttons to open them, read their logs and restart them">

## Questions

**Do I need a paid account?** Not for your own files and not for downloads. The two ways of streaming need a debrid account: a paid
service of another company that keeps files on its servers. You sign up there yourself, and its terms apply.

**I already have Jellyfin, Sonarr or Radarr. Do I start over?** No. Loge finds them and can use them; Sonarr and Radarr only
together with your Jellyfin. It never recreates, stops or removes a container it did not create. [How that works](docs/existing-services.md).

**Can I go back to doing it by hand?** Yes, with a little work. Loge
[writes its containers as a Compose file](docs/command-line.md#compose-what-does-loge-run) that uses the same volumes, and the
file says at the top what to change.

**Which languages?** The player speaks English and German, the panel English. Jellyfin and the services have their own.

## More

| | |
|---|---|
| Run it | [Install](docs/install.md) · [Synology](docs/synology.md) · [Use what you already run](docs/existing-services.md) |
| Use it | [Ways to reach it](docs/access.md) · [Watching away from home](docs/watching-away.md) · [Profiles](docs/profiles.md) · [Logins and ports](docs/logins-and-ports.md) |
| Look after it | [Updates](docs/updates.md) · <a id="settings-in-a-volume-without-a-name"></a>[Backup and moving](docs/backup.md) · [When something is wrong](docs/troubleshooting.md) · [Command line](docs/command-line.md) · [Remove it](docs/uninstall.md) |
| Security | [What the Docker socket means](docs/install.md#what-the-docker-socket-means) · [Report a problem](SECURITY.md) |
| Take part | [Contributing](CONTRIBUTING.md) · [Development](docs/development.md) · [Report a bug or an idea](https://github.com/loge-media/loge/issues/new/choose) |

## Where it stands

- **A test version, no finished release yet.** 0.3.0-rc.1 has the image tag `:0.3.0-rc.1`, which never moves. Until the first
  finished release, `:latest` is the newest build of the `master` branch, as `:edge` is. The panel offers finished releases
  only, so a newer test version is [put in by hand](docs/updates.md#updating-by-hand). [Make a backup](docs/backup.md) before
  you update.
- **Tested automatically:** every change runs through unit and browser tests, and the built image sets up real containers on
  Docker. Films, accounts and sources are simulated there.
- **Tested by hand on few machines.** Loge's player is a preview on the server and has not been checked on many devices.
  On a [Synology](docs/synology.md#not-tried-yet) and with [Loge Desktop](docs/desktop.md#open) there are lists of what nobody has
  tried. Of the debrid services Loge knows, one was tried with a real account.
- **Not there:** music, live TV, an image for ARM, automatic updates of the server.
- **Built with a lot of help from AI.** Coding agents wrote much of the code, the tests and these pages. Changes go
  through pull requests and the checks above. If something reads wrong or behaves oddly, please
  [say so](https://github.com/loge-media/loge/issues/new/choose).

## License

[AGPL-3.0](LICENSE). The services Loge installs are projects of their own, with their own licenses. Loge is not connected
with them.

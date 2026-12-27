# Documentation

The [README](../README.md) is the short way in. These pages have the details.

## Running Loge

| Page | What it is about |
|---|---|
| [Install](install.md) | what you need, Compose or `docker run`, a rented server, what the setup asks |
| [Loge on a Synology](synology.md) | which folder, which user, what has not been tried |
| [Use what you already run](existing-services.md) | keep your own Jellyfin, Sonarr, Radarr, Prowlarr, Bazarr or Seerr |
| [Logins and ports](logins-and-ports.md) | the two logins, where each service answers, a forgotten password |
| [Ways to reach Loge](access.md) | home network, own domain, own proxy, Tailscale |
| [Watching away from home](watching-away.md) | quality on a slow connection, films to take with you, subtitles |
| [What Loge loads from the internet](network.md) | posters, programs, updates: from where, and when |
| [Profiles](profiles.md) | one profile for each person in the house |
| [Updates](updates.md) | how to update, what is copied first, the way back |
| [Backup and moving](backup.md) | export and import, encrypted copies, a new host |
| [When something is wrong](troubleshooting.md) | `doctor`, logs, ports that are taken, messages and monitoring |
| [Command line](command-line.md) | `apply`, `compose` and the other commands |
| [Remove Loge](uninstall.md) | removes everything except your films and series |

## How it is built

These pages are notes for people who work on Loge. They also hold proposals and open points, so what counts is the code.

| Page | What it is about |
|---|---|
| [Development](development.md) | commands, tests, how the parts fit together |
| [The player](player.md) | Loge's own app in the browser |
| [Loge Desktop](desktop.md) | the edition without Docker: which systems, how it works, what is open |
| [Releases](release.md) | how a release is made and signed |
| [`example/loge.yaml`](example/loge.yaml) | an example of the configuration file |

`images/` holds the README's pictures. `pnpm docs:pictures` makes them again ([Development](development.md#the-pictures)).

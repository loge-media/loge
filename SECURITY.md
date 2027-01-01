# Security

## Report a problem

Please report a security problem privately, not in an issue or a pull request:
**[Report a vulnerability](https://github.com/loge-media/loge/security/advisories/new)** in this repository's "Security" tab.
You need a GitHub account. Only the maintainers and you see the report, and the talk about it stays there.

What helps:

- what somebody could do, and what they need for it: a place in the home network, a login, a prepared page or file
- the steps, or a small example
- Loge Server or Loge Desktop, its version ("Updates" page) or the image's tag or commit, and how it is reached (LAN, own
  domain, own proxy, Tailscale)

Leave out real passwords, keys and addresses, also in logs and screenshots. Try things out on an installation of your own only.

When a report is right, the fix and an advisory come out together, with your name if you want that.

## Which versions get fixes

There is no finished release yet, only test versions (0.3.0-rc.1). Fixes go to `master`, with it into the image
`ghcr.io/loge-media/loge-server:latest`, and into the next test version. Once there are finished releases, the newest one gets
them.

## What belongs here

- Loge itself: the panel, the player, `loge` on the command line, Loge Desktop and its updates, the images and packages
  built from this repository.
- How Loge sets the services up: a port that should not be open, a login that is missing, a key in the wrong place.

A hole in Jellyfin, Seerr, Sonarr or another service that Loge only starts belongs to that project. If Loge ships a
version with a known hole, an ordinary issue is right.

## Good to know

Loge Server holds the Docker socket, and whoever controls that is root on the host. So the panel's login is worth as much as
the host's: use a password of its own and do not open the panel to the internet without need. The player has neither the
socket nor the panel's data ([docs/player.md](docs/player.md#21-where-it-runs-its-own-container-from-loges-own-image)).

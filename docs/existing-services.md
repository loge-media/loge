# Use what you already run

Already running Jellyfin, Sonarr, Radarr, Prowlarr, Bazarr or Seerr in Docker? Loge can use them instead of creating its own.
It finds them by their image (linuxserver, hotio or official), whatever the container is called, with or without Compose.

**Loge never pulls, recreates, stops or removes a container it did not create.** It changes settings inside them, and shows you
which before it does. Mostly it adds what is missing. Two things go further:

- **With streaming,** it installs a plugin in your Jellyfin, turns off Jellyfin's automatic plugin updates, and lets Jellyfin
  restart itself, as "Restart" in its dashboard does. That ends what somebody is watching.
- **In Prowlarr,** it removes indexers again that you untick on "Sources". It only does that with those it added itself.

- **In the panel:** the page "Existing stack". In the setup it appears when Loge finds something.
- **In the shell**, without changing anything:

  ```sh
  docker run --rm -v /var/run/docker.sock:/var/run/docker.sock -v loge-data:/data \
    ghcr.io/loge-media/loge-server adopt
  ```

  It lists what it finds, whether it can read the API keys, what Loge would add, what it would change in your containers, and
  which ports are taken that Loge's own services need. It also prints the `adopt:` section for `loge.yaml`.

## What goes together

| Yours | Can be used |
|---|---|
| Jellyfin | alone |
| Sonarr, Radarr, Prowlarr | only together with Jellyfin, and as a whole. Loge then sets up none of the download side itself. |
| Seerr or Jellyseerr | together with the Jellyfin it belongs to |
| Bazarr | together with your Sonarr and Radarr |
| Overseerr | no: it works with Plex only and is left alone |

With your own Seerr or Bazarr, Loge creates none and only adds a missing Radarr or Sonarr connection to yours.

Give your own Bazarr's container a fixed host name (`--hostname bazarr`, or `hostname:` in Compose). Without one, Docker
names it after the start of its ID, and about one in 140 of those (such as `4251246e9407`) read as a number to Bazarr:
it then refuses every change to its settings, also the connection Loge adds. Loge names this when it happens. Loge's own
Bazarr has a fixed host name.

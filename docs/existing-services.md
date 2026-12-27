# Use what you already run

Already running Jellyfin, Sonarr, Radarr, Prowlarr, Bazarr or Seerr in Docker? Loge can use them instead of creating its own.
It finds them by their image (linuxserver, hotio or official), whatever the container is called, with or without Compose.

**Loge never pulls, recreates, stops, restarts or removes a container it did not create.** It only adds what is missing
inside them, and shows you what before it does.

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

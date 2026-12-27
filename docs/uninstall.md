# Remove Loge

This deletes Loge, its services and everything they noted (watched state, users, download history). Your films and series
stay: these steps delete nothing in the media and downloads folders, whether they are on this host or on a NAS. If you may
want to come back, [make a backup](backup.md) first; it holds the settings and logins, not the watched state.

1. **Tailscale:** if Loge is reached through it, choose "Only at home (LAN)" under Access and press Apply. That takes Loge's
   entries out of Tailscale Serve; without Loge you would have to do it by hand.
2. **Your own containers** that Loge uses (page "Existing stack") are not touched below, but they are on Loge's network. Take
   each one off it: `docker network disconnect loge <container>`. What Loge added inside them (connections, a library, a
   plugin) stays; the page lists it.
3. **The rest,** on the host. `loge` and `loge-data` are the names from [Install](install.md). With Compose, run `docker compose
   down` in Loge's folder first: it takes Loge's own container and the network Compose made for it. The first line below then
   finds nothing.

   ```sh
   docker rm -f loge
   docker rm -f loge-previous          # only there after an update that was cut off
   docker ps -aq --filter label=loge.managed=true | xargs -r docker rm -f -v    # the services
   docker ps -aq --filter label=loge.helper=true | xargs -r docker rm -f -v     # helpers, if one was left behind
   docker volume ls -q --filter label=loge.managed=true | xargs -r docker volume rm
   docker volume rm loge-data          # Loge's settings, accounts and keys
   docker network rm loge
   ```

   Before the volumes go, `docker volume ls --filter label=loge.managed=true` shows which ones that are. The images stay until
   you remove them (`docker image ls`, `docker image rm`).

## Loge Desktop

It is removed like any other program of your system. The Windows uninstaller asks about its data; on Linux and macOS the
data stays in the folder that holds [`logs`](desktop.md#logs) until you delete it, and so does the cache (`~/.cache/loge-desktop`,
`~/Library/Caches/Loge`).

# Logins and ports

- [Ports](#ports)
- [Two logins](#two-logins)
- [Who signs you in](#who-signs-you-in)
- [Forgot your Loge password?](#forgot-your-loge-password)
- [Other web services on the same host](#other-web-services-on-the-same-host)

## Ports

| Service | Port | Login |
|---|---|---|
| Panel | 8080 | your Loge login |
| Loge's player (if switched on) | 8090 | a profile at home, or your Loge login |
| Jellyfin | 8096 | the login for apps; "Open" in the panel signs you in |
| Seerr (requests) | 5055 | the login for apps (it is Jellyfin's); "Open" signs you in |
| Sonarr / Radarr / Prowlarr | 8989 / 7878 / 9696 | a Loge session, then the login for apps; "Open" signs you in |
| rdt-client (with debrid) or qBittorrent | 6500 / 8081 | the login for apps |
| AIOStreams | 3000 | user and password in `secrets/aiostreams.password`, uuid in `state.json` |
| Bazarr (subtitles) | 6767 | a Loge session, then the login for apps; "Open" signs you in. Pick subtitle providers there under Settings → Providers. |
| Audiobookshelf | 13378 | the login for apps |

These ports are fixed for now. If one is taken, see [here](troubleshooting.md#a-port-is-taken).

## Two logins

**Your Loge login** is for the panel and for Loge's own player.

**The login for apps** is for the services. Loge makes it up: the same user name with a generated password
(`/data/secrets/services.pass`). The panel shows it under Services → Logins. It is what a Jellyfin app on a TV or phone asks
for.

The login for apps is the administrator of Jellyfin and the other services, so keep it to your own devices. Add a
[profile](profiles.md) for everyone else in the house (Settings → Profiles): own history, own list, a PIN if they want one,
and TVs sign in with a code. At home the player starts with those profiles and asks nobody for a login; the same page can
switch that off.

The services do not have your Loge password. The player passes it on to the panel, which checks it, and keeps nothing. Only
when the panel cannot check it (it does not answer, or cannot make the session) does the player ask Jellyfin instead, which
then sees what you typed. You can change your Loge password under Services → Logins. That also signs the player out where you
used it.

When your session ends while a page of the panel is open, the page asks for the login on top of itself and keeps what you
typed. Signed in again, press the button once more.

## Who signs you in

Loge's Caddy answers on the port of every service; the containers themselves publish none. So the panel's session cookie,
which a browser sends to every port of a host, never reaches a service.

In front of Sonarr, Radarr, Prowlarr and Bazarr, Caddy lets a request through only with a Loge session. Without one, the
browser is sent to the panel's sign-in. Their own login stays on behind it, and the panel signs your browser in.

That happens on a sign-in page at `/.loge/signin` on each service's port, which the panel's "Open" button uses. For Jellyfin
and Seerr it is Jellyfin Quick Connect, authorised by Loge. For Sonarr, Radarr, Prowlarr and Bazarr the panel logs in and
hands over the app's own cookie. Apps on TVs and phones keep using the same address.

With [your own proxy](access.md#your-own-proxy) in front none of this happens: every service keeps its own port and login.
There, and with a [Jellyfin you already had](existing-services.md), every [profile](profiles.md) needs a password of at least 8
characters.

## Forgot your Loge password?

Nothing can show it any more, but whoever has Docker on the host can set a new one:

```sh
docker run --rm --volumes-from loge "$(docker inspect -f '{{.Image}}' loge)" password
```

It prints the new password once and signs every browser out. The login for apps does not change.

## Other web services on the same host

They get the panel's cookie from your browser too, because cookies do not know ports. The cookie alone opens nothing in the
panel: its API also wants a token that only the panel's own page holds. It still passes Caddy's check in front of Sonarr,
Radarr, Prowlarr and Bazarr. So sign out of the panel when you are done if you do not trust everything that runs on this host.

# Ways to reach Loge

Choose one in the setup, or later under Settings → Access. A change there takes effect with the next Apply.

- [At home](#at-home)
- [Your own domain](#your-own-domain)
- [Tailscale](#tailscale)
- [Your own proxy](#your-own-proxy)
- [Who counts as at home](#who-counts-as-at-home)

## At home

"Only at home (LAN)", the choice to start with. Every service answers at the server's
address on [its port](logins-and-ports.md#ports). At home your router keeps the internet away from these ports, as long as
you forward none. A rented server has no such router: it [needs a firewall](install.md#a-server-on-the-internet).

With Loge's player on, a small container (`loge-discovery`) announces its address in the home network, so that Loge's own apps
can find the server by themselves. It has no data and no rights. The switch for it is under Settings → Access. It does not work with
Docker Desktop. An app that is signed in also learns the server's other addresses (Tailscale, own domain) and uses them on
the way. The same page shows a QR code with these addresses for the first sign-in; it has no password in it. The apps
themselves are [still in the works](../README.md#which-edition).

## Your own domain

Loge's Caddy gets certificates by itself and serves these names on ports 80 and 443. Both must be free on this
host, and your router has to pass them on to it:

| Address | What |
|---|---|
| `watch.<domain>` | Jellyfin |
| `play.<domain>` | Loge's player, if switched on |
| `requests.<domain>` | Seerr |
| `books.<domain>` | Audiobookshelf |
| `loge.<domain>` | the panel |

The names can be changed. The download apps and Bazarr stay in the home network.

## Tailscale

Offered when Tailscale runs on the host. It also needs MagicDNS and HTTPS certificates in the tailnet; the page says what is
missing. Tailscale Serve then publishes Loge on the machine's tailnet name, for devices in your tailnet only:

| Address | What |
|---|---|
| `https://<name>.<tailnet>.ts.net` | Jellyfin |
| `…:7443` | Loge's player, if switched on |
| `…:8443` | Seerr |
| `…:9443` | the panel |
| `…:10443` | Audiobookshelf |

Loge adds only these entries to Serve (you tick that in the panel) and removes them again when you switch to another way.

## Your own proxy

With "I already have a reverse proxy" every service keeps its own port and login, and your proxy (Traefik, Caddy, Nginx Proxy Manager
or another) goes in front. The page shows an example for it.

With Loge's player on, name your proxy's address there. Only then does the player tell your visitors apart, for its limit on
wrong passwords, and notice HTTPS, for its sign-in cookie.

## Who counts as at home

Jellyfin sees each visitor's real address through Loge's Caddy. Devices at home play in full quality. Visitors from the
tailnet count as away from home, so "Auto" in the apps measures their connection.

Loge does not set this up behind [your own proxy](#your-own-proxy) or in a [Jellyfin you already had](existing-services.md). There, pick the
quality by hand when you are away.

If a router in your home network passes remote devices on under its own address (a Tailscale subnet router), list that address
under Settings → Access → Advanced.

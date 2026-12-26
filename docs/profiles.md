# Household profiles

One profile per person. A profile is a Jellyfin account that Loge makes and keeps, so history, favourites and languages
are kept per person in Loge's player and in every Jellyfin app.

```yaml
profiles:
  - id: miamiamia        # stays when the name changes
    name: Mia
    newTitles: ask       # none | ask (default) | auto
```

- **Accounts.** The step "household profiles" on Jellyfin (`src/wire/household.ts`) makes missing accounts, never as
  administrators, and follows renames. A profile taken out is switched off, not deleted; adding the same name again
  brings the account back. Users Loge did not make are never touched, and a name one of them has is refused.
- **Language.** Jellyfin's apps start in the household's first language (`presets.language.prefer`) until the person picks
  another one in Jellyfin ([player.md 2.8](player.md#28-language-and-text)).
- **PIN and password** are set on the page Settings → Profiles, work at once and are not in `loge.yaml`:

  | Password | At home | Away |
  |---|---|---|
  | none | opens with one click | no |
  | 4 to 7 characters (PIN) | yes | no |
  | 8 or more | yes | yes |

  "At home" is Jellyfin's rule per user (`EnableRemoteAccess`); the player checks the same before it asks Jellyfin. Both
  need the visitor's real address. With the user's own proxy (access mode "proxy") or an adopted Jellyfin it is not known,
  so everyone needs a password of 8 characters there. After 10 wrong tries in a row Jellyfin locks an account with a PIN; a
  new one opens it again. An account that works from outside has no such lock, or strangers could lock its owner out.
- **New titles** (`newTitles`) sets the person's rights in Loge's own Seerr, and whether films they mark are downloaded
  (only with `auto`). A profile taken out loses these rights with the next Apply; its Seerr user, its requests and rights
  an admin added there stay. In an adopted Seerr the rights stay as the user set them.
- **TVs and phones** sign in with Quick Connect: the app shows a code, the panel approves it for a profile.
- **The player** starts with the profiles as tiles for browsers at home, and "Sign in with a login" below them. From
  outside it shows the ordinary sign-in. `player.openProfiles` (Settings → Profiles, "Open profiles without signing in",
  takes effect with Apply) moves that line:

  | `openProfiles` | Tiles, and profiles without a password | PIN |
  |---|---|---|
  | `never` | nowhere in the player | by typing name and PIN, at home |
  | `home` (default) | at home | at home |
  | `tailnet` | at home, and through Loge's own Tailscale address | the same |

  `tailnet` works in access mode "tailscale" only; in any other it means `home`. It counts people, not addresses: the
  request has to come through Tailscale Serve, which names the person. Funnel and tagged machines have no name and stay
  outside. **People the machine is shared with do have one**, so they can open a profile too. Jellyfin's own apps keep
  to "at home only": the player leaves the visitor's address out when it asks Jellyfin for such a profile.
- **The administrator is no tile.** A tile without a password would hand over every setting. On a server without
  profiles the page offers to start with one for the owner: an ordinary account that opens with one click. What was
  watched as the administrator stays there.

The start page's suggestions follow the same setting: each profile gets them from its own history, and with `none` only
titles it can play (the library, and with streaming everything that streams).

## Known limits

- A tunnel or proxy of the user's own in front of Loge that Loge does not know about makes visitors look as if they were
  at home. The page says so. The player shows no tiles and takes no PIN when a request comes with the usual headers of
  such a proxy. Loge's Caddy looks for them and tells the player with `X-Loge-Proxied`, which it sets after removing the
  hop-by-hop headers. A proxy that sends none of them cannot be told from a visitor at home. Jellyfin itself cannot tell
  at all.
- Docker can put an address of its own in place of the visitor's: IPv6 without IPv6 in Docker, some NAS systems,
  rootless Docker, Docker Desktop, a browser on the server itself. In access modes "domain" and "tailscale" the player
  then does not know who is asking, and shows the sign-in; Settings → Profiles says so once it happened. In mode "lan",
  where nothing is meant to be reachable from outside, such a visitor is at home.
- For that reason the services' ports in the home network answer on IPv4 only. Over IPv6 Docker would hide every
  visitor, also one from the internet. Ports 80 and 443 (mode "domain") stay open for both; there a visitor without an
  address of their own is away from home, for the player and for Jellyfin.
- Rootless Docker hides IPv4 visitors as well. On a server that is reachable from the internet, use mode "domain" or
  "tailscale" with it.
- No age limits, no pictures, and no profiles in Loge Desktop.

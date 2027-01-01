# The player

Loge ships its own app for films, series and requests. Household members open one address, sign in with their
Jellyfin user name and password, browse, play and request. The same `loge player` process and pages run on a server
install and in Loge Desktop. Code comments cite the decisions below as D1 to D12 and the sections by number.

Section 0 records what was decided after a spike against Jellyfin 12.2.0 and Caddy 2.11.9 (the versions in
`versions.json`), in throwaway local containers with synthetic films. Where section 2 and section 0 differ,
section 0 holds.

## 0. Decisions

### 0.1 Goal, widened

One Loge player for the server install **and** Loge Desktop: the same `loge player` process and the same SPA. It keeps
a slim media API of its own (`/api/*`, small mapped objects, no Jellyfin JSON in the browser) and Jellyfin stays the
media server behind it. Jellyfin's own apps, TV apps and every access mode keep working as before.

### 0.2 Spike results (local, synthetic media)

| # | Question | Observed | Consequence |
|---|---|---|---|
| 2 | Direct play with `Range`, HLS and VTT below `/jf/` | Caddy `handle_path` and a Node pass-through both work: `206` ranges, `HEAD`, master → variant → segment by following the playlists' relative URIs, VTT. | Holds. |
| 2b | Does `handle_path /jf/*` limit what passes? | No: `/jf/Users/Me`, `/jf/System/Info` and any POST pass. Caddy's `path` wildcards do not match the `hls1/…` and `Subtitles/…` shapes; only a `(?i)` `path_regexp` does. | 2.3 changes, see 0.3 D2. |
| 3 | Images, static stream, `Stream.vtt` without a token | `200`/`206` without a token, also with a logged-out token. Item JSON and `/Users/Me` are `401`. | Holds, but those paths check nothing: anyone reaching them with an item id can stream. The player must gate them. |
| 3b | HLS without a token | `401`. `TranscodingUrl`, the master and every variant line carry the **user's own access token** as `ApiKey=`. | 2.3/2.4 change: the browser would see the token. See D2. |
| 3c | Token parameter | Jellyfin 12.2 accepts `?ApiKey=` and the `Authorization: MediaBrowser Token=…` header; `?api_key=` and `X-Emby-Token` are **refused**. | Code that uses `api_key` must change. |
| 3d | `AudioStreamIndex` in PlaybackInfo | Ignored unless `MediaSourceId` is sent too. | The play route always sends both. |
| 5 | Quick Connect with `Client="Loge"` and an own device id | Enabled by default. The **API key can authorise** a code for any user id; the resulting token works for `/Users/Me` and PlaybackInfo. The same secret can be redeemed again and returns the same token. | Holds. The panel throws the secret away after one use. |
| 6 | `MediaSources[].Path` for a non-admin user | The full server path is in `Items`, `Items/{id}` and PlaybackInfo. | The mapping keeps only named fields (as before); a test checks that no answer has a path. |
| g | Sign-in and logout | `AuthenticateByName` with `Client="Loge"` → `200`; `POST /Sessions/Logout` → `204`, then `/Users/Me` with that token `401`. | Holds. |
| h | Jellyfin's lockout | Users made through the API and the wizard admin have `LoginAttemptsBeforeLockout: -1`: no lockout at all (16 wrong passwords, still enabled). With 3 set, the 4th try disables the account. | The player's own limits are the only brute-force protection on a Loge-made Jellyfin, and on an adopted one with a lockout they must stop before Jellyfin disables the account. |

Not answered locally (needs a test install with a debrid key, or real devices): 1 (stream names under Loge's AIOStreams
formatter), 4 (Seerr 3.5.0 user lookup and import), 7 (plain-HTTP behaviour in Firefox and Safari). They stay
"(to check)".

### 0.3 Decisions (D1–D12)

- **D1 One server, two editions.** `src/player/` reads its settings from its own file plus `PUT /internal/config`; the
  edition only changes values: the listener, trusted proxies, allowed host names and whether cookies are `Secure`.
  The server never imports Docker, the engine or the panel.
- **D2 Media only through the player's own pass-through.** Caddy proxies the whole player site to `player:8090`; it no
  longer sends `/jf/*` straight to Jellyfin. The player answers `/jf/*` itself: `GET`/`HEAD` only, a strict
  case-insensitive allowlist (images, `stream.<video ext>`, `master.m3u8`/`main.m3u8`, `hls1/<n>/<n>.<ts|mp4|m4s>`,
  `Subtitles/<n>/[<n>/]Stream.vtt`), item ids must be 32 hex characters (or the dashed GUID), encoded slashes, dots and
  backslashes are refused, and the upstream path is **rebuilt from the match**, never forwarded as received. A signed-in
  session is required; the player adds `Authorization: MediaBrowser Token=…` on the way to Jellyfin, removes `ApiKey`
  from every URL it hands out and from HLS playlists it passes back, never forwards the browser's `Cookie`, forwards
  `Range` and the conditional headers, and adds `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox`
  and `Referrer-Policy: no-referrer` to every `/jf/` answer. So the Jellyfin token never reaches the browser (2.4 said
  it would inside HLS addresses) and Jellyfin's token-free paths are not open to anyone on the player's address.
  Cost: video bytes pass through Node. A Caddy `forward_auth` short cut can come later without changing the SPA.
- **D3 Two listeners.** Public on 8090 (browsers), internal on 8091 (`/internal/*`, the controller only). 8091 is never
  published and Caddy never routes it, so "existing proxy" mode, where the container publishes 8090 itself, does not
  expose `/internal/*`. The token is compared in constant time. On the desktop both listen on loopback.
- **D4 "Open" from the panel without `/.loge/` on the player's origin.** The review found that a `signin` gate would
  send a player sign-in through the *arr branch (`appLogin`, the services' admin password), and that any script on the
  player's origin could use the admin's panel cookie, which the browser sends to every port of a LAN host. Instead:
  the panel (admin signed in) makes a Jellyfin session by Quick Connect with `Client="Loge"` and a fresh device id for
  the Jellyfin user that has the Loge user's name, posts it to the player's `POST /internal/handoff`, and gets a
  one-time code (60 s, single use). The browser goes to `<player>/auth/handoff#code=…` (fragment: not in logs or
  `Referer`); the page posts the code to `POST /api/auth/handoff`, the player checks the token with `/Users/Me` and
  sets its cookie. The player never reads the panel's cookie, and the panel never accepts the player's. `FRONT` gets
  no player entry; the player has its own branch in `/api/open/player`.
  "Watch now" on Services goes the same way with `?path=/login`, which adds `&who=1` to the fragment: where the player
  shows profiles to this visitor, the page leads to them (`/login?who=true`) and leaves the code to expire, so nobody
  watches as the administrator by accident. Without profiles, or where a PIN does not count, it uses the code. "Open" in
  the player's row signs in as Loge's user either way. All tabs of a browser share one session, so the others hear of a
  sign-in and ask who it is now: a page shows the new account, a film of the last one ends.
- **D5 Jellyfin keeps tailnet port 443.** Moving the player to 443 (and Jellyfin to 8920) would break "existing
  clients keep working": `saveConfig` already wrote `jellyfin: 443` into every tailnet install, a new `player: 443`
  default would make those files invalid, and TV apps have Jellyfin's address typed in. So `access.tailscale.ports.player`
  is optional with default **7443**; nothing moves. Swapping the two on a fresh install can come later as an explicit
  choice on the Access page. Caddy's loopback listener for Serve is `TAILNET_PORTS.player = 48090`.
- **D6 Cookies.** `__Host-loge-player` on HTTPS, `loge-player` on plain HTTP; only the name that fits the scheme is read.
  `Secure` follows `X-Forwarded-Proto` from a trusted proxy, or `cookies.secure: always`. Caddy strips both names (and
  the panel's `better-auth.*`, as today) on the way to every other service, but only while the player is on, so the
  Caddyfile of an install without the player stays byte for byte the same. The player's tailnet listener sends
  `X-Forwarded-Proto: https` (Serve terminates TLS). In access mode "existing proxy" `player.trustedProxies` (IPs,
  CIDR ranges or names) and `player.cookies: always` tell the player about the user's own proxy, on the Access page or
  in `loge.yaml`. Nobody is trusted by default. The panel saves no entry with strangers' addresses in it (`0.0.0.0/0`),
  and Doctor names one from an older file (`proxyProblem` in `src/config.ts`). A proxy on the same host reaches the
  player from the loge network's gateway (in a container, or pointed at localhost) or from the host's LAN address (on
  the host itself); the Access page offers both. Over IPv6 Docker gives strangers the gateway's address, too, so with a
  trusted proxy the player's port is on IPv4 only (unless an IPv6 address is among them: then Docker has IPv6). HSTS is Loge's to set only behind its own Caddy: the rule covers all
  ports of a name, and behind the user's proxy the panel may be on that name over plain http. The device id is the one
  sealed in the session.
- **D7 CSRF.** Writes need `Content-Type: application/json` and either `Sec-Fetch-Site: same-origin`, or no
  `Sec-Fetch-Site` and an `Origin` equal to `<proto>://<Host>`. `Origin: null` and a missing `Origin` are refused.
  Loge's apps are no web pages and have a rule of their own (2.4.1).
  `allowedHosts` (optional; the desktop sets its own address at the start, 0.3a) answers 421 for any other `Host`.
- **D8 Client address and limits.** `X-Forwarded-For` counts only from a trusted proxy (`caddy`, re-resolved every
  minute; the last good addresses are kept when a lookup fails; nobody when it never resolved). Limits: 4 failures
  per address and user name in 15 minutes; 4 per user name in 15 minutes and 10 per hour from addresses that never
  signed in as that user; a failure waits a second. After that the player answers 429 without asking Jellyfin, so an
  adopted Jellyfin with a lockout of 5 or more is not triggered by guesses from outside. An address that signed in as
  that user in the last 30 days (kept in memory) is exempt from the per-name limits, so a stranger cannot lock a
  household member out of their own devices; it keeps its own 4 per 15 minutes. Visitors at home share per-name limits
  of their own, which guesses from outside do not use up. The player sends Jellyfin `X-Forwarded-For` with the address
  it worked out, so remote users still count as remote.
- **D9 Language.** The server answers with codes and data; the SPA owns every sentence in an English and a German
  catalogue with the same keys, picked by the browser, then `locale.language`. Audio and subtitles follow
  `presets.language.prefer`; a device may override the first choice (an "Original / German" switch,
  generalised to any listed language). "Original" means the default audio track's language of a local file; for a
  stream without track data it falls back to the next listed language. The guess "German-made film" goes.
- **D10 Desktop.** (built 2026-12-22, see 0.3a) The desktop runs `loge player` as a supervised child (its
  `serviceSpecs`, port 28090, internal 28091) and sends the same settings with `trustedProxies: []` and `seerr: null`.
  Changed from the first plan: both listen on `127.0.0.1` and not on `localhost`. Everything on the desktop is limited
  and tested to that one address, the windows only let it in, and `localhost` may be `::1` first. The cookies do not need
  another host name to stay apart: they have different names, the player's one per install. As a client of a home server the desktop window opens the
  server's player address; a local player talking to a remote Jellyfin is not planned (it would lose requests, which need
  the Seerr key on the server).
- **D11 Requests.** As in 2.7, plus: `X-API-User` is always set by the server from the mapped Seerr user and never
  taken from the client; deleting a request checks ownership and state first. What happens to a household member
  without a Seerr user is the setting `player.newRequesters`: `import` (default) makes the user in Seerr, `auto` also
  approves everything they ask for, `admin` refuses until somebody imports them there. Settings → Profiles, "When someone
  new asks for a title". Profiles have a Seerr user already, with the rights of `newTitles`; only in an adopted Seerr the
  setting is about them, too, and one with `newTitles: ask` is never approved automatically. It counts once, when the user
  is made: a later change leaves the rights of existing users alone.
- **D12 Container.** `ContainerSpec` gains `readOnly`, `capDrop` and `tmpfs` (in the spec hash only when set). The
  player container overrides the image's panel health check. Loge's own image id is looked up once before planning
  (`LOGE_PLAYER_IMAGE` outside a container); without one the player service is skipped with a line in the run.

### 0.3a How Loge Desktop attaches the player

Built on 2026-12-22; how it looks from the outside is in [desktop.md](desktop.md#the-player).

- `serviceSpecs` in `src/desktop/services.ts` starts `app/src/main.ts player` with the bundled Node and
  `LOGE_PLAYER_HOST=127.0.0.1`, `LOGE_PLAYER_PORT`, `LOGE_PLAYER_INTERNAL_PORT`, `LOGE_PLAYER_DATA=<data>/player`,
  `LOGE_PLAYER_TOKEN` (a secret from the store) and `LOGE_PLAYER_PANEL`, the panel's address. The build copies
  `player/dist` next to `web/dist`. Health: `GET /api/health/live`.
- `LOGE_PLAYER_PANEL` is the switch for the desktop edition. The player then answers only to its own `Host`, whatever its
  settings say, and writes `data-edition` and `data-panel` into `index.html`. The settings' `allowedHosts` stays empty: a
  moved port would otherwise make the player refuse the health check until the next Apply, which waits for that check.
- The wiring step `connect` sends the settings to `ctx.native.playerInternal` with `settingsFor()` as on a server;
  `jellyfin.url` is the bundled Jellyfin on 127.0.0.1. An unchanged hash sends nothing, so a second Apply reports no change.
- Signing in: `NativeHost.watch` makes a session by Quick Connect (`playerCode` in `src/panel/sso.ts`, shared with the
  server's `/api/open/player`) and hands it to `/internal/handoff` (D4); the browser gets
  `http://127.0.0.1:28090/auth/handoff#code=…`. A session the browser still has is used again.
- "Home server" in the desktop window (open: not built) opens the server's player address (LAN, tailnet or own domain);
  `GET /api/health` carries `apiVersion` and `minClientApi` for a compatibility check (2.4.1).

### 0.4 Phase cut

The first release: everything in 0.3 except the desktop wiring (added on 2026-12-22), with unit and browser tests against fakes (no Docker, no
real Jellyfin in CI beyond `scripts/smoke.sh`). Then on a test install and real devices: spike questions 1, 4, 7; HLS through
the pass-through with a real library; Tailscale Serve; own domain; existing proxy; an update from the release before (no other
container recreated, Jellyfin keeps tailnet 443); Safari/iOS native HLS and Android. Since 2026-12-27 the player is ticked in
a new setup (`defaultOn: true`) and still called a preview there. What an installation has saved stays as it is, and when the
player does not start or its port is taken, the setup can go on without it.
Music, the TV app and remote control (B2.4) attach through `Plugin.app().nav` and stay out of this branch.

## 2. Design

### 2.1 Where it runs: its own container, from Loge's own image

The player is a second process, `loge player`, in a container `loge-player` started from the image the controller
itself runs. It has no Docker socket and no `/data` of the controller.

Why not inside the controller process: the controller holds the Docker socket, which is root on the host. The panel is
for one admin. The player is for every household member, perhaps reachable from the internet, and parses what browsers
send. A mistake there should cost a Jellyfin session, not the host.

Why not a separate image: one release, one build, one version. The controller already starts helpers from its own
image (updates, Tailscale). The rule "only images from `versions.json`" gets one addition: "or Loge's own image".

Consequences:

- The container's image is the controller's image **id**, so every Loge update recreates the player on the new
  release (the id is part of the spec hash), and a rollback puts it back.
- It runs as uid 1000 with a read-only root file system and all capabilities dropped. `ContainerSpec` needs two new
  fields for that (`readOnly`, `capDrop`); they enter the spec hash only when set, so existing containers keep theirs.
- Outside a container (development) there is no own image: `LOGE_PLAYER_IMAGE` names one, otherwise the plugin's
  service is skipped with a line in the run.

### 2.2 Address per access mode

| Mode | Address | How |
|---|---|---|
| LAN | `http://<host>:8090` | Caddy listens on 8090; the container publishes no port (as for Jellyfin since UX4) |
| Own domain | `https://play.<domain>`, and the LAN address | new key `access.hosts.player`, default `play` |
| Tailscale | `https://<machine>.<tailnet>.ts.net:7443` | new key `access.tailscale.ports.player`; the Serve entry points at Caddy's 8090 |
| Existing proxy | `http://<host>:8090`, the user's proxy in front | no Caddy, so the container publishes 8090 itself |

8090 is free among the ports Loge uses today (3000, 5055, 6500, 6767, 7878, 8080, 8081, 8096, 8989, 9696, 13378).

### 2.3 One origin: media through `/jf/`

Using Jellyfin's public address in the browser would need a second origin. Loge would have to work that address out for four
access modes, an adopted Jellyfin and whatever name the browser happened to use. Instead the player's own origin
serves the few Jellyfin paths a browser needs, below `/jf/`:

- `/Items/{id}/Images/…`, `/Videos/{id}/stream.<ext>`, the HLS playlists and segments below `/videos/{id}/`, and
  `/Videos/{id}/{source}/Subtitles/{n}/Stream.vtt`. GET and HEAD only, matched case-insensitively; anything else is 404.
- With Caddy in front, Caddy sends `/jf/*` straight to Jellyfin (prefix stripped), so video bytes do not pass through
  Node. The list of paths lives in one module that both the Caddyfile generator and the player import.
- In access mode "existing proxy" there is no Caddy; the player passes the same paths through itself (streaming,
  `Range` forwarded).

The server builds every media address (it already does), so the prefix is one constant. The CSP becomes
`default-src 'self'` with `img-src 'self' data: blob:` and `media-src 'self' blob:`, the same in every access mode. The
service worker must leave `/jf/` and `/api/` alone.

Assumed (to check): HLS playlists from Jellyfin use relative addresses, so they work below a prefix; images, the
static stream and `Stream.vtt` answer without a token on a Jellyfin that Loge set up.

### 2.4 Sign-in

Who may sign in: the Loge user with the Loge login (since 2026-12-25, server only), a profile, and any enabled Jellyfin
user with the Jellyfin user name and password. The player has no accounts.

**The Loge login.** Only the panel can check it, and the player must not get the means to:

1. `POST /api/auth/login` takes one place in the limits (D8) for whatever follows. A password that can be a Loge login
   (10 to 200 characters) goes to the panel first, for every user name alike: `POST /api/player/sign-in` on the loge
   network, with the player's own token. A shorter one (every PIN) never leaves the player.
2. The panel works through the hash for any name. For the right login it makes a Jellyfin session by Quick Connect and
   hands it over as for "Open" (D4); its answer is the one-time code, which the player redeems itself. So Jellyfin does
   not see the password, and does not count it as a wrong one for its user of the same name. For anything else the
   answer is `{ "code": null }`.
3. Then the player asks Jellyfin as before. The person sees one answer, counted once: the same for every name, on a full
   second after the question.

When the panel does not answer, the login for apps still works; a refusal then carries the detail
`loge-login-unavailable`, also for every name. This is the one case, with a panel that cannot make the session, in which
Jellyfin gets to see what was typed: both logins may have the same name, and nobody else can tell them apart. The panel
looks at most 200 times an hour at one name, for a player that no longer keeps to its limits (which stop far earlier).
Above that it answers 429; the player says to wait, counts nothing and asks nobody else. The player still holds no
Jellyfin key and no password hash; it does see the Loge password for the moment it passes it on, as it does with a
Jellyfin password.

**A new Loge password** ends the sessions made with the Loge login or by "Open". The panel counts its passwords
(`panel.passwordEpoch` in `state.json`) and sends the count with the settings (`loge.epoch`); a session sealed with
another count is over. So is one from before there was a count, with the first change. A one-time code carries the count
from before the login was checked, so it does not outlive a change either. The panel sends a new count at once. When the
player does not answer, the panel says so and tries again every minute; a sign-in with the new password tells the player,
too.

**Who gets the profiles without a login**: [profiles.md](profiles.md). A profile opens by the same
`POST /api/auth/login`, with an empty password or its PIN.

**The form**: `POST /api/auth/login`, for a Jellyfin account `AuthenticateByName` with
`Client="Loge"`, then the sealed cookie. Changes:

- Cookies are `loge-player.session` and `loge-player.device`: httpOnly, SameSite=Lax, host-only, no `__Host-` prefix.
  `Secure` is set when the request arrived as HTTPS as far as the player can tell (`X-Forwarded-Proto` from Caddy).
- The CSRF check has no configured origin. A write needs `Content-Type: application/json` and either
  `Sec-Fetch-Site: same-origin` or an `Origin` whose host and port equal the `Host` header. Browsers send no
  `Sec-Fetch-*` to plain-HTTP LAN addresses, so the second rule is the usual one there. It also holds behind Tailscale
  Serve, which keeps `Host`.
- The client address for the rate limits comes from `X-Forwarded-For` only when the peer is Loge's Caddy. The panel
  asks Docker for Caddy's addresses; the player has no socket, so it resolves the name `caddy` on the loge network. In
  access mode "existing proxy" the socket address counts, unless the user has named their proxy (D6).

**Into the start page** (`features/auth/curtain.ts`, 2026-12-26): once the sign-in is accepted, a curtain with Loge's
ring closes over the form, also when a profile is picked. The start page is asked for at the same moment, and the
curtain opens with its answer, after 1.2 s at the latest; the page takes taps as soon as it moves. Not with reduced
motion. Signing out, or going back to the profiles, fades.

**"Open" in the panel** signs the admin in without typing, in the way UX4 does for Seerr:

1. `FRONT` gets `player: "signin"`. `/api/open/player` sends the browser to `/.loge/signin?code=…` on the player's
   origin; Caddy hands `/.loge/*` to the panel.
2. The panel starts Quick Connect at Jellyfin with `Client="Loge"` and the player's device id, authorises it with its
   API key for the Jellyfin user that has the Loge user's name, and gets a token. No password is used.
3. The panel posts token, user and device to the player's `POST /internal/session`. The player answers with its
   `Set-Cookie` lines, which the panel passes to the browser. The page then opens `/`.

The other direction does not exist: a player session is a Jellyfin user's session and opens neither the panel nor the
*arr apps. `/api/sso/verify` keeps accepting the panel's session only. For an administrator the player's user menu
has a plain link "Loge settings" to the panel, which asks for its own login.

Caddy removes the `loge-player.*` cookies on the way to the other services, as it does with the panel's. On one host
name a browser sends cookies to every port, so services that are not behind Caddy (download client, AIOStreams,
Audiobookshelf) still receive the player's cookie. It is sealed, so they cannot read the Jellyfin token in it; a
compromised one could replay it against the player as that user.

Known gap carried over from UX4: on the tailnet address the `/.loge/signin` page does not work yet (Caddy does not
trust Tailscale's `X-Forwarded-Proto`). The player's own form works there.

### 2.4.1 Loge's apps: the contract

What an app on a phone or tablet may rely on (`src/player/contracts.ts` has the schemas). The app talks to the player's
address only. It never gets a Jellyfin token.

**1. Is this a Loge the app can talk to?** `GET /api/health`, no sign-in:

```json
{ "ok": true, "configured": true, "jellyfin": true, "seerr": null, "release": "X.Y.Z", "apiVersion": 1, "minClientApi": 1, "serverId": "9f2c…" }
```

The same body comes with status 503 when something behind the player is down. `apiVersion` is what the server speaks,
`minClientApi` the oldest an app may have been built for. An app built for less has to ask for an update of itself.
Without `minClientApi` the server is older than this contract and has no sign-in for apps: the app asks for an update of
the server. New optional fields do not raise either number; an app ignores fields it does not know.

`serverId` is a random name for the installation, the same under its address at home, on the tailnet and on an own
domain (null before the first Apply). Everybody can read it, so it only helps against a mix-up: whether an address may get the
token is decided by 2.4.3. It changes when the session secret does, which signs everybody out anyway.

**2. Sign in.** `GET /api/profiles` gives the tiles, `{ "profiles": [{ "name": "Mia", "ask": true }] }`, or an empty list
where the visitor has to type a login. Then, for the Loge login, a profile and a Jellyfin account alike:

```
POST /api/auth/login
Content-Type: application/json

{ "client": "app", "device": "Mia's phone", "username": "Mia", "password": "4711" }
```

`device` is a name for the list in step 5, best the one people gave their phone. The player makes line breaks and other
spaces a plain space and takes out what nobody can see (control characters, marks that turn the text around); joined emoji
and Persian or Arabic text stay as they are. What is left has 1 to 64 characters, counted in UTF-16 units: a family emoji
is 8 of them. The app cuts a longer name itself, otherwise the answer is 400. Without `device` it is "Loge app". The
answer has the name as it is kept. A tile with `ask: false` opens with an empty password.
With a one-time code from the panel it is `POST /api/auth/handoff` and
`{ "client": "app", "device": "…", "code": "…" }`. Both answer:

```json
{ "token": "loge_app_…", "device": { "id": "…", "name": "Mia's phone", "createdAt": 1766650000000, "lastUsedAt": 1766650000000, "current": true }, "me": { "userId": "…", "name": "Mia", "…": "as GET /api/auth/me" } }
```

Name, password, PIN and one-time code go only to an address the person has confirmed (2.4.4). No cookie is set. The app
keeps the token in the system's key store. These two requests must carry neither `Origin` nor `Sec-Fetch-Site`:
that is how the player tells an app from a web page, which it holds to its own origin (D7). A token sent along counts for
nothing here.

**3. Every other request**, pictures below `/jf/` included, carries `Authorization: Bearer loge_app_…`. Never put the
token in an address. Writes are `application/json`, an empty body is `{}`, `DELETE` too. The rule about the origin does
not apply, and a cookie next to the token is ignored, also when the token is no good.

**Films** play from an address alone, because a phone's video player cannot be made to send the token everywhere, and a
television it hands the film on to never does. `POST /api/items/<id>/play` with the token answers with a ticket in `url`
and in every `subtitles[].url`:

```
/jf/t/<ticket>/videos/<id>/master.m3u8?…
```

Playlists name the next address relative to their own, so the ticket goes along by itself. It is good for this version
of this title only: the film, its playlists, segments and subtitles, with `GET` and `HEAD`; no pictures, nothing below
`/api`. Use the addresses as they are: without `mediaSourceId` in the query the answer is 404. A cookie or token next to it
does not count. It lasts an hour after its last use, 5 minutes after the app reported `stop`, 24 hours in all, and never
longer than the device is signed in. `start` and `progress` reports with its `playSessionId` count as use, too, but not
after `stop`. It is not stored: when it is over, for example after a long pause, or the player was restarted, the answer is
401 and the app calls `play` again. Treat the address like a password while it lasts; Loge logs it nowhere.

**4. What an error means**

| Status, `error` | `detail` | What to do |
|---|---|---|
| 400 `bad-request` | the fields, or `json` | the app sent something the player does not take, for example a `device` that is too long: trying again does not help |
| 401 `invalid-credentials` | none | wrong name, password or PIN. Away from home also for the right PIN: the player does not say that it was right |
| 401 `invalid-credentials` | `loge-login-unavailable` | the same, and the Loge login could not be checked |
| 401 `unauthorized` | any | below `/api/`: this sign-in is over, forget the token and sign in again |
| 403 `forbidden` | `home-only` | a profile without a real password, away from home: keep the token, it works again at home. Also in the middle of a film, which then ends with what is buffered |
| 403 `forbidden` | `not-now` | Jellyfin allows this account nothing right now: outside its hours, or away from home without access from there. Keep the token, it works again by itself. A film that is running ends |
| 403 `forbidden` | `origin` | the app sent `Origin`, or left out `client` |
| 429 `rate-limited` | none or `loge-login-unavailable` | too many tries: wait `retryAfter` seconds |
| 422 `version-unavailable` | none | `play`: this version does not open right now, another one may |
| 422 `version-unavailable` | `not-ready` | `play`: the debrid service does not have this version yet and sends a clip in its place (2.7j). Say that it is usually being fetched, which can take minutes or hours, and offer the other versions |
| 502, 503, 504 | | something behind the player is down: keep the token, try again |

Only a 401 from `/api/` with this JSON body ends a sign-in. Anything else that says 401 may be a proxy, a hotel's Wi-Fi or
another device at the same address. An error below `/jf/` never does: the app asks `GET /api/auth/me` and goes by that.

**5. The devices of whoever is signed in**, from an app or a browser:

- `GET /api/auth/devices` → `{ "devices": [{ "id", "name", "createdAt", "lastUsedAt", "current" }] }`, times in
  milliseconds, last used first. Apps only; a browser's session is in its cookie and in no list.
- `DELETE /api/auth/devices/<id>` signs one out, `{ "ok": true }`; 404 for one that is not theirs.
- `POST /api/auth/logout` signs this one out, also away from home and while the answer to everything else is
  `home-only` or `not-now`.

**How the player keeps it** (`src/player/app-devices.ts`). 32 random bytes; the player stores their SHA-256 in
`<data>/devices.json` (0600), with the name, the times and the Jellyfin session, which is encrypted with a key made from
the token and the session secret. So the file, even with `settings.json` next to it, signs nobody in. A sign-in ends:

- at once when it is signed out here or in the list, also in the middle of a film;
- with the next request after a new Loge password, if it was made with the Loge login;
- when Jellyfin says so with a 401 (user deleted or switched off, password changed): with the next request that reaches
  Jellyfin, after five minutes at the latest. A 403 from Jellyfin opens nothing either, but the sign-in stays: that is
  `not-now`, and Jellyfin is asked again with every request;
- after 180 days without use, or when the same person signs in on a 31st device (the one unused for longest goes);
- when Jellyfin does not have the account any more, also if the device never comes back (2.7i, "How long").

A device signed out from another one after the player was restarted may stay in Jellyfin's own device list, because
nobody can read its Jellyfin token any more. No token and no ticket is ever logged, by the player or by Caddy
(`src/access.ts`).

Limits for wrong passwords are the same as for the page (D8). They stop signing in only: an app that is signed in goes on
while its user name is blocked, and a one-time code from the panel works then, too.

### 2.4.2 Finding the server at home

Loge's apps find the server by themselves in the home network, so nobody types an address. The server announces itself
over mDNS/DNS-SD ("Bonjour"), which iOS, macOS and Android can search without extra software.

**What it says.** One service, and no more than an app needs:

| Record | Value |
|---|---|
| service | `_loge._tcp.local` |
| name | `Loge 9f2c`: the first four characters of `serverId` |
| host, address | `loge-9f2c.local`, the IPv4 address of the network card the question came in on |
| port | 8090, over HTTP |
| TXT | `v=1` (the version of this record), `id=<serverId>`, `api=<apiVersion>` as in `GET /api/health` |

There is no user name, key, computer name or release in it. An app shows what it found, then asks `GET /api/health` at that
address and compares `serverId` before it sends anything else. A device in the same network can claim to be a Loge, as it can
with any mDNS service, and it can copy a `serverId`. So the app must never send a saved token to an address because it was
announced, but only after the proof in 2.4.3. A first sign-in at an announced address is the user's decision.

**Where it runs.** mDNS does not cross into a Docker network. A second container from Loge's own image, `loge-discovery`,
therefore runs `loge announce` (`src/announce/`) on the host's network. It is the only one: `containerSpec` refuses it for
any other service, and for this one with a mount or a port. It runs as user 1000 with a read-only file system, no
capabilities, `no-new-privileges`, no mounts, no Docker socket and no secrets. It opens no port but UDP 5353.

- One socket per network card with a private IPv4 address, bound to the group `224.0.0.251`. Docker's bridges, VPNs, the
  tailnet and virtual machines' networks are left out, and a question from outside the card's network gets no answer.
- It shares port 5353 with Avahi or systemd-resolved: what is sent to the host itself still goes to them.
- It looks for new cards and addresses every 30 seconds. Stopped, it says goodbye, and the apps drop it at once.
- IPv4 only, and only the network the host is in. A guest Wi-Fi or a VLAN sees it only when the router passes mDNS on.

**When it does not work.** Loge never depends on it. If another program keeps port 5353 to itself, if the host has no
address of a home network, or if the container cannot start, the run stays green with a warning, and Settings → Access says
why. Docker Desktop, OrbStack, Colima, WSL and rootless Docker keep their containers off the home network. There Loge makes no
container, and the page says that the search does not work on this computer.

**Switching it off.** `access.discovery` in `loge.yaml` (on by default), or the box under Settings → Access. The next Apply
stops the container, which signs off, and removes it. It only exists while the player is on.

**Updates.** An installation from before gets the container with the Apply that follows the update. A rollback to a release
that does not know it stops it, and the next update removes or renews it. It carries the label `loge.managed=true` like
every container of Loge's.

`node scripts/find-loge.ts` searches like an app and prints what answers.

### 2.4.3 The same server, at home and on the way

The search in 2.4.2 ends at the front door. On the way the app reaches the server under another address, and nobody types
that one either: the server tells the app, once it is signed in.

**The list.** `GET /api/addresses`, with the token (or a browser's session):

```json
{
  "serverId": "9f2c…",
  "addresses": [
    { "kind": "home", "url": "http://192.168.1.10:8090" },
    { "kind": "tailnet", "url": "https://loge-test.tail1234.ts.net:7443" }
  ]
}
```

| `kind` | What it is | When it is there |
|---|---|---|
| `home` | this host in its home network, plain HTTP; one for each network card the search (2.4.2) speaks on | always, unless Loge cannot know it (Docker Desktop, a rented server) |
| `tailnet` | the name Tailscale Serve publishes, HTTPS | access mode Tailscale, and Loge's entry is in Serve |
| `domain` | `play.<domain>`, HTTPS | access mode "own domain" |

- The order is the order to try. Home comes first: no detour, full quality, and profiles with a PIN work only there (2.4).
- It has what the last Apply set up, not what `loge.yaml` asks for. With "I already have a reverse proxy" Loge does not
  know the outer address: the app keeps the one it signed in at.
- A new address from the router is noticed within a quarter of an hour, everything else with the Apply that changes it.
  The app hears of it when it next asks. 8 addresses at most; an app skips a `kind` it does not know.
- 404 means a server from before this section. It has no proof either: the app says that this Loge needs an update.
- None of it is in `/api/health` or in the search.

**Who gets the token.** At a hotel `192.168.1.10` is somebody else's device, and it can say `"serverId": "9f2c…"`, because
everybody can read that. So there are two ways, and no third:

- **HTTPS**, to an address from the list or the one the app signed in at. The certificate says who answers.
- **Plain HTTP**, only after the proof below.

HTTPS alone would have been simpler, but at home it would not do: a phone there may have Tailscale switched off, a home
without Tailscale has no HTTPS at all, and over the tailnet a visitor is not at home for Loge.

**The proof.** The server shows that it knows the token before the app sends it. Without `Authorization` and `Origin`:

```
POST /api/auth/proof
Content-Type: application/json

{ "device": "<device.id from the sign-in>", "challenge": "<32 new random bytes, base64url, 43 characters>" }
```

```json
{ "proof": "<base64url without padding, 43 characters>" }
```

```
key   = SHA-256(token)                                 the token as it is, with loge_app_; 32 raw bytes
text  = "loge-proof-v1" LF origin LF device LF challenge
proof = HMAC-SHA-256(key, text)
```

`origin` is the address the app asks, exactly as it will use it: `http://192.168.1.10:8090`, lower case, without a slash at
the end, without the port when it is 80. The app works out the same value and compares. To check an implementation
(`test/app-addresses.test.ts` has the same):

```
token      loge_app_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA      (43 times A)
origin     http://192.168.1.10:8090
device     abcdefghijklmnop
challenge  BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB               (43 times B)
key        54c85a126553325fa1487dd29387b7e34c10a611a3413b19d4ccac85fb443f48   (hex)
proof      2rdBchSGlQt-t0npJ4lk0FR9SGZdx5jmQA2GgSYZ610
```

| Answer | What it means for the app |
|---|---|
| 200, and the proof is right | the server: the token may go there |
| 200, and it is wrong | another device: nothing more goes there |
| 404 with `detail: "device"` | the server does not know this sign-in any more, or a stranger says so. Keep the token; when no other address works, offer to sign in again |
| 403 `origin` | a server from before this section, or a stranger: no token. "This Loge needs an update" |
| 403 `not-direct`, 403 `address` | not on this way, or not under this name (somebody typed `http://nas:8090`): try the next address of the list |
| 429, no answer, anything else | as if the address did not answer |

Whatever an address says before its proof counts for nothing, a 401 included: no stranger can sign the app out.

A proof counts only for the network whose connection it came over. The app takes that from the connection itself, not from
what the system names as the current network; in every other network the address needs a proof of its own.

**What the server does for it.** It answers only to devices in the home network, over plain HTTP, and only under a `home`
address from the list. Somebody in the hotel could otherwise pass the question on to the real server, through the own
domain, say, and hand the app the right answer. The domain and the tailnet are HTTPS and refuse; a request that another
proxy passed on refuses; a device at home that calls itself Loge has another address, which is in the text. Where Loge does
not know its own address (Docker Desktop) that last check is left to the app. The key is what `devices.json` holds anyway,
so sign-ins from before this section work.

**What it does not do.** Plain HTTP stays readable: somebody who can listen in on the home network, or take over the
server's address there, gets the token as before. Only HTTPS helps against that. And a reverse proxy of the user's own that
replaces `Host` with the address behind it and says nothing about the visitor (nginx without `proxy_set_header Host
$host`) makes the internet look like home; the player recognises only the older ones, by their HTTP/1.0. The panel says so
where such a proxy is set up.

**Changing over.**

1. *When to look*: after the start, on return from the background, after a change of network, and when a request gets no
   answer. Until the look is over, no request with the token goes out over plain HTTP, also not to the address used last.
2. *How*: all addresses at once, 3 s each. `GET /api/health` without the token, the same `serverId`, and for plain HTTP the
   proof. The first in the list that is good wins; when a later one is ready first, wait 1 s for the earlier ones.
   At home, add what the search (2.4.2) finds with this `serverId`: with the proof the person need not be asked.
   A look belongs to the server that was chosen when it began. When the person has chosen another one since, its result is
   dropped: an older look never replaces a newer choice.
3. *Then* ask `GET /api/addresses` and replace the saved list, also when it got shorter.
4. *None is good*: keep the token and the list, say so ("Not at home? Switch on Tailscale."), look again as in 1.
5. A redirect is not followed with a token, nor with a sign-in. `403 home-only` after a change means what it says
   in 2.4.1.

**A film that is running** keeps its address as long as that one answers. Coming home does not interrupt it: the app
changes over when the film has ended or was stopped. When the address stops answering, the film goes on from the
buffer while the app looks. With the new address it asks for `play` again, as for a ticket that is over: same place, version,
sound and subtitle, and in "Auto" the line is timed again, because it is another one. A ticket belongs to the server and
not to an address, but the stream was chosen for the old line. Reports go to the address the app uses now. Nothing found
within two minutes: the film ends, its place is kept.

### 2.4.4 A code for the phone, and the name "loge"

**The code** is under Settings → Access → "Loge on a phone", made in the browser, and under Settings → Profiles next to
each person ("How … watches"). There the address at home comes first for somebody who may watch at home only. It is an
ordinary link to the player:

```
http://192.168.1.10:8090/#loge=1&id=<serverId>&at=https://loge-test.tail1234.ts.net:7443
```

| Part | |
|---|---|
| before the `#` | the first address, `/` as its path. With an own domain that one, because it works from everywhere |
| `loge=1` | the version of this format; for another one the app asks for an update of itself |
| `id` | `serverId`, 32 characters 0-9 a-f |
| `at` | one more address, as often as there are more; may be percent-encoded |

- **An ordinary camera** opens the player in the browser, where the person signs in as always. Nothing behind the `#` is
  sent to anybody, and the page ignores it.
- **The app** takes an address only as `https://host[:port]`, or as `http://` with an IPv4 address of a home network
  (10/8, 172.16/12, 192.168/16), and 8 at most. Anything else in it: "not a Loge code".
- There is no password, name or token in it. It is no secret, and no proof either: anybody can print one. So the app shows
  the address and the person confirms (below), and **a code never moves a token**: also when `id` is the known server's, its
  addresses get the token only by the rules in 2.4.3 (from the server's own list, or with the proof).

**Which address gets the sign-in.** Name and password, a profile's PIN and the one-time code for `/api/auth/handoff` go only
to an address that the person has seen in full, with `http://` or `https://`, host and port, and has confirmed. It does not
matter how the app came to know it: search, code, name, typing or the server's own list.

- After a code, the confirmation shows the address the app connects to. That yes is for this address alone.
- When the app wants to sign in at another one, from the code or the list, it shows that one before the person types the
  password or the PIN, or before it sends the one-time code, and asks. Without a yes it is not used for the sign-in.
- When the network changes between the check of the `serverId` and the sending of the sign-in, the app stops and asks again.
- The same holds for signing in again. The proof in 2.4.3 and a known `serverId` decide about the token only, and do not
  replace the confirmation.

**The name "loge".** In a tailnet with MagicDNS a machine called `loge` answers to `loge`. The app may try that, on
the page where it asks for a server and only there:

1. Nobody is signed in and no server is known. Look up `loge`, and find its full name: the canonical name of the answer, or
   the name for its address. It has to be `loge.<something>.ts.net`; anything else is dropped.
2. `GET https://loge.<something>.ts.net:7443/api/health` with the usual check of the certificate, never with plain HTTP: in a
   foreign network anybody can answer to `loge`.
3. A Loge there is one more line in the list of what was found, with its full name. The person picks it; nothing happens by
   itself, and nothing is said when there is none.

7443 is the default; with another port the code helps. Loge renames no machine: the panel only says that the name exists.

### 2.4.5 What the app has to do

The job for Android and iOS, with the rules above. `test/fakes/app-client.ts` is a small example of which address gets the
token; the pages, the network of a proof and looks that overlap are not in it.

1. **Keep** with the token, in the key store: `device.id`, `serverId`, the address of the sign-in, and the list. A token
   from before without `device.id`: ask for a new sign-in.
2. **After each sign-in** and each look, ask for `/api/addresses`. The address that has just issued the token may get this
   one request without a proof.
3. **One gate for the token**, on the native side: HTTPS to an address from the list or that of the sign-in, or plain HTTP
   with a proof made since the last start, return from the background or change of network, and only in the network whose
   connection the proof came over. Everything with the token goes through it: API, pictures, speed, reports. Films too, for
   their address has a ticket. Where the system allows it, tie the connection to that network.
4. **Look** and change over as in 2.4.3; one address at a time for the whole app. The result of a look that began before the
   person chose another server is dropped.
5. **Films**: stay, or `play` again at the same place, as above. A film handed on to a television needs an address the
   television reaches: `home`, or `domain`.
6. **The connect page**: the search, the code (camera permission only when the person taps "Scan code"), the name `loge`,
   and typing. All four lead to the same confirmation, which shows in full the address the app connects to. Name, password,
   PIN and one-time code go only to a confirmed address. To sign in at another one, also at an https address of the same code
   or list, show it before anything is typed or sent and ask; without a yes, do not use it for the sign-in. When the network
   changes between the check of the `serverId` and the sending, stop and ask again. Profiles need the address at home.
7. **Replace** the older rule "the token stays when `serverId` is the same": the id alone no longer moves it.
8. **Test** with a stranger: a server at the known address with the same `serverId`, which makes up a proof, answers 404 or
   401, or passes the question on. It must see `/api/health` and `/api/auth/proof` and nothing else, and the app must still
   be signed in afterwards. Then: home → mobile with Tailscale → home, in the middle of a film; Tailscale off; the server
   with a new address at home.

### 2.4.6 Downloads: a film for the way

For somebody whose line is too slow to watch, but good enough to load a film beforehand: Loge makes a small file of a film
or an episode, the device loads it, however long that takes, and plays it without a connection. What follows is the
contract for Loge's apps; the web player uses the same requests. `GET /api/config` has `"downloads": true` where the server
offers it (absent on an older one). Loge Desktop does not.

**1. What can I have?** `GET /api/items/<id>/downloads` for a film or an episode. `?mediaSourceId=` names a version from
`GET /api/items/<id>`; without it the server takes the first one that is surely this title. `?audio=de` puts this device's
own first language in front of the household's.

```json
{
  "mediaSourceId": "…",
  "choices": [
    { "maxBitrate": null, "height": 1080, "bytes": 8400000000, "exact": true, "container": "mkv" },
    { "maxBitrate": 2000000, "height": 720, "bytes": 1800000000, "exact": false, "container": "mp4" },
    { "maxBitrate": 1000000, "height": 480, "bytes": 900000000, "exact": false, "container": "mp4" }
  ],
  "audio": [{ "index": 1, "language": "en", "…": "as in play" }],
  "subtitles": [{ "index": 3, "language": "de", "isText": true, "…": "" }],
  "audioIndex": 2,
  "suggestedSubtitle": 3,
  "remote": false
}
```

`maxBitrate: null` is the file as it is, with all its tracks. The others are steps of 2.7e, the smallest one of each picture
(1080p · 8, 720p · 2, 480p · 1 Mbit/s), as far as they are smaller than the file. `bytes` is an upper limit where `exact` is
false: quiet films come out smaller. `audioIndex` is what the household's languages lead to (2.8); null is the file's own
default.

**A download has no subtitles unless somebody asks for them** (decided on 2026-12-25): the page has a box "With subtitles",
which is off. Only when it is ticked does the choice appear, and `suggestedSubtitle` is what it starts with: the
household's first language that the file has, else its first subtitle; null when there is none, and then there is no box.
There is none for the original either, which has all its tracks. Until then the server does not touch a subtitle, also not
to answer this question. They cost hardly any time, with one exception: to get at a text subtitle of a film from the
internet (`"remote": true`) Jellyfin reads the whole film once before anything else. The page says so.

**A version the debrid service does not have yet** (2.7j) is answered with `"pending": true`. The sizes are then guesses from
the stream's name, and `audio` and `subtitles` are empty, because nobody knows the tracks. It can be asked for like any
other. An app that does not know `pending` shows the sizes and no tracks, which is right as well.

**2. Ask for it.**

```
POST /api/downloads
{ "itemId": "…", "mediaSourceId": "…", "maxBitrate": 1000000, "audioIndex": 2 }
```

With subtitles there is `"subtitleIndex": 3` too, and maybe `"burnIn": true`; left out it is -1, none. The answer is the
download as in step 3. Asking for the same again gives the one that is there; if it had failed, it starts anew.
A text subtitle comes as a file of its own (`subtitleUrl`, there with `ready`; null then means that it could not be had),
which the app shows itself. With `burnIn: true` it becomes part of
the picture; that is what the web player asks for, and what always happens to an image subtitle (`isText: false`).
With `maxBitrate: null` nothing is burnt in, and `audioIndex` changes nothing.
For a version with `pending` there is `"audioLanguage": "de"` (or `original`) in place of `audioIndex`; left out, it is the
household's. An older server ignores it.

**3. How far is it?** `GET /api/downloads/<id>`, or `GET /api/downloads` for `{ "downloads": […] }`, newest first. Every 3 to
5 seconds is often enough while somebody looks, once a minute in the background.

```json
{
  "id": "…", "state": "converting", "waiting": null, "error": null,
  "item": { "id": "…", "kind": "Movie", "name": "The Paper Harbor", "year": 2021, "seriesName": null, "season": null, "episode": null, "poster": "/jf/Items/…", "runtimeTicks": 72000000000 },
  "mediaSourceId": "…", "maxBitrate": 1000000, "height": 480,
  "audio": { "index": 2, "…": "" }, "subtitle": null, "burnedIn": false,
  "progress": 0.42, "secondsLeft": 540, "bytes": 900000000, "exact": false,
  "fileName": "The Paper Harbor (2021) 480p.mp4", "contentType": "video/mp4",
  "url": null, "subtitleUrl": null, "createdAt": 1766650000000, "expiresAt": null, "devices": 1
}
```

| `state` | |
|---|---|
| `queued` | not started or interrupted; `waiting` says for what: `queue` (others are first), `playback` (somebody is watching, see below), `sign-in` (the server was restarted: it goes on with the next request of this user), `retry` (Jellyfin or the source does not answer; tried again by itself). With `retry` and `"detail": "not-ready"` it waits until the debrid service has the film, and starts by itself then: say so, and show no progress and no time left, because nobody knows them |
| `converting` | `progress` 0 to 1, `secondsLeft` once it can be told |
| `ready` | `url` is there, and `subtitleUrl` if there is one; `bytes` is exact |
| `failed` | `error`: `source` (this version cannot be converted), `storage` (the server's disk is full), `gone` (the title is no longer there for this user). With `source` there may be a `detail`: `given-up`, the debrid service did not have the version within two days, or `version-gone`, the title is still there but this version of it is not: offer the others. One the app does not know counts as none |

An original has nothing to wait for and is `ready` at once, unless the debrid service does not have it yet.

**4. Load it.** `GET <url>` answers with the whole file, or with `Range` with a part of it, and has a `Content-Length` and an
`ETag`. When the line breaks, the app goes on with `Range: bytes=<what it has>-` and `If-Range: <ETag>`: 206 is the rest, 200
is another file, which starts from the beginning. (A `HEAD` for an original has no `ETag`: only Jellyfin knows whether the
file is still the same, and that is not asked for it.) `url` and `subtitleUrl` carry a ticket of their own kind, so an app hands
them to the phone's download service as they are. It opens this one download and nothing else, does not run out while the
download exists and the device is signed in, and is still the same after a restart of the server. Only one request with the
app's token has to come first then; until it does, the answer is 401. The app that gets one asks `GET /api/downloads/<id>` and
tries again. The address without a ticket, `/api/downloads/<id>/file` (and `/subtitle.vtt`), with the app's token works as well.
What 401 and 403 mean is in 2.4.1, step 4: a profile without a real password loads at home only.

Like every ticket it belongs to the server and not to an address: when the app changes over (2.4.3), it goes on with the same
path and `Range` at the new one. For it the same gate holds as for the token (2.4.5): over plain HTTP a download stops when
the network changes, and goes on after the proof.

**5. Done.** `DELETE /api/downloads/<id>` (`{}` as the body) means "this device does not need it any more": once the file is safe
on it, or to call off one that is not ready. A download belongs to the devices that want it: those that asked for it, and
those that began to load it from the list. `devices` says how many they are. For the one that deletes it is gone at once (404,
and not in its list); for the others nothing changes. With the last one the file goes and the room is free, and a
conversion or the wait for the debrid service ends. Asking for it again brings it back, without a second conversion while
another device has it. A device that is signed out, in whatever way, wants nothing any more.
**Without `devices` in the answer** (an older server, or a download from before its update) `DELETE` takes it from all of the
user's devices. So after loading, send it only when `devices` is there; else leave the file to the server, which deletes it
after a day. To call one off, always send it. The file on the device is the app's, and plays without asking anybody: a
sign-out or a title that is taken away does not reach it. What was watched on the way can be reported afterwards with
`POST /api/items/<id>/progress`, `"event": "stop"`, any `playSessionId` and `"at"`, the time it was watched (ms). When the
title was played somewhere else after that, the report is dropped, and the answer is the same.

| Status, `error` | `detail` | |
|---|---|---|
| 403 `forbidden` | `downloads` | this account may not download (Jellyfin's "Allow media downloads"), or not convert; also for a file that is ready |
| 404 `not-found` | | no such title or download for this user; somebody else's looks the same |
| 422 `version-unavailable` | none | the version does not open right now |
| 429 `queue-full` | | 20 of this user are waiting already |
| 503 `unavailable` | `downloads` | switched off on this server |
| 507 `no-space` | `limit`, `disk` | the room for downloads is used up, or the server's disk is nearly full: a smaller quality, or delete one |

**How it is made** (`src/player/downloads.ts`, `src/player/mp4.ts`). Jellyfin converts, as for playing: the player asks for HLS
with an H.264 picture and stereo AAC, and loads piece after piece as the user. It appends them to one file and
in the end writes the index of a normal MP4 behind them, which converts and copies nothing. Jellyfin's own ways did not do:
`/Items/<id>/Download` only has the original, and a conversion in one go (`stream.mp4`) cannot be paused, starts over after
every break, has no length and no `Range`, and lies on the disk twice.

- **One at a time**, first come, first served, with half of the processor's cores.
- **Playing comes first.** While Loge's player shows a film the server converts, nothing else is converted, and nothing from the
  internet while a film from there is playing. The encoder is stopped at once and goes on at the same piece two
  minutes after the last sign of life. The player only knows of its own films: one in Jellyfin's apps does not pause it.
- **After a break** (server restarted, Jellyfin gone, source gone) it goes on after the last piece that is safe on the disk. The
  Jellyfin token of a download is only in memory, so after a restart its user has to come by once.
- **Jellyfin's conversion may end at any time**, for example when Loge makes room (2.7f): Jellyfin then starts another by
  itself. Every 15 seconds, and at the end, the player asks for the header of the pieces again. Only what came before a header
  that is still the same counts as safe; when it differs, the download starts over instead of mixing two encodings.
- **Room.** Downloads have a volume of their own, `loge-player-cache`, which no update and no backup copies. They take at most
  `player.downloadsGb` in `loge.yaml` (20; 0 switches downloads off), reckoned with the full size before anything
  starts, and 5 GB of the disk stay free, also while it runs. Jellyfin's own pieces are thrown away after every
  gigabyte. When room is needed, before a download or in the middle of one, files go that every device which wants them
  has loaded to the end, the oldest first.
- **Cleaning up.** A ready file goes with the last device that deletes it, or 24 hours after all of them have loaded it to
  its end, otherwise 3 days after its last use; loading it slowly is use. One that failed goes after a day, one whose user
  never came back after 7 days, one that every device has called off at once, and with the next start whatever else of Loge's lies in the folder.
- **Online sources** take the same way as when they play, and need the source the whole time.
- **A stream's id does not last** (2.7j), and a download may wait for hours, be interrupted, or be loaded for days. When
  Jellyfin does not know the version any more, it is looked for by exactly its name (`versionNow` in `src/player/download-look.ts`)
  and the download goes on under the new id: `mediaSourceId` changes, the download's own `id`, `url` and `ETag` do not. A
  conversion only goes on with a film of the same length and with the same chosen tracks, after a break also only when the
  header of the pieces is the same (else it starts over); an original only with a file of exactly the same size. Nothing is
  guessed: with no such version in the list, or two of the same name, the download fails with `version-gone` after three
  tries, about a minute. While the title has no versions at all, it is tried as long as any other break.

### 2.5 How the player gets URLs and keys

Not through the environment. Loge learns Jellyfin's and Seerr's API keys only during wiring, after the containers are
planned; keys in the environment would change the spec hash on the second run and recreate the container. An adopted
Jellyfin's address is also only known at run time.

- The environment holds what is known before the first start and never changes: `TZ`, the port, and
  `LOGE_PLAYER_TOKEN` (a random secret from `/data/secrets/player.token`).
- A wiring step **"player: connect"** (needs the player and Jellyfin healthy) sends the settings to
  `PUT /internal/config` with that token:

  ```json
  {
    "version": 1,
    "release": "X.Y.Z",
    "session": { "secret": "…" },
    "jellyfin": { "url": "http://jellyfin:8096" },
    "seerr": { "url": "http://seerr:5055", "apiKey": "…" },
    "trustedProxies": ["caddy"],
    "features": ["films", "series", "streaming", "requests", "keep"],
    "nav": [],
    "language": { "audio": ["original", "en", "de"], "metadata": "de", "country": "CH" }
  }
  ```

  `seerr` is `null` without the Requests plugin. The Jellyfin URL is what `ctx.url("jellyfin")` gives, so an adopted
  Jellyfin works the same way. The session secret is `/data/secrets/player.session`, so sessions survive an export and
  import.
- The player writes the settings to its own small volume (`loge-player-data`, file mode 0600) and reads them at start,
  so it works after a reboot without waiting for the controller. Until the first settings arrive it answers every page
  with "Loge is still setting this up".
- The step asks `GET /internal/config` for a hash of what the player has and reports "ok" when nothing differs, so a
  second run changes nothing.
- `/internal/*` needs the token; Caddy answers 404 for that path from outside.

The player gets no Jellyfin API key in B2.3: films and series use the signed-in user's token. It does hold Seerr's API
key, which is full control over Seerr; see 2.7.

### 2.6 The plugin manifest

```ts
// src/plugins/meta.ts
player: {
  kind: "optional",
  title: "Player",
  summary: "Loge's own app for films, series and requests, in any browser (preview)",
  defaultOn: true,                       // ticked in a new setup only
  content: ["movies", "series", "anime"],
  skippable: ["player", "discovery"],    // the setup can go on without it
},

// src/plugins/player.ts
export const player: Plugin = {
  id: "player",
  ...META.player,
  services: (c, s) => [{
    id: "player", plugin: "player", port: 8090, hostPort: 8090, health: "/api/health/live", ownVolumes: "1000:1000",
    spec: {
      image: ownImage(),                 // the controller's image id
      cmd: ["player"], user: "1000:1000", readOnly: true, capDrop: ["ALL"],
      env: { TZ: c.timezone, LOGE_PLAYER_TOKEN: s.get("player.token", () => hex(32)) },
      mounts: [`${vol("player", "data")}:/data`],
    },
  }],
  steps: [{ service: "player", step: "connect", needs: ["player", "jellyfin"], run: wire.connect }],
  links: [{ service: "player", title: "Loge player" }],
  hosts: [{ service: "player", key: "player", target: "player:8090" }],
  app: () => ({ features: ["films", "series"] }),   // by content
};
```

New in the `Plugin` interface, for this part and for B2.4:

```ts
/** What a plugin adds to the player; the controller collects it into the settings it sends (2.5). */
app?: (c: Config) => { features?: string[]; nav?: { id: string; order: number }[] };
```

- `requests` adds the feature `requests` (only with downloads, see 2.7), `streaming` adds `streaming`, `favourites` adds
  `keep`. The SPA shows a page, a button or a sentence only when its feature is on.
- `nav` is for B2.4: a plugin names a tab id and its place. The page behind an id is compiled into the SPA; there is
  still no code loaded from outside (B2.1's rule).
- The player goes after `requests` in `PLUGINS`, so its step runs when Seerr's key exists.
- `access.hosts.player`, `access.tailscale.ports.player`, `FRONT.player` and a `TITLES` entry for the tailnet are the
  other places that name it. The Services page and `loge doctor` need nothing special.

### 2.7 Requests (new code)

The player's server talks to Seerr with the API key and the header `X-API-User: <Seerr user id>`, so Seerr applies
that user's own permissions and quota. Seerr is never called from the browser.

- **Which Seerr user:** the one linked to the signed-in Jellyfin user id. The research found that an empty
  `X-API-User` acts as the owner, a missing user is 403 and a non-numeric one 500. So the player looks the user up
  first and sends nothing when there is none: it fails closed.
- **No Seerr user yet** (a household member who never opened Seerr): see D11.
- **Routes:** `GET /api/requests/search?q=`, `POST /api/requests` (`{ mediaType, tmdbId, seasons? }`),
  `GET /api/requests/mine`, `DELETE /api/requests/:id` (own, still pending), `GET /api/requests/image/*` (Seerr's image
  proxy, passed through for poster paths only, so the CSP stays at `'self'`).
- **In the app:** search gets a third section, "Not in your library", with titles Seerr finds and Jellyfin does not
  have as files; each has "Request" (series: all seasons, or a season list). A page "Requests" lists the user's own
  with their state: waiting for approval, approved, downloading, available (with a link to the title), failed.
- **Only with downloads:** in mode "Streaming only" Seerr has no Radarr or Sonarr and a request would go nowhere, so
  the feature is off there.
- **Approvals** stay in Seerr (the admin gets a link); the player has no approval screen in B2.3.

Considered and left out: a Seerr session per user instead of the API key. It would keep the key out of the player, but
Seerr's sessions last 30 days and the player's 180, and renewing one without a password needs the panel each time.

### 2.7a Suggestions on the start page

`GET /api/suggestions` (`src/player/suggestions.ts`), a question of its own beside `/api/home`: the page does not wait
for it and shows no error when it fails. An answer waits 2.5 s for what is not there yet and says `pending`; the page
then asks again.

- **Rows:** up to three "Because you watched …" (the user's last films, played or past half, and series), "Still
  unwatched" from the library, popular films and series. "Continue watching" and "Next up" stay above them. Nothing
  seen, begun or shown elsewhere on the page, and nothing twice; that is checked at every question, so a title is gone
  right after it was watched.
- **Where they come from:** nothing new. With `streaming`: the TMDB lists of the add-on AIOStreams has for its search
  (`src/player/catalogue.ts`; the address comes with the settings, `catalog`), and the other films of a director and the
  two leading actors, which Gelato lists for `PersonIds`, and the parts of a film's series with its spin-offs, from the
  links of the add-on's single title and a search for the series' name. With `requests`: Seerr's trending titles and TMDB's recommendations. From the library:
  Jellyfin's "similar".
- **What comes first:** the film series, then recommendations (only with Seerr), then director and actors, then popular
  titles of the same genres. Of those last ones no person is in more than two before others had their turn, so one big
  series does not fill the row. Actors' films and Jellyfin's "similar" need genres in common.
- **What goes out:** the name of a list, a genre or a TMDB id. The history is read from Jellyfin as the user, stays in
  the process's memory and is written nowhere. Posters are fetched by the player (`/api/suggestions/image/…`).
- **Kept:** the lists for 12 hours, for everyone alike, also in `<data>/catalogue.json` (shown when the catalogue does
  not answer); what a watched title leads to for 12 hours per user, in memory. AIOStreams refuses an address after 30
  lists or 15 titles in five seconds, and on the desktop Gelato shares that address, so lists go four at a time, at
  most 20 in five seconds, and single titles 0.8 s apart.
- **Not out yet:** Gelato hides films without a release at home. TMDB's lists are full of them and only have the
  premiere, so films count from 90 days after it, series from 30. A title that still has no item in Jellyfin says so
  when opened and is left out for that user for a day. A title someone asked for goes from the rows at once.
- **Opening one:** `/title/<kind>/<tmdb id>` asks `GET /api/suggestions/open/…`, which searches Jellyfin for the name and
  takes the hit with that id. Neither the suggestions nor this search put anything into Jellyfin; the detail page does,
  as after a search: the title stays hidden from the lists and goes after five days unless it was played.
- **Who sees what:** with `streaming` everyone gets the catalogue, for they may play it. Without it, titles outside the
  library carry "Request", and a profile with `newTitles: none` sees the library only. So does an account with an age
  limit or blocked tags in Jellyfin: the catalogue has no ratings to hold against them.

### 2.7b A title's page without waiting

Measured on a real installation: the search for a suggested title takes 1.4 to 4.4 s, reading it for the first time 1.2 to
2.7 s (Gelato adds it and asks the add-ons for streams), the first look into a stream 3 to 4 s. Each takes some 0.05 s
the second time. So:

- **The page opens at once** with what its card showed (name, year, picture). The answer is kept in the browser for 30
  minutes, shown when the title is opened again and brought up to date behind that.
- **Pointing at a link** already asks: for a library title its details, for a suggested one only the search, once
  the mouse rests on it, one at a time.
  Catalogue hits on the search page are left alone, since reading them puts them into Jellyfin.
- **`POST /api/items/<id>/warm`** has Jellyfin look into the version "Play" would start (for a series, the next
  episode's), once someone has stayed on the page for two seconds. Nothing is played or left open, but the debrid
  service is asked for the file as it would be for playing. Streams only, two at a time, each once in ten minutes; "Play" waits
  up to four seconds for one that is running. `wait: true` answers when the look is done, after 12 s at the latest (2.8).
- **"More like this"** is `GET /api/suggestions/similar/<id>`, a question of its own: the same candidates as "Because you
  watched", from the library and outside it, kept for 12 hours per user, with the same rules on who sees what.

- **Nothing jumps when the details come** (2026-12-26). The picture behind the head has a height of its own and stays the
  same element; it used to grow with the text over it, 13 % on a phone with a long description, which looked like a
  zoom. The name (or the picture of it) is in its place from the start, with room below for the lines to come. Until the
  large picture is there, the poster the card had loaded stands in, blurred.
- **The card's picture becomes the page's, and back** (`features/shell/page-transition.ts`), with the browser's view
  transitions. A picture that can do this carries `data-title-art`, inside the link or beside it in a `data-hero`. The
  details are asked for before anything moves, and what is tapped meanwhile is the new page. Browsers without view
  transitions (Safari before 18) fade the new page in, and so does a device on which the browser needs more than 90 ms
  for its picture of the old page twice in a row; the page never waits longer than that; with reduced motion there is neither. A swipe back that the browser
  has shown already is not shown twice. An element that has a name in a transition must stay while that runs, or the
  browser cuts it short.

### 2.7c Which file is this film?

The add-ons for files that are in the debrid account already search it by title, so they also find sequels, remakes and
films with a longer name. "Play" started part 2 of a film that way (2026-12-25). AIOStreams' own title and year matching
is refused without a TMDB key, so Loge does it in two steps. Both are only for films from those add-ons. The others are
asked for the film itself and stay as they are, also when their file is in the account. For an episode the file name must
name the episode.

**1. The list** (stream expressions, `src/wire/own-files.ts`). AIOStreams knows the film's English title and year:

| The file's name | In the list |
| --- | --- |
| title, then the year or one off | as every other stream |
| another year (two or more off), or another part ("2", "II", "Part Two", "Chapter 2") without the film's year | not listed |
| the film's year somewhere else (a translation, "Harbor.German.2003", a title with a colon or accent) | last |
| one year off and nothing of the title (a translation) | last |
| anything else, above all no year, another part with the film's year, "Director's Cut" with a year of its own | last, and not at all when there is nothing else |

The last line is for Jellyfin's own apps: they start the first version, whatever it is. A number that is in the title
("Harbor 2", "Harbor 2049") is not held against a file.

**2. "Play"** (`src/player/film-match.ts`). Only here is decided what Loge's player may start by itself. It knows the
title in the user's language and the original one from Jellyfin, and AIOStreams adds the English one to the stream's text
("🔎 Found by title: Harbor", or "❔ May be another film" for the last line of the table). A file is the film when its
name is one of these titles and the year is at most one off. "1", "I", "Part One" and "Teil 1" are the film itself, and
"ä" is also "ae" or "a". Any other name with the film's year may be a translation into a third language or another film
of that year ("Harbor" found for "The Lights of Harbor"); nothing tells which, so it is not started.

Every other file stands last in the version menu, under "May be another film", and is only played when someone picks it.
When there is nothing else, the title's page says so and has no "Play".

`node scripts/smoke-streams.ts` runs both steps in the pinned AIOStreams, with made-up add-ons and titles. The stream's
text is AIOStreams' format "prism" with those two lines added, so a new AIOStreams version does not change it.

An installation gets all this with the Apply after the update. Jellyfin keeps the versions it stored until it asks
AIOStreams again, for a title at most an hour later, when someone opens it; the ones no longer listed go then, also when
none is left (tried on Jellyfin 12.2 with Gelato 0.26.27). The page then says that there is no version. With several users
a version stays in the database until each of them has opened the title, but is not shown to those who have.

### 2.7d Length, and the version to resume

A wrong file can still have the right name, so the player also compares lengths (`src/player/runtime.ts`). Jellyfin says
a stream is as long as the title until it has looked into the file, which happens when the file is first played. Until
then the length is unknown, unless the add-on puts it in the stream's text.

- **The same length** means within 10 %, and at least 3 minutes: short episodes differ by more.
- **Too short:** the version goes behind the others in its language, but only once another one is known to have the right
  length; the title's own length may be off. A longer file is mostly a longer cut and loses nothing.
- **Under 10 minutes and less than half the title:** a sample, or a clip a service plays instead of the film. A stream like
  that mostly does not play at all (2.7j). Where it does, and for a file of the user's own, Jellyfin is not told that it
  was played, or it would mark the title as watched. Longer files are always reported, because an episode's length in
  Jellyfin can be wrong. Such a file also goes behind all others, in whatever language.
- **"Resume" takes the version played last,** on every device. Jellyfin keeps the position but not the file, and with
  streams the title's id moves to another file when the list changes. So the player notes the file per user and title in
  `last-played.json` on its volume: ids, a length and a time, no names; the oldest go after 5,000, and an account's with
  the account. When the title was played somewhere else later, the version Jellyfin lists first counts, unless it may be
  another film. When a device cannot play that version's picture as it is, it takes one of the same length and language that it can play. A version
  whose length nobody knows is not taken instead: the right position counts more than sparing the server the work.
- **Several files of a film in the library** each have a position of their own (Jellyfin 12.2), and the title shows only
  the one of its main file, the one with the title's id. So "Resume" takes that file, whichever was played last. A
  second file's own position stays in Jellyfin, but Loge's player does not offer it. Streams listed next to library files
  (Gelato's mixed mode, off by default) move the title's position, as they do without a library file.
- **Another file than the last one,** because that is gone or the user picks one: the position is used when the lengths
  are the same. Otherwise the file starts at the beginning, and the player says why.
- **Switching while it plays** works the same way, and a version goes on where it was left when the user comes back to it.
  Jellyfin has one position per title and drops it for one in the first 5 %. So it is not told about the first 5 % of a
  file of another length, and a look into the wrong one costs nothing.

A file of another film that is not too short still marks the title as watched when it is played to its end.

**Marking by hand:** `POST /api/items/<id>/played` with `{ "on": true }` or `false`, for a film, an episode, a season or a
series; anything else is a 404. It changes only the account that asks, in Jellyfin itself, so its other apps see it too.
- A season or series marks each of its episodes, and `seasons[].played` in `GET /api/items/<id>` says whether that is so.
  The page asks first, because nobody can undo it: which episodes were watched before is forgotten.
- Both ways the resume point is gone, and the title leaves "Continue watching".
- It is no playback: nothing is reported to Jellyfin, whose log does not have it. But Jellyfin gives a title that was never
  played the date of the marking (seen on 12.2), so it shows in "Recently watched" and leads to suggestions. That row looks
  further back when one series fills it.
- **Apps:** a server that can do this says `"watched": true` in `GET /api/config`. An older one does not, answers 404, and its
  seasons have no `played`: there the page is as before, without the buttons.

### 2.7e Slow lines, and the quality

The player used to ask for 120 Mbit/s and find out by hanging. Now it knows the line before it starts.

**The line.** `GET /api/speed?bytes=…` (signed in, 2 MiB at most) answers with random bytes, and the app times them: 64 KB
first, more only when that was too quick to tell. A slow line is known after 200 KB, a fast one after 2.6 MB.
It happens while a title's page is open, "Play" waits 2.5 s at most, and without a number nothing is limited. The page's
pictures share the line and made 5 Mbit/s look like 1.3, so it is timed when they are through, and again when one came in
between (`timeWhenQuiet`). "Play" before that stops the pictures and times the line at once. WebKit, so every iPhone, goes
on loading them: such a number can be too small, so it counts for this film only. Every other number
stays in memory for ten minutes and goes when the device changes networks or was away for more than 30 s. A stall
measures again, for the next film too.

**The quality** is picked in the player and kept per device:

| | Asks for at most |
| --- | --- |
| Auto (default) | 70 % of the line; from 80 Mbit/s on no limit, as before |
| Original | no limit |
| 1080p · 20 and 8, 720p · 4 and 2, 480p · 1 Mbit/s | that |

Auto decides at the start. It does not change the picture in the middle of a film; a stall offers that instead. Another
quality goes on at the same place, with the same sound and subtitle.

**The version.** With a limit the order of 2.7c, clips, the language and the length stay in front. Then comes a file that is
ready: its data rate is within the limit and the device plays it as it is, the tallest first. So a small 1080p file wins
over a big 720p one. The data rate is Jellyfin's for a file on the server; for a stream it is what AIOStreams wrote into
its text, or else size and length. When no file is ready the server converts one, the one that is least work (no HDR, no
4K), and not only to the data rate but to the height that goes with it (`heightFor`): Jellyfin by itself keeps 1080p at
4 Mbit/s. "Resume" keeps to 2.7d: the file played last, unless one of the same length is ready.

**720p in the list.** AIOStreams' list is cut to 20 streams, 10 per resolution, and 1080p and 4K filled it. 720p now comes on
top: the best two, the best three of at most 4 Mbit/s and two of those in each language of the household
(`cutList` in `src/wire/aiostreams.ts`). The 20 others and their order stay as they were. An installation gets this with
the Apply after the update, and a title's versions an hour later at most (2.7c).

**One start, not two.** For a stream that Jellyfin makes (another audio track, a smaller picture, burned-in subtitles) a
player needs a header (`-1.mp4`) and the piece the film goes on with. Jellyfin has no header until it converts. Asked for
the header first, it converts from the film's beginning, and the piece makes it stop and start again at the right place.
Whatever makes the piece makes the header, too, so the browser's player asks for the piece first and for the header once
the piece has come (`hls-loader.ts`). An app that plays HLS itself should do the same: ask for the piece with the start
position in it, then open the stream. Safari on an iPhone picks its own order. The pieces are not made shorter than
Jellyfin's 6 seconds: it can only cut a copied film at a keyframe but lists pieces of equal length, so with 3 seconds and a
keyframe every 5 it would list 100 pieces where there are 60, and the film would hang near its end.

**The list is wrong, and the player believes it.** A film that is only repacked can be cut at its keyframes alone. Jellyfin
lists its pieces at equal distances all the same: the piece listed at 246 s begins at 244.1, or at 259. A player takes the
list's word for the piece it starts with, and its clock is off from then on: subtitles come early (up to 19 s were
measured), a jump lands elsewhere, and "Resume" is remembered wrongly. The pieces have the right time in them. So the
address of such a stream says where it is opened, and the player server (`hls-time.ts`) looks into the piece that has that
place and puts the list right there. Nothing more is converted for that; the player needs the piece in any case. A film
that is converted is cut where it is listed, and has no such address.

What an app that plays HLS itself has to do:

- `"url"` from `/play` has `LogeAt=<seconds>` in it when this counts, with the place from `startTicks`. Open it as it is.
- For a jump to a place that is not loaded, open the same address anew with `LogeAt` set to that place, and start there. The
  list is right for this one place only. Where it is loaded already, jump as usual.
- The list comes when the piece is there, so give it as long as a piece (60 s or more). A 504 means the same as for one.
  A 404 for the list means that a newer request took its place, or that the playback was reported as stopped.
- After the server was away, let what is loaded play out and then open the address anew where the film is. An encoder that
  starts again cuts at other places.
- A player that begins to load before the place adds `LogeLead=<seconds>` (30 at most), and the list is right from there on.
  WebKit takes 12 to 18 s. `#EXT-X-START` in the list says the place once more.
- Without `LogeAt` in the address there is nothing to do, also with an older server.

The browser's player does the same (`open-at.ts`). hls.js reads the time out of the pieces, but not when it is off by more
than a piece's length.

Each place gets a play session of its own at Jellyfin (`runs.ts`). Two encoders cut the same film at different places, and
under one session the pieces of both would lie in one folder: seconds of the film are missing where they meet. The old one
is ended. The player keeps the `playSessionId` it knows and reports with that. The names are kept by signed-in device.

**The first piece may take long.** A slow server, or one with two films at once, can need a minute until it has a piece.
Jellyfin says in `GET /Sessions` how far its encoder is in the film. While that number changes, the player server goes on
waiting for the piece, 5 minutes at most. When it has not changed for 30 s the request ends with 504, as it does when
Jellyfin does not answer at all (`whileItWorks`). Before the first picture there is no number, and a slow start looks like
a hang: those 30 s hold for it, too.

- `GET /api/items/:id/play-health` has the number as `reached` (percent; null or missing: not known), also before the
  playback was reported.
- The browser's player says "The server is preparing the film …" as long as `reached` moves and nothing of the film is
  there. Where it used to give up after a few failed requests, it asks `reached` first and tries on, 10 minutes at most
  since the first one that failed. Asking again does not make Jellyfin start over: the encoder goes on where it is.
- An app has limits of its own. It should wait 60 s or more for a piece, and look at `reached` before it gives up.

**When it hangs** the player says who is slow. The line is timed while the film waits, because an empty buffer alone does not
tell a slow line from a slow source. "Lower quality" is there when the line or the server is too slow, for a stream from
the internet too, but not for a slow source: a smaller picture is made from the same file. A server that converts slower than
the film runs gets one try with a smaller picture. After that the player says that this server cannot do more, and offers a
smaller version that is ready if there is one. Nothing restarts by itself.

**When the server is gone** (a restart, an update, a NAS that sleeps) none of that is true, so it is asked first
(`away.ts`): `/api/health/live` for Loge, `/api/health` for Jellyfin. No answer, or a proxy's 502, 503 or 504 in place of
one, is "Loge can't be reached right now". The player asks every 3 seconds and goes on by itself at the same place; a film
that was paused stays paused. Jellyfin answers some seconds before it has its films, so for a minute after it is back a
film that does not open is asked for again, unless its address says 401, 403 or 404. Only then is it one that cannot be
played.

Whoever opens the player's address meanwhile gets a small page from Caddy, "Loge is starting", which asks again every 5
seconds (`whileAway` in `src/access.ts`). Only a request for a page gets it (`Accept: text/html`); the player's own
requests and an app's get the bare status. Loge Desktop has no Caddy, so it has no such page.

### 2.7f Room for conversions

A device that cannot play a file as it is gets HLS segments: Jellyfin converts the film, or only repacks it, and writes the
result into its cache folder until the playback ends. By default it does that as fast as the source delivers and deletes
nothing meanwhile. A repacked film is as large as the file, so a disk with less room than one film ran full within minutes,
and then everything on it failed, Loge's own state too.

**Jellyfin's two switches**, both off by default, are set by Apply (`transcoding` in `src/wire/jellyfin.ts`):

| | Films on the server | Streams (HTTP) |
| --- | --- | --- |
| "Throttle transcodes": waits when it is 3 minutes ahead | yes | **no**, Jellyfin does that for files only |
| "Delete segments": what was sent more than 12 minutes ago goes | yes | yes |
| Repacking at ten times playing speed at most (comes with "Delete segments") | yes | yes |

Loge sets them once for each Jellyfin, also in an installation from before, and remembers that. Whoever switches one off in
Jellyfin afterwards keeps it off. The two times are never touched. An adopted Jellyfin is left alone.

**Streams** can still run far ahead: a whole film in a tenth of its length. So the controller looks at the disk every ten
seconds (`src/stream-space.ts`). With less than 5 GB free it stops an ffmpeg that is more than 4 minutes ahead of what was
last sent to the device; watched segments go on being deleted. When the viewer is 2 minutes away from the end of what is
there, or 6 GB are free, it ends that ffmpeg and deletes the segment it was writing. Jellyfin starts a new one by itself at
the first segment that is missing. The old one is not let go on: a source that closed the idle connection would make it
finish a segment that is too short. With room on the disk none of this happens.

- How far a device is shows in the segments' access times (Linux keeps them with `relatime`, its default). On a disk
  mounted with `noatime` nothing is held back.
- A film that is paused stays paused in front of a held conversion; Jellyfin ends it a minute after the app is gone.
- Jumping back further than 12 minutes starts a new conversion there, like jumping ahead always did. Out of a held
  conversion a jump takes up to 5 seconds longer.
- What a crash leaves behind Jellyfin deletes when the first film is converted after its next start. With less than 2 GB
  free it does not start at all, though: then the leftovers stay until there is room again.
- `loge doctor` says when there is little room. Loge Desktop has the two switches and not the watch.

### 2.7g Searching: suggestions and the last searches

The search itself (`GET /api/search`, and Seerr's) asks every service there is and takes seconds. So it no longer runs at
every pause in typing, but for a text somebody has settled on: Enter, "Search for …", one of the last searches, or the list
of suggestions closed. While they type there are two small questions (`src/player/routes/search.ts`):

| `GET /api/search/suggest?q=…` | Asked | Answered from |
| --- | --- | --- |
| `&from=library` | 0.1 s after a letter | the names in the player's memory (`library-titles.ts`): Jellyfin hears nothing |
| `&from=catalog` | 0.4 s after the last letter | the popular titles that are here already, and from three letters on the add-on's TMDB search (with `streaming`) or Seerr's |

Both answer `{ items, pending }` with at most five titles, shaped like those of the start page; `pending` means ask again in
a moment. A newer question ends the older one, all the way to the service behind it.

- **What fits** (`title-match.ts`): case, accents and punctuation do not count, and "ü" is also "ue" or "u". The beginning of
  a name comes before a later word, that before the middle of a word. The original title counts, too. The page uses the same
  rule to keep the rows that still fit until the next answer is there.
- **Who sees what:** the names are read per user with that user's own token, for a minute, and in no case used for longer
  than five, which is also how long "may see it" counts for playing. For the catalogue the rules of the start page hold
  (2.7a): nothing for an account with an age limit or blocked tags, or a profile that may not ask for titles.
- **Sparing the add-ons:** what a search found is kept for ten minutes for everybody, in memory only. Typing gets twelve of
  the lists that go out in five seconds (2.7a) and never waits in line; when there is no room the answer says `pending`.
- **The page:** a combobox with a list. The focus stays in the field; ↑ ↓ go through the rows, Enter takes one, Escape or a
  remote's Back closes. The catalogue's rows come below the library's and never before them, so nothing moves under a
  finger. With the list closed the arrows go on to the last searches and the results. A title opens at once; one that can only
  be asked for puts its name into the field, and the results have "Request".

**The last searches** are shown while the field is empty: `GET /api/search/history` → `{ searches: [{ id, q }] }`, last first;
`POST` `{ q }` adds one, `DELETE …/history/<id>` takes one out, `DELETE …/history` all. All four answer with the list.

- **Only what was used:** a search somebody confirmed, one whose result they opened or asked for, or the title of a
  suggestion they took. Not what they typed on the way.
- **On the server, with the account** (`search-history.ts`, `<data>/search-history.json`, 0600), not on the device. A list in
  the browser would have to be hidden from the next person there and would be missing on the phone. This one needs a session,
  so after signing out nobody gets it. The other side: the words are readable for whoever administers the server's
  disk. Ten for each account, for 180 days or until the account is deleted; never logged, sent to nobody.
- **Nor left in the browser:** the text is not in the address any more (a browser lists those), but in the entry's state,
  with the user it belongs to: Back finds it again, another account does not. An address with `?q=` still works. The
  field has the browser's own memory switched off.
- **Apps:** an older server answers 404 to all of this. The page then has no suggestions and no last searches, and searches
  as before. An older app never asks.

### 2.7h A person's page

A card under "Cast & crew" leads to `/person/<id>` (`src/player/people.ts`), also for a title outside the library, whose
page has its cast from Jellyfin as well. Two questions, so that the library does not wait for the rest:

- **`GET /api/people/<id>`:** photo, dates, birthplace and biography, as far as Jellyfin has them, and the titles of the
  library, the newest first. All of it is asked as the user, so age limits, tags and libraries that are not shared hold.
  Guests are only named by the episode; their series is in the list too.
- **`GET /api/people/<id>/more`:** other titles, only for who may play or ask for them (2.7a, "Who sees what"). With
  `streaming` from Gelato, by popularity; it names no roles. Without it from Seerr (`combined_credits`), by the number
  of votes, with "Request". What Seerr calls available but the library does not credit to the person is read title by
  title as the user: Jellyfin's `Ids` filter ignores which libraries are shared.
- **Appearances** as themselves, talk shows, news and reality come last in the library and are left out of the rest.
- **Older servers** lack `people` in `GET /api/config`; an app then shows the cards without a link.
- **Back** returns to the same place, with the focus on the card that led there, for a television's remote.

Jellyfin tells people apart by name only: two with the same name share one page.

### 2.7i Watch history

"Ben watched Sintel yesterday at 6 PM": a page behind "All" on "Recently watched" and in the user menu, newest first, by
day in the device's time zone.

**What Jellyfin has.** For each person and title only the last time, and marking a title as watched sets that date, too. Its
activity log has the start and the end of every playback in every app, but only administrators may read it, it says nothing
about the position, and it is emptied after 30 days. So the player keeps a list of its own (`src/player/history.ts`,
`history.json` in its data volume; an update keeps it), from two sources that tell the same playbacks:

- the player's own reports (`/api/items/<id>/progress`, from the browser and Loge's apps), at once. One about a film that
  another account opened (`src/player/openers.ts`: somebody else has signed in from another tab since) counts for nobody,
  neither here nor in Jellyfin; its "stop" still ends the encoder. What an app brings from the way (`at`) is its own;
- the job `watch-history` (`src/wire/history.ts`), which reads Jellyfin's log every 5 minutes with the controller's key. That
  adds Jellyfin's other apps, and whatever the player missed.

| | |
| --- | --- |
| Who sees what | Administrators the whole household, or one person of it. Everybody else their own. `GET /api/history` decides that, not the page: `?user=` of somebody else is a 403 |
| What counts | Films and episodes from 2 minutes on. A pause of up to 3 hours is the same entry; what was watched to the end begins a new one |
| How long | A year, at most 20,000 entries for the household. An account that is deleted takes its entries with it, and so go the versions it played last, its searches, its signed-in devices and its downloads. Only an account that two lists in a row do not have is gone, as one may be made while a list is on its way, and an empty or missing list says nothing |
| Deleting | `DELETE /api/history`, for everybody and only one's own. What began before that does not come back from Jellyfin's log |
| Names and covers | The name is kept, for a title that is gone later. Cover and link are looked up with the rights of who asks |

**What it does not know, it says.** On its first run the job also takes over what Jellyfin only knows as watched: with its
day and "Time not known", because the date may be that of marking it. How far somebody got in another app is known for the
last playback of a title only. An app that vanished without a "stop" ended when Jellyfin last heard of it.

- Deleting leaves Jellyfin's own data alone: its log, "watched" and the resume positions. If the player's data volume is
  lost, the list is filled again from there, for people who had deleted theirs as well.
- `"history": true` in `GET /api/config` says that a server has it. For an app nothing changes: its reports count as they
  are. A playback without a `start` report comes from Jellyfin's log, up to 5 minutes later.
- `silent` playbacks are in neither source and not in the history.

### 2.7j What a debrid service does not have yet

A version the debrid service does not have comes as a clip of a few seconds ("not available, try again in a few minutes"),
with a normal answer and as a normal film file. Asking for it is what makes the service fetch the film, which takes minutes
or hours, and nobody says how far it is. Loge neither plays nor keeps such a clip (`src/player/clips.ts`).

**What counts as one:** a stream under 10 minutes and less than half as long as the title; an episode has to be under 2
minutes, because Jellyfin often has a wrong length for those and a short cartoon must still play. Without a length of the
title nothing is refused. A longer cut, a shorter one and a file of the user's own always play and load. Next to such a
file a stream is known by its path: Gelato writes `/stub` in place of the address.

**Jellyfin keeps what it saw first.** Gelato looks into a stream once and stores the length, so Jellyfin says "8 seconds"
when the film has long been there, and the other way round when the service has thrown it away (tried with 12.2 and Gelato
0.26.27). So before the player refuses a version it asks its source for one byte, which tells how big the file is now:

- far more than the clip has: the film is there. Jellyfin has to forget the clip, which takes an administrator's rights the
  player does not have. The controller does it: it keeps a question open at `GET /internal/clips`, deletes the stream's row
  as Gelato's own (never the title, never a file; favourites and the resume point stay) and has the title's streams
  asked for anew. The same version then plays, about a second later. It may have a new id by then, because AIOStreams
  encrypts part of the address anew each time: it is found again by its name (`sameFile`), and the answer's
  `mediaSourceId` is the one to use from there on. When the controller does not answer, the version stays "not ready".
- as little as before: `422 version-unavailable` with the detail `not-ready`. Everybody can ask again at any time.

**The stream's name** says "⚡Ready" or "❌ Not Ready", as AIOStreams knew it when Jellyfin last asked, up to an hour ago
(`ready` of a version). A version that is not ready stands behind the others in its language and says so in the menu. It
does not decide by itself: a film Jellyfin remembers behind that name is only refused when the byte says it is gone.

**In the player:** "Play" goes on to the next version by itself. One that was picked by hand is not swapped without a word:
the page says that the service is still fetching it and offers the other versions. When a clip still gets through because
Jellyfin remembers a film there, the web player sees its length when it opens the file, stops and says the same, and
Jellyfin is not told that anything was played. In a stream the server converts it cannot see that.

**Downloads wait for it** (`#look` in `src/player/downloads.ts`, `src/player/download-look.ts`). The queue looks again after 1,
2, 4, 8, 15 and 30 minutes, then every 30. Every look makes the service do something, and some allow only 60 such requests
an hour, so there is one at a time and two minutes between any two, however many downloads wait. When the film is there,
the download gets its tracks, its size and maybe a new id, and takes its place in the queue; an original is `ready` right
away. It takes no room until then; when there is none left on arrival, it fails with `storage`. After two days it fails with
`given-up`. It can be called off at any time, and the wait ends with the last device that wants it.
After a restart it goes on with the next request of its user, like every download, because the look is made as them. One that turns out to be a clip only while it is converted, or when the file is
finished, goes back to waiting too, and the two days count from the first time.

### 2.7k The library without waiting

Most of the wait was not Loge's. Jellyfin sorts all titles again for every page of a list, so each order takes longer the
bigger the library is. A cover asked for the first time has to be made smaller first: for one screen of them that takes about
ten times as long as the list. And a phone needs a while to draw sixty cards. So:

- **Ahead of time** (`player/src/features/library/ahead.ts`): once the start page and the pictures on the screen are there,
  the first page of "Films" and of "Series" and the covers of their first screen, with low priority, one list after the
  other, two covers at a time. On an open list the first page of the other orders follows, then their covers. Leaving
  the page ends it, so a film has the line and the server to itself. When such a request learns that the session is
  over, the page stays: the next step of whoever uses it leads to the sign-in page, and from there to where they wanted.
- **Holding back** (`thrift.ts`): nothing with "save data" or on 2G; the lists without covers on 3G, on mobile data, on a line
  timed below 4 Mbit/s (2.7e), or when a list itself took over a second.
- **Making way** for a film Jellyfin is converting: a list then says `"busy": true`, and its covers wait until somebody opens
  it. A cover that is new to Jellyfin takes the processor the film needs. The player knows of the films that it plays
  itself (2.4.6), not of those in Jellyfin's other apps.
- **Another order** leaves the list on the screen until the next one is there; the button turns at once. The order is in the
  address (`/films?sort=name`), so going back finds it, and the place in the list with it.
- **A list that was kept** is shown at once and asked for again behind that if it is older than five seconds. One of more than
  five minutes ago holds its place with empty cards until the server has confirmed it: a title may be gone, or above an age
  limit by now. It is kept for four hours, for the way back from a long film.
- **Whose it is**: the account's id is part of every list's key, and a list never stands in for another account's. When a
  different account has signed in from another tab, everything the last one was shown is forgotten.
- **Covers** are asked for in the size a phone shows them (360 instead of 480 pixels wide), and the first cards are drawn
  before the ones below the screen.

### 2.7l When a film is over

A film leads back to its page, an episode to the next one (`player/src/features/player/ending.ts`, `up-next.tsx`):

- **The next episode** comes from `GET /api/series/<id>/next?episode=<id>`, `{"next": …}` with the same fields as an episode in
  the season's list, `null` after the last one. It goes on into the next season. Left out are specials between two episodes,
  what is missing or not out yet, and the same episode as another file. After a special comes the next special. The player
  asks a minute before the end, and every five seconds from then on while the server is away.
- The card says which one it is and starts it after ten seconds, unless somebody cancels. After the last episode the player
  goes to the series.
- Back never leads into the film that is over.
- **What ends** may not be the title: after a clip that a debrid service sent (2.7j) the player goes to the page of the film or
  the episode, where another version can be picked. A file that breaks off before 90 % of its length stays on the screen.

**A converted film often does not say that it is over.** Jellyfin lists the pieces of a stream by the length of the file. Two
things go wrong at the end (Jellyfin 12.2):

- One track is shorter than the file, the sound mostly. The last pieces have only a picture, and the browser waits for the
  sound for good.
- The encoder is done before the list is, because the picture ends some frames before the file does. Asked for the piece it
  never made, Jellyfin starts the encoder again and sends the last seconds once more, as if they came after the end.

So a stream is over at the end of its list, when its last piece has come and the film stands still for 3 seconds, or when it
stands still for 15 seconds within the last 5. The player says nothing about a slow line or server there.

### 2.7m With nothing but arrows

A television's remote has arrows, OK and Back. They lead from the profiles to the film (`player/src/features/shell/arrow-keys.ts`,
installed once for every page; the film has its own keys, and the search keeps what it does in its field and list):

- **From tile to tile.** ↑ ↓ go to the nearest row, however short, and there to the nearest column; ← → stay in the row. Above
  the page is the bar, entered at the link to the page one is on. On the way down from there one comes back to where one was.
- **What the arrows pass by:** a card's small round buttons (`data-arrows="skip"`), which the title's page has as well, and a row's
  "All" (`data-arrows="aside"`), which comes after the row's last card. Tab goes to all of them. An arrow does not open a menu whose
  button it only passes; Enter does.
- **Something always has the focus.** A page says where it begins (`data-start`): the first profile, "Resume" or "Play", the first
  poster, "Try again" when the library is away. Without anything in it (`data-empty`) it is the page's link in the bar. When a page
  opens the focus goes there as soon as it is drawn, and stays with somebody who has moved on by then. A button that is off while
  it saves gets it back.
- **Back** (the browser's, or the button on the page) returns to the very link that led away, also when others lead to the same page.
- **Only for who steers.** That is a television, known by its browser's name, and everybody whose last move was with an arrow.
  After a mouse, a finger or Tab a page opens as ever, with the focus on `<main>` for a screen reader. In any browser
  the first arrow begins. Where nothing lies in that direction ↑ ↓ scroll the page.
- **No double steps.** Some televisions' browsers move the focus by themselves. They leave a key alone that a page has used,
  so each one that did something here ends here (`preventDefault`). Tested with Chromium's own arrow navigation, on no real television.
- **Fields** keep their keys. On a television ↑ ↓ lead out of a field of one line: there is no Tab.

### 2.7n When something does not load

A page says what is missing and has one button, "Try again" (`Failed` in `player/src/ui/empty-state.tsx`): the start page, the
lists, a title and its episodes, the search and the history. They ask again by themselves too (`player/src/lib/use-failure.ts`):
after 5, 10, 20 and 40 seconds, then once a minute, and not while nobody looks at the page. The message stays while they ask and
goes once the server has answered. An answer that does not change (a 4xx, such as a title that is gone) is not asked for again.

### 2.8 Language and text

- **Audio and subtitles** follow `presets.language.prefer`, sent with the settings: the first listed language a version
  has wins. Subtitles: none when the chosen audio is one of the listed languages, otherwise the first listed language
  that has a text track. The "German-made film" guess goes.
- **"original"** means the title's own language as Jellyfin names it (`OriginalLanguage`, from version 12 on). It names
  it for films and series, so for an episode the server asks for the series. Where Jellyfin is older or knows none, or the
  library's files are only dubbed, it is the language of the file's default track, or of the first one when none is
  flagged. `DefaultAudioStreamIndex` never decides: that is the track this user picked last.
- **Jellyfin's own apps** know nothing of the preset, so Apply puts its first language into the accounts Loge made: its
  own user and the profiles (`src/wire/audio-language.ts`). It becomes the preferred audio and subtitle language, and
  "Play default audio track regardless of language" goes off, because with it Jellyfin does not look at languages. With
  "original" first nothing is set, or Jellyfin's defaults come back. What somebody chose in Jellyfin stays from then on,
  and an account Loge did not make is never touched. Jellyfin knows one language only, not the whole list.
- **Before the start** a title's page shows beside "Play" the audio and the subtitles it starts with, and lets both be
  picked. "Play" asks for them right away, so nothing is switched afterwards; so do "Resume", the start page and the next
  episode. Switching the audio of a running film takes seconds, because the server has to begin a new stream.
  - A pick counts for this film or this series on this device (`features/player/title-choice.ts`, the 300 newest).
    The household's list and the device's own language in the user menu stay as they are. It is a language, not a track
    number: the next episode and another version have other numbers. Where a file lacks it, the rules above decide.
  - Picking what would start anyway forgets the pick. A switch in the running film counts as a pick, too, unless its
    language would not lead to the same track again (a commentary, the second track of a language).
  - Languages that only another version has are listed with that version, and picking one takes it. It also wins over the
    version watched last (2.7d), one of the same length first. Whoever then takes a version of a film without that
    language gives the pick up.
  - A download does not follow the pick: its dialog has a choice of its own.
  - **A stream nobody has opened** does not say what it has. The page then says where the languages come from: from the
    stream's name, or only as wishes from the household's list. The look ahead of "Play" (2.7b) settles it: the page
    sends `wait: true`, gets its answer once Jellyfin has looked, and reads the title again. "Play" does not wait for
    that longer than before, and asks once instead of twice afterwards. When the look puts another stream first, that one
    is looked into as well, but no third.
  - The picker only shows where the watch page says that it starts this way (`staticData.startsAsPicked`), because Loge's
    apps have a watch page of their own. `features/player/start-tracks.ts` has all it takes.
- **Words** move out of the server. It answers with codes and data (`origin: "local"`, `height: 1080`); the SPA owns
  every sentence, in one catalogue file with English text. English and German ship (D9).
- **Dates and numbers** use the browser's locale.
- **About** explains from the features that are on ("Streams are found through your add-ons and played through your
  debrid account"), and names no service the user did not set up.

### 2.9 Repo layout, build and tests

- `src/player/`: the server (`server.ts`, `settings.ts`, `session/`, `jellyfin.ts`, `jellyfin-map.ts`, `seerr.ts`,
  `routes/`, `contracts/`, `device-profile.ts`, `media-paths.ts`). Plain TypeScript that Node can strip: no parameter
  properties, no enums.
- `player/`: the SPA, a second Vite root next to `web/` (`player/src`, `player/vite.config.ts`, `player/dist`). It
  imports the contracts and the device profile from `src/player/` by path, as the panel imports `src/plugins/meta.ts`.
- `src/main.ts` gets the command `player`. The Dockerfile builds `player/dist` in the `web` stage and copies it.
- New packages, all bundled into the SPA (devDependencies): `@base-ui/react`, `lucide-react`, `zustand`, `hls.js`,
  `tailwind-merge`, `vite-plugin-pwa`, `workbox-window`, the two Geist font packages.
- CSS prefix `dm-` becomes `lg-`. Tokens stay "Kino".
- Tests: the unit tests come along where their code does (sealing, cookies, rate limits, client IP, mapping, version
  choice, language, stall diagnosis, API client), rewritten for fakes in Loge's style instead of MSW, with invented
  titles. `scripts/smoke.sh` gets a player section in each part. Browser checks run in headless Chromium,
  as for the panel.

### 2.10 What a household member can and cannot reach

- With a player session: their own Jellyfin view (through the player's routes and `/jf/`), their own Seerr requests.
- Not: the panel, the *arr apps, other users' data, Seerr's settings, any API key.
- A Jellyfin administrator sees one thing of the others here: what they have watched (2.7i). Members see only their own.
- The Jellyfin token is inside HLS addresses while a film plays, and every user knows their own password anyway, so a
  user can always talk to Jellyfin directly on its own port. The player adds no access they did not have.
- To record for the security page (B2.5): what Jellyfin gives a non-admin user in `MediaSources[].Path` for a stream
  item (a debrid link, or an AIOStreams address with its credentials). The player never passes it on, but Jellyfin
  itself might. The spike checked it (0.2, row 6).

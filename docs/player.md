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
  CIDR ranges or names) and `player.cookies: always` in `loge.yaml` tell the player about the user's own proxy. The
  device id is the one sealed in the session.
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
  without a Seerr user is the setting `player.newRequesters` (`import`, the default; `auto`; `admin`), in `loge.yaml`
  for now; its control in the panel comes later.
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
the pass-through with a real library; Tailscale Serve; own domain; existing proxy; an update from 0.2.x (no other
container recreated, Jellyfin keeps tailnet 443); Safari/iOS native HLS and Android; then `defaultOn: true`.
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
  access mode "existing proxy" the socket address counts.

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
{ "ok": true, "configured": true, "jellyfin": true, "seerr": null, "release": "0.3.0", "apiVersion": 1, "minClientApi": 1, "serverId": "9f2c…" }
```

The same body comes with status 503 when something behind the player is down. `apiVersion` is what the server speaks,
`minClientApi` the oldest an app may have been built for. An app built for less has to ask for an update of itself.
Without `minClientApi` the server is older than this contract and has no sign-in for apps: the app asks for an update of
the server. New optional fields do not raise either number; an app ignores fields it does not know.

`serverId` is a random name for the installation, the same under its address at home, on the tailnet and on an own
domain (null before the first Apply). After a change of network the app asks for it before it sends its token to an
address on the local network, where another device may answer in a network that is not home. That guards against a
mix-up, not against somebody who copies the name; only HTTPS does. It changes when the session secret does, which signs
everybody out anyway.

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

No cookie is set. The app keeps the token in the system's key store. These two requests must carry neither `Origin` nor
`Sec-Fetch-Site`: that is how the player tells an app from a web page, which it holds to its own origin (D7). A token sent
along counts for nothing here.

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
- after 180 days without use, or when the same person signs in on a 31st device (the one unused for longest goes).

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
with any mDNS service. So the app must never send a saved token to an address only because it was announced: only when
the `serverId` is the one the token belongs to, and even then the first sign-in at a new address is the user's decision.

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
  "suggestedSubtitle": 3
}
```

`maxBitrate: null` is the file as it is, with all its tracks. The others are steps of 2.7e, the smallest one of
each picture (1080p · 8, 720p · 2, 480p · 1 Mbit/s), as far as they are smaller than the file. `bytes` is an upper limit where `exact` is false: quiet films
come out smaller. `audioIndex` is what the household's languages lead to (2.8); null is the file's own default.

**A download has no subtitles unless somebody asks for them** (decided on 2026-12-25): the page has a box "With subtitles",
which is off. Only when it is ticked does the choice appear, and `suggestedSubtitle` is what it starts with: the
household's first language that the file has, else its first subtitle; null when there is none, and then there is no box.
There is none for the original either, which has all its tracks. Until then the server does not touch a subtitle, also not
to answer this question.

**2. Ask for it.**

```
POST /api/downloads
{ "itemId": "…", "mediaSourceId": "…", "maxBitrate": 1000000, "audioIndex": 2 }
```

With subtitles there is `"subtitleIndex": 3` too, and maybe `"burnIn": true`; left out it is -1, none. The answer is the
download as in step 3. Asking for the same again gives the one that is there; if it had failed, it starts anew. A text subtitle comes as a file of its own (`subtitleUrl`), which the app shows itself. With `burnIn: true` it becomes
part of the picture; that is what the web player asks for, and what always happens to an image subtitle (`isText: false`).
With `maxBitrate: null` nothing is burnt in, and `audioIndex` changes nothing.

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
  "url": null, "subtitleUrl": null, "createdAt": 1766650000000, "expiresAt": null
}
```

| `state` | |
|---|---|
| `queued` | not started or interrupted; `waiting` says for what: `queue` (others are first), `playback` (somebody is watching, see below), `sign-in` (the server was restarted: it goes on with the next request of this user), `retry` (Jellyfin or the source does not answer; tried again by itself) |
| `converting` | `progress` 0 to 1, `secondsLeft` once it can be told |
| `ready` | `url` is there, `bytes` is exact |
| `failed` | `error`: `source` (this version cannot be converted), `storage` (the server's disk is full), `gone` (the title is no longer there for this user) |

An original has nothing to wait for and is `ready` at once.

**4. Load it.** `GET <url>` answers with the whole file, or with `Range` with a part of it, and has a `Content-Length` and an
`ETag`. When the line breaks, the app goes on with `Range: bytes=<what it has>-` and `If-Range: <ETag>`: 206 is the rest, 200
is another file, which starts from the beginning. `url` and `subtitleUrl` carry a ticket of their own kind, so an app hands
them to the phone's download service as they are. It opens this one download and nothing else, does not run out while the
download exists and the device is signed in, and is still the same after a restart of the server. Only one request with the
app's token has to come first then; until it does, the answer is 401. The app that gets one asks `GET /api/downloads/<id>` and
tries again. The address without a ticket, `/api/downloads/<id>/file` (and `/subtitle.vtt`), with the app's token works as well.
What 401 and 403 mean is in 2.4.1, step 4: a profile without a real password loads at home only.

**5. Done.** `DELETE /api/downloads/<id>` (`{}` as the body) once the file is safe on the device. That makes room on the server.
It also calls off one that is not ready. The file on the device is the app's, and plays without asking anybody: a
sign-out or a title that is taken away does not reach it. What was watched on the way can be reported afterwards with
`POST /api/items/<id>/progress`, `"event": "stop"`, any `playSessionId` and `"at"`, the time it was watched (ms). When the
title was played somewhere else after that, the report is dropped, and the answer is the same.

| Status, `error` | `detail` | |
|---|---|---|
| 403 `forbidden` | `downloads` | this account may not download (Jellyfin's "Allow media downloads"), or not convert |
| 404 `not-found` | | no such title or download for this user; somebody else's looks the same |
| 422 `version-unavailable` | | the version does not open right now |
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
- **Room.** Downloads have a volume of their own, `loge-player-cache`, which no update and no backup copies. They take at most
  `player.downloadsGb` in `loge.yaml` (20; 0 switches downloads off), reckoned with the full size before anything
  starts, and 5 GB of the disk stay free, also while it runs. Jellyfin's own pieces are thrown away after every
  gigabyte. When room is needed, files that were loaded completely go first.
- **Cleaning up.** A ready file goes 24 hours after it was loaded to its end, otherwise 3 days after its last use; loading
  it slowly is use. One that failed goes after a day, one whose user never came back after 7 days, one that was called off at
  once, and whatever else lies in the folder with the next start.
- **Online sources** take the same way as when they play, and need the source the whole time.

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
    "release": "0.3.0",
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
  summary: "Loge's own app for films, series and requests, in any browser",
  defaultOn: true,                       // false until part 3 is done
  content: ["movies", "series", "anime"],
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
  up to four seconds for one that is running.
- **"More like this"** is `GET /api/suggestions/similar/<id>`, a question of its own: the same candidates as "Because you
  watched", from the library and outside it, kept for 12 hours per user, with the same rules on who sees what.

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
- **Under 10 minutes and less than half the title:** a sample, or a clip a service plays instead of the film. Jellyfin is
  not told that it was played, or it would mark the title as watched. Longer files are always reported, because an
  episode's length in Jellyfin can be wrong. Such a file also goes behind all others, in whatever language.
- **"Resume" takes the version played last,** on every device. Jellyfin keeps the position but not the file, and with
  streams the title's id moves to another file when the list changes. So the player notes the file per user and title in
  `last-played.json` on its volume: ids, a length and a time, no names; the oldest go after 5,000. When the title was
  played somewhere else later, the version Jellyfin lists first counts, unless it may be another film. When a device
  cannot play that version's picture as it is, it takes one of the same length and language that it can play. A version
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

### 2.7e Slow lines, and the quality

The player used to ask for 120 Mbit/s and find out by hanging. Now it knows the line before it starts.

**The line.** `GET /api/speed?bytes=…` (signed in, 2 MiB at most) answers with random bytes, and the app times them: 64 KB
first, more only when that was too quick to tell. A slow line is known after the first answer, a fast one after 2.6 MB.
It happens while a title's page is open, "Play" waits 2.5 s at most, and without a number nothing is limited. The number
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

**When it hangs** the player says who is slow. The line is timed while the film waits, because an empty buffer alone does not
tell a slow line from a slow source. "Lower quality" is there when the line or the server is too slow, for a stream from
the internet too, but not for a slow source: a smaller picture is made from the same file. A server that converts slower than
the film runs gets one try with a smaller picture. After that the player says that this server cannot do more, and offers a
smaller version that is ready if there is one. Nothing restarts by itself.

### 2.8 Language and text

- **Audio and subtitles** follow `presets.language.prefer`, sent with the settings: the first listed language a version
  has wins; "original" means the title's own language as Jellyfin reports it. Subtitles: none when the chosen audio is
  one of the listed languages, otherwise the first listed language that has a text track. The "German-made film" guess
  goes.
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
- The Jellyfin token is inside HLS addresses while a film plays, and every user knows their own password anyway, so a
  user can always talk to Jellyfin directly on its own port. The player adds no access they did not have.
- To record for the security page (B2.5): what Jellyfin gives a non-admin user in `MediaSources[].Path` for a stream
  item (a debrid link, or an AIOStreams address with its credentials). The player never passes it on, but Jellyfin
  itself might. The spike checked it (0.2, row 6).

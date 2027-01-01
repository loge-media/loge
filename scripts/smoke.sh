#!/usr/bin/env bash
# End-to-end smoke test: the built image against a real Docker daemon. The unit tests fake Docker; this is the one place
# where apply, the run lock, the helper cleanup, doctor, export/import and the Tailscale helper (against a fake tailscaled,
# scripts/fake-tailscaled.ts) meet the real thing. CI runs it (job "smoke").
#
#   scripts/smoke.sh [IMAGE]        default image: loge:smoke (docker build -t loge:smoke .)
#
# It sets up Jellyfin (plugin core), at the end also Radarr and Prowlarr behind Caddy (UX4: the Loge session in front,
# their own login on behind it and the panel signing the browser in),
# publishes ports 8096, 7878, 9696 (Caddy) and 127.0.0.1:18080 (panel) and needs about 4 GB for images. It removes every
# Loge container and volume it finds at the end, so it refuses to start on a host that already runs Loge.
# Last, a stack that is not Loge's (Jellyfin, Sonarr, Radarr under odd names, ports 18096 and 17878, network "homelab") is
# adopted: Loge must create none of them again, never restart them, and change nothing on a second run. Then that stack
# gets a Seerr and a Bazarr of its own (ports 15055 and 16767) and these are adopted too (UX5.1): Loge stops its own Seerr,
# runs no container at all, and adds to theirs only the Sonarr server and connection that were missing.
set -euo pipefail

IMAGE="${1:-loge:smoke}"
DATA="loge-smoke-data"
ROOT="${LOGE_SMOKE_ROOT:-/srv/loge-smoke}" # host folder for the media; Docker creates it, no sudo needed
SOCK="/var/run/docker.sock"
HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="$(mktemp -d)"
VERSIONS="$(dirname "$0")/../versions.json"
FOREIGN=(media-box tv-thing films wishes subs) # the user's own containers in the adoption part
OUT="$WORK/last-output"
EXTRA=()
CLEAN=0
N=0

say() { printf '\n=== %s\n' "$*"; }
pass() {
  N=$((N + 1))
  printf 'ok %d - %s\n' "$N" "$*"
}
fail() {
  printf '\nFAILED: %s\n' "$*" >&2
  docker ps -a --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Networks}}\t{{.Ports}}' >&2 || true
  docker logs --tail 40 loge-jellyfin >&2 2>&1 || true
  docker logs --tail 20 loge-caddy >&2 2>&1 || true
  docker logs --tail 20 loge-player >&2 2>&1 || true
  docker logs --tail 20 loge-smoke-panel 2>&1 | grep -v 'Setup token' >&2 || true
  docker logs --tail 20 loge-seerr >&2 2>&1 || true
  docker logs --tail 20 wishes >&2 2>&1 || true
  docker logs --tail 20 subs >&2 2>&1 || true
  exit 1
}

# loge <command...>: one run of the image, as the README shows it. Extra docker options go into EXTRA.
loge() { docker run --rm "${EXTRA[@]}" -v "$SOCK:$SOCK" -v "$DATA:/data" "$IMAGE" "$@"; }
# A shell with the data volume, to look at files in it.
indata() { docker run --rm -i -v "$DATA:/data" --entrypoint sh "$IMAGE" -c "$1"; }
# The names of the tables in panel.db: the same before and after a move.
panel_tables() {
  docker run --rm -v "$DATA:/data" --entrypoint node "$IMAGE" --disable-warning=ExperimentalWarning -e '
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync("/data/panel.db", { readOnly: true });
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type = ? ORDER BY name").all("table");
    console.log(names.map((r) => r.name).join(","));'
}

# expect <exit code> <what> <command...>: run it, show its output, compare the exit code. The output stays in $OUT.
# A panel that is running does its jobs, too (src/jobs.ts); a run that meets one of them is tried again.
expect() {
  local want="$1" what="$2" got try
  shift 2
  for try in $(seq 30); do
    got=0
    "$@" >"$OUT" 2>&1 || got=$?
    if [ "$got" != 3 ] || [ "$want" = 3 ] || [ "$try" = 30 ] || ! grep -q '^job .* is running since' "$OUT"; then break; fi
    sleep 2
  done
  cat "$OUT"
  [ "$got" = "$want" ] || fail "$what: exit code $got, expected $want"
  pass "$what (exit $got)"
}
# said <text> <what>: the last output must contain the text.
said() { grep -qF -- "$1" "$OUT" && pass "$2" || fail "$2: the output does not say \"$1\""; }

managed() { docker ps -aq --filter label=loge.managed=true; }
forget_services() {
  local ids vols
  ids="$(managed)"
  [ -z "$ids" ] || docker rm -f -v $ids >/dev/null
  vols="$(docker volume ls -q --filter label=loge.managed=true)"
  [ -z "$vols" ] || docker volume rm $vols >/dev/null
  docker network rm loge >/dev/null 2>&1 || true
}
cleanup() {
  local code=$?
  if [ "$CLEAN" = 1 ]; then
    docker rm -f loge-helper-smoke loge-smoke-panel loge-smoke-tailscaled loge-smoke-holder >/dev/null 2>&1 || true
    docker rm -f -v "${FOREIGN[@]}" >/dev/null 2>&1 || true
    docker network rm homelab >/dev/null 2>&1 || true
    forget_services || true
    docker volume rm "$DATA" >/dev/null 2>&1 || true
    # files in the media folder and the export belong to root or uid 1000
    docker run --rm -v "$ROOT:/x" -v "$WORK:/w" --entrypoint sh "$IMAGE" -c 'rm -rf /x/* /w/*' >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK" 2>/dev/null || true
  exit "$code"
}
trap cleanup EXIT

# Jellyfin on its host port (default 8096) accepts the login Loge gave the services (or the password given as second
# argument): prints the HTTP status.
jellyfin_login() {
  local pw
  pw="${2:-$(indata 'cat /data/secrets/services.pass')}"
  curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:${1:-8096}/Users/AuthenticateByName" \
    -H 'Content-Type: application/json' \
    -H 'Authorization: MediaBrowser Client="Loge smoke", Device="ci", DeviceId="loge-smoke", Version="1"' \
    -d "$(jq -n --arg pw "$pw" '{Username: "admin", Pw: $pw}')"
}

# config <access line>: loge.yaml for the smoke test (Jellyfin only), with this access section.
config() {
  indata 'cat > /data/loge.yaml' <<EOF
version: 1
storage: { media: $ROOT/media, downloads: $ROOT/media/downloads }
mode: download
plugins: [core]
admin: { user: admin }
$1
EOF
}

# ------------------------------------------------------------------ start

docker image inspect "$IMAGE" >/dev/null 2>&1 || fail "no image $IMAGE; build it first: docker build -t $IMAGE ."
if [ -n "$(managed)" ] || docker volume inspect "$DATA" >/dev/null 2>&1 ||
  docker inspect "${FOREIGN[@]}" >/dev/null 2>&1 || docker network inspect homelab >/dev/null 2>&1; then
  printf 'This host already has Loge containers (or a volume %s). The smoke test removes them at the end, so it does not start here.\n' "$DATA" >&2
  exit 2
fi
CLEAN=1

say "loge.yaml: Jellyfin only, local storage in $ROOT"
config ""
pass "config written to the data volume"

# ------------------------------------------------------------------ licences

# looked at in the finished image, by the check that its build also runs (scripts/licences/image.ts)
say "the licences of everything in the image"
docker run --rm -v "$HERE:/build/scripts:ro" --entrypoint node "$IMAGE" /build/scripts/licences/image.ts check >"$OUT" 2>&1 ||
  { cat "$OUT"; fail "the image lacks a licence or notice"; }
cat "$OUT"
pass "Loge's licence, and those of every Debian and npm package and of both web apps, are in the image"

# ------------------------------------------------------------------ first apply, and the run lock

say "a preview before the first apply"
expect 0 "apply --dry-run on an empty host" loge apply --dry-run
grep -qE '^jellyfin +create ' "$OUT" || fail "the preview does not say that Jellyfin would be created"
[ -z "$(managed)" ] || fail "the preview made a container"
indata 'test ! -e /data/run.lock && test ! -e /data/state.json && test ! -e /data/secrets/services.pass' || fail "the preview wrote to /data"
pass "the preview made no container and wrote nothing"

say "first apply (pulls images), and a second one while it runs"
loge apply >"$WORK/first-apply" 2>&1 &
first=$!
locked=0
for _ in $(seq 60); do
  if indata 'test -f /data/run.lock' 2>/dev/null; then
    locked=1
    break
  fi
  kill -0 "$first" 2>/dev/null || break
  sleep 1
done
[ "$locked" = 1 ] || { cat "$WORK/first-apply"; fail "the first apply never took /data/run.lock"; }
pass "the running apply holds /data/run.lock"
expect 3 "a second apply is refused while the first runs" loge apply
said "cli apply is running since" "it names who holds the lock"

got=0
wait "$first" || got=$?
cat "$WORK/first-apply"
[ "$got" = 0 ] || fail "first apply: exit code $got, expected 0"
pass "first apply (exit 0)"
cp "$WORK/first-apply" "$OUT"
said "all green" "every step of the first apply is green"
indata 'test ! -e /data/run.lock' || fail "the finished apply left /data/run.lock behind"
pass "the lock is gone after the run"
[ "$(jellyfin_login)" = 200 ] || fail "Jellyfin does not accept the admin login on port 8096"
pass "Jellyfin accepts the admin login"

say "apply again: nothing may change"
expect 0 "second apply" loge apply
said "all green, 0 changed" "the second apply changes nothing"
expect 0 "apply --dry-run after it" loge apply --dry-run
said "no container to change" "the preview agrees that nothing is left to do"

for key in EnableThrottling EnableSegmentDeletion; do
  docker exec loge-jellyfin grep -qF "<$key>true</$key>" /config/config/encoding.xml || fail "Jellyfin has $key off: a film it converts fills the disk"
done
docker exec loge-jellyfin sh -c 'command -v find awk tr sed df' >/dev/null || fail "Jellyfin's image has lost a tool that src/stream-space.ts needs"
pass "Jellyfin keeps its conversions small, and Loge can watch them"

# ------------------------------------------------------------------ compose

say "the containers as a Compose file"
loge compose >"$WORK/compose.yaml" || fail "loge compose"
docker compose -f "$WORK/compose.yaml" config --services >"$OUT" || fail "docker compose does not accept the file"
said "jellyfin" "docker compose reads the file and finds Jellyfin in it"

# ------------------------------------------------------------------ doctor

say "doctor"
EXTRA=(--network loge)
expect 0 "doctor on the loge network" loge doctor
said "health URL answers" "doctor reached Jellyfin's health URL"
expect 0 "doctor --json" loge doctor --json
jq -e 'type == "array" and length > 5 and all(.[]; .ok == true)' "$OUT" >/dev/null || fail "doctor --json is not a list of passed checks"
pass "doctor --json is a list of passed checks"
EXTRA=()
expect 0 "doctor outside the loge network" loge doctor
said "--network loge" "it says how to include the health checks"

# ------------------------------------------------------------------ a helper an interrupted run left behind

say "a leftover helper container"
docker run -d --name loge-helper-smoke --label loge.helper=true --label loge.helper.until=2020-01-01T00:00:00.000Z \
  --entrypoint sleep "$IMAGE" 600 >/dev/null
EXTRA=(--network loge)
expect 1 "doctor fails on the leftover" loge doctor
said "left behind by an interrupted run" "doctor names the leftover helper"
EXTRA=()
[ -n "$(docker ps -aq --filter name=loge-helper-smoke)" ] || fail "doctor removed the helper; it must only report"
pass "doctor removed nothing"
expect 0 "apply with a leftover helper" loge apply
said "removed 1 leftover helper container" "apply removes the leftover"
[ -z "$(docker ps -aq --filter name=loge-helper-smoke)" ] || fail "the leftover helper is still there after apply"
pass "the helper container is gone"

# ------------------------------------------------------------------ the panel, so there is a panel.db to move

say "the panel"
# marks as the wiring steps leave them in state.json; an import must keep the panel's and drop the services'
indata 'cat > /data/state.json' <<'EOF'
{ "panel.setupDone": true, "sonarr.login": "set on the old host" }
EOF
docker run -d --name loge-smoke-panel -p 127.0.0.1:18080:8080 -v "$SOCK:$SOCK" -v "$DATA:/data" "$IMAGE" >/dev/null
up=0
for _ in $(seq 30); do
  if curl -fs -o /dev/null http://127.0.0.1:18080/; then
    up=1
    break
  fi
  sleep 1
done
if [ "$up" != 1 ]; then
  docker logs --tail 20 loge-smoke-panel 2>&1 | grep -v 'Setup token' >&2 || true
  fail "the panel does not answer on its port"
fi
pass "the panel answers on its port"
tables="$(panel_tables)"
[ -n "$tables" ] || fail "panel.db has no tables"
pass "panel.db has the tables $tables"

# ------------------------------------------------------------------ export, a lost host, import

say "export, while the panel runs and has panel.db open"
mkdir "$WORK/out"
expect 2 "export to a folder nobody mounted is refused" loge export --out /out
said "no folder of this host is mounted at /out" "it says that the backup would be gone"
EXTRA=(-v "$WORK/out:/out")
expect 0 "export" loge export --out /out
EXTRA=()
said "(loge.yaml, state.json, panel.db, " "the bundle holds loge.yaml, state.json, panel.db and the secrets"
bundle="$(basename "$(ls "$WORK"/out/loge-*.json.gz)")"
[ "$(stat -c %a "$WORK/out/$bundle")" = 600 ] || fail "the bundle has mode $(stat -c %a "$WORK/out/$bundle"), expected 600"
pass "bundle $bundle has mode 600"
EXTRA=(-v "$WORK/out:/in:ro")
expect 2 "import over an existing config is refused" loge import "/in/$bundle"
EXTRA=()
before="$(indata 'sha256sum < /data/secrets/services.pass')"

say "the same through stdout and stdin, encrypted, into another empty volume (an anonymous one, gone with its container)"
echo "a passphrase for the smoke test" >"$WORK/pass"
echo "not that passphrase" >"$WORK/wrong"
piped_export() {
  docker run --rm -v "$DATA:/data" -v "$WORK/pass:/pass:ro" "$IMAGE" export --out - --passphrase-file /pass >"$WORK/piped.enc"
}
piped_import() { docker run --rm -i -v "$WORK/$1:/pass:ro" "$IMAGE" import - --passphrase-file /pass <"$WORK/piped.enc"; }
expect 0 "export to stdout" piped_export
[ "$(head -n 1 "$WORK/piped.enc")" = LOGE-ENC1 ] || fail "stdout does not start with the encrypted bundle"
pass "stdout holds the encrypted bundle"
expect 2 "import from stdin with the wrong passphrase" piped_import wrong
said "wrong passphrase" "it says what is wrong"
expect 0 "import from stdin" piped_import pass
said "Restored the settings" "the settings are back"

say "the host is lost: the panel, every container, every service volume and the data volume go"
docker rm -f loge-smoke-panel >/dev/null
forget_services
docker volume rm "$DATA" >/dev/null
left="$(managed)$(docker volume ls -q --filter name=loge-)"
[ -z "$left" ] || fail "still there after the wipe: $left"
pass "nothing of Loge is left"

say "import on the empty host, then apply"
EXTRA=(-v "$WORK/out:/in:ro")
expect 0 "import into an empty data volume" loge import "/in/$bundle"
EXTRA=()
[ "$(indata 'sha256sum < /data/secrets/services.pass')" = "$before" ] || fail "the services' password changed on the way"
pass "the services' password is the exported one"
[ "$(indata 'stat -c %a /data/loge.yaml /data/secrets/services.pass | sort -u')" = 600 ] || fail "imported files are not mode 600"
pass "imported files have mode 600"
[ "$(panel_tables)" = "$tables" ] || fail "the imported panel.db has other tables: $(panel_tables)"
pass "the imported panel.db opens and has the same tables"
indata 'cat /data/state.json' | jq -e '.["panel.setupDone"] == true and (has("sonarr.login") | not)' >/dev/null ||
  fail "state.json after the import must keep the panel's entries and drop the services' marks"
pass "state.json kept the panel's entry and dropped the service mark"
expect 1 "doctor before the first apply" loge doctor
said "no container: run Apply" "doctor says what to do"
expect 0 "apply after the import" loge apply
said "all green" "every step after the import is green"
said "replaced" "the API key the new Jellyfin did not know was replaced, and the step says so"
[ "$(jellyfin_login)" = 200 ] || fail "the new Jellyfin does not accept the exported admin login"
pass "the new Jellyfin accepts the exported admin login"
EXTRA=(--network loge)
expect 0 "doctor after the move" loge doctor
EXTRA=()

# ------------------------------------------------------------------ access through Tailscale (a fake tailscaled)

say "Tailscale: no socket on this host"
config "access: { mode: tailscale, tailscale: { socket: $WORK/none/tailscaled.sock } }"
expect 1 "apply in mode tailscale without Tailscale" loge apply
said "no Tailscale socket at $WORK/none/tailscaled.sock" "the serve step says there is no Tailscale"
[ ! -e "$WORK/none" ] || fail "Docker created the missing socket folder on the host"
pass "the missing socket folder was not created on the host"

say "Tailscale: a fake tailscaled with one Serve entry of the user's own"
TS="$WORK/ts"
mkdir "$TS"
own='{"TCP":{"8000":{"HTTPS":true}},"Web":{"loge-test.tail1234.ts.net:8000":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:3000"}}}}}'
printf '%s' "$own" >"$TS/serve.json"
docker run -d --name loge-smoke-tailscaled -v "$TS:/ts" -v "$HERE:/s:ro" --entrypoint node "$IMAGE" \
  /s/fake-tailscaled.ts /ts >/dev/null
for _ in $(seq 30); do
  [ -S "$TS/tailscaled.sock" ] && break
  sleep 1
done
[ -S "$TS/tailscaled.sock" ] || { docker logs loge-smoke-tailscaled >&2; fail "the fake tailscaled did not start"; }
pass "the fake tailscaled listens on $TS/tailscaled.sock"
config "access: { mode: tailscale, tailscale: { socket: $TS/tailscaled.sock } }"
expect 0 "apply in mode tailscale" loge apply
said "added https://loge-test.tail1234.ts.net → http://127.0.0.1:48096" "Jellyfin is published on the tailnet name"
# Serve's entries point at Caddy's listeners for Serve, the panel's too (through Caddy it gets the visitor's address)
jq -e --argjson own "$own" '
  .Web["loge-test.tail1234.ts.net:443"].Handlers["/"].Proxy == "http://127.0.0.1:48096" and .TCP["443"].HTTPS == true
  and .Web["loge-test.tail1234.ts.net:8000"] == $own.Web["loge-test.tail1234.ts.net:8000"]
  and .Web["loge-test.tail1234.ts.net:9443"].Handlers["/"].Proxy == "http://127.0.0.1:48080"' "$TS/serve.json" >/dev/null ||
  fail "Serve config after apply: $(cat "$TS/serve.json")"
pass "Serve has Jellyfin on 443 and the panel on 9443, both through Caddy's listeners for Serve, and kept the user's entry"
expect 0 "apply in mode tailscale again" loge apply
said "all green, 0 changed" "the second apply changes nothing in Tailscale"
# (looked for here: the first apply's line also lists what it added, and the table cuts a long line off)
said "certificate valid until 2036-11-11" "the step read the certificate"

say "the LAN ports are published on IPv4 only"
# over IPv6 Docker passes everyone on with an address of its own, which looks like home
bound="$(docker port loge-caddy 8096/tcp)"
[ "$bound" = "0.0.0.0:8096" ] || fail "Jellyfin's LAN port is published as: $bound"
pass "Jellyfin's LAN port: $bound"

say "tailnet visitors count as away from home for Jellyfin, LAN clients do not"
for port in 48096 48080; do
  bound="$(docker port loge-caddy "$port/tcp")"
  [ "$bound" = "127.0.0.1:$port" ] || fail "Caddy's listener for Serve $port is published as: $bound (only the host's loopback may reach it)"
done
pass "Caddy's listeners for Serve are published on the host's loopback only"
jf_token="$(curl -fs -X POST http://127.0.0.1:8096/Users/AuthenticateByName -H 'Content-Type: application/json' \
  -H 'Authorization: MediaBrowser Client="Loge smoke", Device="ci", DeviceId="loge-smoke", Version="1"' \
  -d "$(jq -n --arg pw "$(indata 'cat /data/secrets/services.pass')" '{Username: "admin", Pw: $pw}')" | jq -r .AccessToken)"
[ -n "$jf_token" ] && [ "$jf_token" != null ] || fail "no Jellyfin token for the address check"
# in_network <port> [curl options]: what Jellyfin says about the client of this request (true = at home)
in_network() {
  local port="$1"
  shift
  curl -fs "$@" -H "Authorization: MediaBrowser Token=\"$jf_token\"" "http://127.0.0.1:$port/System/Endpoint" | jq -r .IsInNetwork
}
[ "$(in_network 8096)" = true ] || fail "a LAN client counts as away from home"
# what Serve does: it connects to the listener on the host's loopback and names the visitor's tailnet address
[ "$(in_network 48096 -H 'X-Forwarded-For: 100.101.102.103')" = false ] || fail "a visitor through Serve's listener counts as at home"
[ "$(in_network 48096 -H 'X-Forwarded-For: 192.168.1.50, 100.101.102.103')" = false ] ||
  fail "a visitor got itself counted as at home with an X-Forwarded-For of its own in front of Serve's"
pass "through Caddy's listener for Serve Jellyfin sees the tailnet address: away from home"
# the same header on the LAN port is a client's own claim: ignored
[ "$(in_network 8096 -H 'X-Forwarded-For: 100.101.102.103')" = true ] || fail "the LAN listener believed a client's X-Forwarded-For"
pass "on the LAN port a client's own X-Forwarded-For is ignored: at home"
# a container on the loge network that connects to the listener directly is not Serve either
direct="$(docker run --rm --network loge --entrypoint node "$IMAGE" -e '
  fetch("http://caddy:48096/System/Endpoint", { headers: { Authorization: process.argv[1], "X-Forwarded-For": "100.101.102.103" } })
    .then(async (r) => console.log((await r.json()).IsInNetwork))' "MediaBrowser Token=\"$jf_token\"")"
[ "$direct" = true ] || fail "a container on the loge network passed for Tailscale Serve on Caddy's listener (IsInNetwork: $direct)"
pass "a container that connects to that listener directly is not believed"

say "a LAN address listed as remote (a tailnet subnet router) counts as away from home"
gw="$(docker network inspect loge -f '{{(index .IPAM.Config 0).Gateway}}')"
config "access: { mode: tailscale, remote: [$gw], tailscale: { socket: $TS/tailscaled.sock } }"
expect 0 "apply with access.remote" loge apply
grep -Eq '^jellyfin +client addresses +done +.*1 listed address' "$OUT" || fail "the client addresses step did not take the list"
# requests to the published port arrive from the bridge gateway here, which is the listed address now
[ "$(in_network 8096)" = false ] || fail "a client from the listed address still counts as at home"
pass "from the listed address Jellyfin says: away from home"
config "access: { mode: tailscale, tailscale: { socket: $TS/tailscaled.sock } }"
expect 0 "apply without the list again" loge apply
[ "$(in_network 8096)" = true ] || fail "after emptying the list the address still counts as remote"
pass "with the list empty again it counts as at home"
printf '{"CertDomains":[]}' >"$TS/status.json"
expect 1 "apply with HTTPS certificates off in the tailnet" loge apply
said "HTTPS certificates are off in your tailnet" "the step says how to turn them on"
rm -f "$TS/status.json"

say "Tailscale: back to LAN"
config "access: { mode: lan, tailscale: { socket: $TS/tailscaled.sock } }"
expect 0 "apply in mode lan with the Tailscale settings kept" loge apply
said "removed https://loge-test.tail1234.ts.net → http://127.0.0.1:48096" "Loge took its entry out again"
jq -e --argjson own "$own" '. == $own' "$TS/serve.json" >/dev/null || fail "Serve config after LAN: $(cat "$TS/serve.json")"
pass "the Serve config is the user's own again"
[ -z "$(docker ps -aq --filter label=loge.helper=true)" ] || fail "Tailscale helpers were left behind"
pass "no helper container is left"
# ------------------------------------------------------------------ UX4: Caddy in front, the Loge session

say "UX4: Radarr and Prowlarr behind Caddy, their own login on behind it"
indata 'cat > /data/loge.yaml' <<EOF
version: 1
storage: { media: $ROOT/media, downloads: $ROOT/media/downloads }
mode: download
content: [movies]
plugins: [core, downloads]
admin: { user: admin }
EOF
# Radarr's port belongs to somebody else at first: that is Radarr's problem alone, and nobody's film stops for it.
door="$(docker inspect -f '{{.Id}}' loge-caddy)"
docker run -d --name loge-smoke-holder -p 7878:80 "$(jq -r .images.helper "$VERSIONS")" sleep 3600 >/dev/null
expect 1 "apply while another container has Radarr's port" loge apply
said 'Port 7878 on this host is already in use by container "loge-smoke-holder"' "the run names who has the port"
[ "$(grep -c FAILED "$OUT")" = 1 ] || fail "more than Radarr's port failed"
curl -fsS -o /dev/null http://127.0.0.1:8096/health || fail "Jellyfin is closed because of Radarr's port"
[ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:9696/)" != 000 ] || fail "Prowlarr did not open"
[ "$(docker inspect -f '{{.Id}}' loge-caddy)" != "$door" ] || fail "Caddy is still the one without Prowlarr"
[ -z "$(docker ps -aq --filter name=loge-caddy-before)$(docker ps -aq --filter label=loge.helper=true)" ] ||
  fail "the old Caddy or a helper was left behind"
pass "a taken port costs only its own service"
docker rm -f loge-smoke-holder >/dev/null
expect 0 "apply with downloads" loge apply
said "all green" "every step with Radarr and Prowlarr is green"
grep -Eq '^radarr +login +(ok|done) +forms login admin; the panel signs you in' "$OUT" ||
  fail "Radarr's login step does not say its own login is on"
pass "Radarr's own login is on (forms), the step set it"
# #27: the loge network is no way around the login. A container there asks Radarr directly, as a hostile one would.
onnet() { docker run --rm --network loge --entrypoint node "$IMAGE" -e "$1"; }
direct="$(onnet 'fetch("http://radarr:7878/initialize.json", { redirect: "manual" }).then(async (r) => console.log(r.status, (await r.text()).slice(0, 300)))')"
case "$direct" in
*apiKey*) fail "a container on the loge network reads Radarr's API key without a login: $direct" ;;
401* | 302*) ;;
*) fail "Radarr answered a container on the loge network with: $direct" ;;
esac
pass "from the loge network, without a login: Radarr's UI config and API key stay closed (${direct%% *})"
for svc in radarr prowlarr jellyfin; do
  [ -z "$(docker port "loge-$svc")" ] || fail "loge-$svc publishes a host port: $(docker port "loge-$svc")"
done
pass "Radarr, Prowlarr and Jellyfin publish no host port of their own"
caddy_ports="$(docker port loge-caddy | sort -u)"
for port in 7878 9696 8096; do
  grep -q "^$port/tcp -> " <<<"$caddy_ports" || fail "Caddy does not publish $port: $caddy_ports"
done
pass "Caddy publishes their old ports 7878, 9696 and 8096"
# #26: a browser sends the panel's cookie to every port of the host, so no service may publish one past Caddy
for ct in $(docker ps --filter label=loge.managed=true --format '{{.Names}}'); do
  [ "$ct" = loge-caddy ] || [ -z "$(docker port "$ct")" ] || fail "$ct publishes a host port past Caddy: $(docker port "$ct")"
done
grep -q "^8081/tcp -> " <<<"$caddy_ports" || fail "Caddy does not publish qBittorrent's port 8081: $caddy_ports"
code="$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8081/)"
[ "$code" = 200 ] || fail "qBittorrent's own page answered $code through Caddy on port 8081"
pass "no container but Caddy publishes a port; qBittorrent answers through Caddy on 8081"
[ "$(jellyfin_login)" = 200 ] || fail "Jellyfin's own login does not work through Caddy on port 8096"
pass "Jellyfin's own login works through Caddy (apps keep their address)"

say "#25: an install from 0.2.1 or older (one password for the panel and the services) moves over"
# Made into one: the password the services have becomes the old shared one, saved in plain text and named by loge.yaml,
# as the panel wrote it up to 0.2.1. No services.pass exists yet.
indata 'mv /data/secrets/services.pass /data/secrets/admin.pass'
oldpw="$(indata 'cat /data/secrets/admin.pass')"
indata 'cat > /data/loge.yaml' <<EOF
version: 1
storage: { media: $ROOT/media, downloads: $ROOT/media/downloads }
mode: download
content: [movies]
plugins: [core, downloads]
admin: { user: admin, passwordFile: /data/secrets/admin.pass }
EOF
before_ids="$(docker ps -q --no-trunc --filter label=loge.managed=true | sort)"
expect 0 "the first apply after the update" loge apply
said "all green" "every step is green"
grep -Eq '^jellyfin +login for apps +done +admin has a new password' "$OUT" || fail "Jellyfin's user did not get the new password"
grep -Eq '^qbittorrent +login +done +new password' "$OUT" || fail "qBittorrent did not get the new password"
grep -Eq '^radarr +login +done ' "$OUT" || fail "Radarr did not get the new password"
grep -Eq '^loge +login for apps +done +the services have their own login now' "$OUT" || fail "the move was not finished"
pass "Jellyfin, qBittorrent and Radarr got the new login; the run says so"
[ "$(docker ps -q --no-trunc --filter label=loge.managed=true | sort)" = "$before_ids" ] || fail "containers were recreated for the new login"
pass "no container was recreated for it"
indata '[ ! -e /data/secrets/admin.pass ] && ! grep -q passwordFile /data/loge.yaml' ||
  fail "the old password's file or its entry in loge.yaml is still there"
newpw="$(indata 'cat /data/secrets/services.pass')"
[ -n "$newpw" ] && [ "$newpw" != "$oldpw" ] || fail "the services' password is not a new one"
pass "the plain-text copy of the old password is gone, loge.yaml no longer names it, services.pass is new"
[ "$(jellyfin_login)" = 200 ] || fail "Jellyfin does not accept the new login for apps"
[ "$(jellyfin_login 8096 "$oldpw")" = 401 ] || fail "Jellyfin still accepts the old shared password"
pass "Jellyfin takes the new login and no longer the old password"
expect 0 "the second apply" loge apply
said "all green, 0 changed" "the second apply changes nothing"

say "without the panel nothing gets through"
code="$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:7878/initialize.json)"
[ "$code" -ge 500 ] || fail "with the panel down Radarr answered $code; it must fail closed"
pass "panel down: Radarr is closed ($code)"

say "the panel, and an admin to sign in with"
docker run -d --name loge-smoke-panel -p 127.0.0.1:18080:8080 -v "$SOCK:$SOCK" -v "$DATA:/data" "$IMAGE" >/dev/null
P=http://127.0.0.1:18080
token=""
for _ in $(seq 30); do
  token="$(docker logs loge-smoke-panel 2>&1 | sed -n 's/.*Setup token: \([A-Z0-9-]*\).*/\1/p' | tail -1)"
  if [ -n "$token" ] && curl -fs -o /dev/null "$P/api/state"; then break; fi
  sleep 1
done
[ -n "$token" ] || fail "the panel printed no setup token"
jar="$WORK/cookies"
curl -fs -c "$jar" -H 'Content-Type: application/json' -H "Origin: $P" "$P/api/setup/token" \
  -d "$(jq -n --arg t "$token" '{token: $t}')" >/dev/null || fail "the setup token was refused"
# an install made with loge.yaml and `loge apply`: the services' login proves who may become the panel's admin
pw="$(indata 'cat /data/secrets/services.pass')"
api_token="$(curl -fs -b "$jar" -c "$jar" -H 'Content-Type: application/json' -H "Origin: $P" "$P/api/setup/admin" \
  -d "$(jq -n --arg pw "$pw" '{user: "admin", password: $pw}')" | jq -r '.apiToken // empty')" ||
  fail "the admin could not be created"
session="$(awk '$6 == "better-auth.session_token" { print $6 "=" $7 }' "$jar")"
[ -n "$session" ] || fail "no session cookie after creating the admin"
[ -n "$api_token" ] || fail "creating the admin handed out no API token"
pass "admin created, signed in to the panel"
login="$(curl -fs -H "Cookie: $session" -H "X-Loge-Token: $api_token" "$P/api/apps-login")"
[ "$(jq -r '.user + "/" + .password' <<<"$login")" = "admin/$pw" ] || fail "the panel does not show the services' login"
pass "the panel shows the login for apps to the signed-in admin"

say "the session cookie alone does not open the panel's API (#26)"
code="$(curl -s -o /dev/null -w '%{http_code}' -H "Cookie: $session" "$P/api/config")"
[ "$code" = 401 ] || fail "the panel's API answered $code for the cookie alone"
code="$(curl -s -o /dev/null -w '%{http_code}' -H "Cookie: $session" -H "X-Loge-Token: $api_token" "$P/api/config")"
[ "$code" = 200 ] || fail "the panel's API answered $code for the cookie with its token"
code="$(curl -s -o /dev/null -w '%{http_code}' -H "Cookie: $session" -H "Origin: $P" -X POST "$P/api/auth/sign-in/email" \
  -H 'Content-Type: application/json' -d '{"email": "admin@loge.invalid", "password": "x"}')"
[ "$code" = 404 ] || fail "the e-mail sign-in answered $code, it must be closed"
pass "a replayed cookie gets 401, cookie and token 200; the e-mail sign-in is closed"

say "Radarr without and with the Loge session"
# a browser without a session is sent to the panel's sign-in, and back to Radarr after it
loc="$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' -H 'Accept: text/html' http://127.0.0.1:7878/movie/1)"
[ "$loc" = "302 $P/login?next=%2Fapi%2Fopen%2Fradarr%3Fpath%3D%252Fmovie%252F1" ] ||
  fail "no session: expected a redirect to $P/login, got: $loc"
pass "no session: Radarr redirects to the panel's sign-in"
for path in /initialize.json /api/../initialize.json /INITIALIZE.JSON /%2e%2e/initialize.json; do
  body="$(curl -s --path-as-is -w ' %{http_code}' "http://127.0.0.1:7878$path")"
  case "$body" in
  *apiKey*) fail "no session: $path gives Radarr's API key away" ;;
  *" 401") ;;
  *) fail "no session: $path answered ${body: -3}, expected 401" ;;
  esac
done
pass "no session: Radarr's UI and API key stay closed (also with path tricks)"
code="$(curl -s -o /dev/null -w '%{http_code}' -H 'Cookie: better-auth.session_token=forged.signature' http://127.0.0.1:7878/initialize.json)"
[ "$code" = 401 ] || fail "a forged session cookie got $code"
pass "a forged session cookie is refused"
# the Loge session passes Caddy, and behind it Radarr still wants its own login (#27)
body="$(curl -s -w ' %{http_code}' -H "Cookie: $session" http://127.0.0.1:7878/initialize.json)"
case "$body" in
*apiKey*) fail "with the Loge session alone Radarr hands out its API key; its own login is off" ;;
*" 401" | *" 302") ;;
*) fail "with the Loge session alone Radarr answered ${body: -3}" ;;
esac
pass "the Loge session alone does not open Radarr: its own login is on behind Caddy"
# a browser that Radarr sends to its login page is signed in by Loge instead
R=http://127.0.0.1:7878
loc="$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' -H "Cookie: $session" "$R/login?returnUrl=%2Fmovie%2F1")"
[ "$loc" = "302 $R/.loge/signin?returnUrl=%2Fmovie%2F1" ] || fail "Radarr's login page did not go to Loge's sign-in: $loc"
[ "$(curl -s -o /dev/null -w '%{http_code}' -H "Cookie: $session" "$R/login?loge=0")" = 200 ] ||
  fail "Radarr's own login page is not reachable with ?loge=0"
curl -fs "$R/.loge/signin" | grep -q 'data-service="radarr"' || fail "no sign-in page on Radarr's port"
code="$(curl -s -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -H "Origin: $R" "$R/.loge/signin" -d '{}')"
[ "$code" = 401 ] || fail "a sign-in to Radarr without a Loge session got $code"
pass "Radarr's login page leads to Loge's sign-in page, which wants a Loge session"
# the sign-in page's request: the panel logs in to Radarr and passes Radarr's own cookie on
rjar="$WORK/radarr.cookies"
curl -fs -c "$rjar" -H "Cookie: $session" -H 'Content-Type: application/json' -H "Origin: $R" "$R/.loge/signin" -d '{}' >"$OUT" ||
  fail "the sign-in to Radarr failed: $(cat "$OUT")"
rcookie="$(awk '$6 ~ /Auth$/ { print $6 "=" $7 }' "$rjar")"
[ -n "$rcookie" ] || fail "the sign-in set no Radarr cookie: $(cat "$rjar")"
curl -fs -H "Cookie: $session; $rcookie" "$R/initialize.json" >"$OUT" || fail "signed in, Radarr's UI does not answer"
jq -e '.apiKey | length == 32' "$OUT" >/dev/null || fail "signed in, Radarr's UI config has no API key: $(head -c 200 "$OUT")"
pass "Loge signs the browser in to Radarr: its UI opens without typing a login"
code="$(curl -s -o /dev/null -w '%{http_code}' -H "$rcookie" "$R/initialize.json")"
[ "$code" = 401 ] || fail "Radarr's cookie without the Loge session got $code through Caddy"
pass "Radarr's cookie alone does not pass Caddy (the Loge session is still checked)"
code="$(curl -s -o /dev/null -w '%{http_code}' -H "Cookie: $session" "$R/api/v3/system/status")"
[ "$code" = 401 ] || fail "Radarr's API answered $code with the session alone; it must still want its API key"
pass "Radarr's API still wants its key (the session alone is not enough)"
loc="$(curl -s -o /dev/null -w '%{redirect_url}' -H "Cookie: $session" "$P/api/open/prowlarr")"
pcode="$(sed -n 's/.*[?&]code=\([A-Za-z0-9_-]*\).*/\1/p' <<<"$loc")"
[ -n "$pcode" ] && [ "${loc%%/.loge/*}" = "http://127.0.0.1:9696" ] || fail "the panel's Open link for Prowlarr goes to $loc"
pjar="$WORK/prowlarr.cookies"
curl -fs -c "$pjar" -H 'Content-Type: application/json' -H 'Origin: http://127.0.0.1:9696' http://127.0.0.1:9696/.loge/signin \
  -d "$(jq -n --arg c "$pcode" '{code: $c}')" >/dev/null || fail "the sign-in to Prowlarr with the code from Open failed"
pcookie="$(awk '$6 ~ /Auth$/ { print $6 "=" $7 }' "$pjar")"
code="$(curl -s -o /dev/null -w '%{http_code}' -H "Cookie: $session; $pcookie" http://127.0.0.1:9696/initialize.json)"
[ "$code" = 200 ] || fail "signed in through Open, Prowlarr answered $code"
pass "the panel's Open link signs in to Prowlarr through its sign-in page"

say "Jellyfin through the sign-in page (Quick Connect, authorised by Loge)"
J=http://127.0.0.1:8096
curl -fs "$J/.loge/signin" | grep -q 'data-service="jellyfin"' || fail "no sign-in page on Jellyfin's port"
pass "the sign-in page is on Jellyfin's origin"
code="$(curl -s -o /dev/null -w '%{http_code}' -H 'X-Loge-Service: jellyfin' "$P/.loge/signin")"
[ "$code" = 403 ] || fail "the sign-in page answered $code on the panel's own port; only Caddy may ask"
pass "the panel answers the sign-in page only to Caddy"
device='{"deviceId": "U21va2VUZXN0fDE3MDAwMDAwMDAwMDA1", "deviceName": "Firefox"}'
code="$(curl -s -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -H "Origin: $J" "$J/.loge/signin" -d "$device")"
[ "$code" = 401 ] || fail "a sign-in without session or code got $code"
pass "no session, no code: no Jellyfin session"
loc="$(curl -s -o /dev/null -w '%{redirect_url}' -H "Cookie: $session" "$P/api/open/jellyfin")"
signin_code="$(sed -n 's/.*[?&]code=\([A-Za-z0-9_-]*\).*/\1/p' <<<"$loc")"
[ -n "$signin_code" ] && [ "${loc%%/.loge/*}" = "$J" ] || fail "the panel's Open link for Jellyfin goes to $loc"
with_code="$(jq -c --arg c "$signin_code" '. + {code: $c}' <<<"$device")"
curl -s -H 'Content-Type: application/json' -H "Origin: $J" "$J/.loge/signin" -d "$with_code" >"$OUT" ||
  fail "the sign-in page's request failed"
tok="$(jq -r '.accessToken // empty' "$OUT")"
[ -n "$tok" ] || fail "the sign-in gave no Jellyfin token: $(cat "$OUT")"
me="$(curl -fs -H "Authorization: MediaBrowser Token=\"$tok\"" "$J/Users/Me" | jq -r .Name)"
[ "$me" = admin ] || fail "the Jellyfin token does not belong to admin (got $me)"
pass "Quick Connect gave the browser a Jellyfin session for admin, without its password"
code="$(curl -s -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -H "Origin: $J" "$J/.loge/signin" -d "$with_code")"
[ "$code" = 401 ] || fail "the same code worked twice ($code)"
pass "a code works once"
# ------------------------------------------------------------------ B2.3: the player
docker run --rm --entrypoint sh "$IMAGE" -c 'test -f /app/player/dist/index.html' ||
  fail "the image has no player pages (pnpm build:player)"
{
  say "B2.3: the player, from Loge's own image, behind Caddy on 8090"
  indata 'cat > /data/loge.yaml' <<EOF
version: 1
storage: { media: $ROOT/media, downloads: $ROOT/media/downloads }
mode: download
content: [movies]
plugins: [core, downloads, player]
admin: { user: admin }
profiles: [{ id: smokesmoke01, name: Dora }]
EOF
  expect 0 "apply with the player" loge apply
  said "all green" "every step with the player is green"
  grep -Eq '^player +connect +(ok|done)' "$OUT" || fail "the player's settings step did not run"
  pass "the controller sent the player its settings"
  [ "$(docker inspect -f '{{.Image}}' loge-player)" = "$(docker image inspect -f '{{.Id}}' "$IMAGE")" ] ||
    fail "the player does not run from Loge's own image"
  [ "$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}}' loge-player)" = true ] || fail "the player's root is writable"
  docker inspect -f '{{json .HostConfig.CapDrop}}' loge-player | grep -q '"ALL"' || fail "the player keeps capabilities"
  if docker inspect -f '{{json .Mounts}}' loge-player | grep -q 'docker.sock'; then fail "the player has the Docker socket"; fi
  [ -z "$(docker port loge-player)" ] || fail "the player publishes a port past Caddy: $(docker port loge-player)"
  caddy_ports="$(docker port loge-caddy | sort -u)"
  grep -q "^8090/tcp -> " <<<"$caddy_ports" || fail "Caddy does not publish 8090: $caddy_ports"
  if grep -q "^8091/tcp" <<<"$caddy_ports"; then fail "Caddy publishes the player's internal port"; fi
  pass "the player: Loge's own image, read-only, no capabilities, no socket, only through Caddy on 8090"
  code="$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8090/api/health/live)"
  [ "$code" = 200 ] || fail "the player's health answered $code through Caddy"
  for path in /internal/config /Internal/config /internal; do
    code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:8090$path")"
    [ "$code" = 404 ] || fail "$path answered $code through Caddy"
  done
  pass "health through Caddy; the internal paths are 404 there"
  direct="$(onnet 'fetch("http://player:8091/internal/config").then((r) => console.log(r.status))')"
  [ "$direct" = 401 ] || fail "the internal listener answered $direct without the token"
  pass "the internal listener wants its token, also on the loge network"

  # Who comes directly is at home and sees the profiles; who comes through another proxy is not, whatever else the request
  # says: Caddy sets its mark after it has removed the hop-by-hop headers.
  tiles() { curl -fs "$@" http://127.0.0.1:8090/api/profiles | jq -r '[.profiles[].name] | join(",")'; }
  [ "$(tiles)" = Dora ] || fail "a visitor at home sees no profiles: $(tiles)"
  for h in 'X-Forwarded-For: 192.0.2.7' 'X-Forwarded-Host: x' 'X-Forwarded-Proto: https' 'X-Real-IP: 192.0.2.7' \
    'Forwarded: for=192.0.2.7' 'CF-Connecting-IP: 192.0.2.7' 'True-Client-IP: 192.0.2.7'; do
    [ -z "$(tiles -H "$h")" ] || fail "the player shows its profiles through a proxy that sends ${h%%:*}"
    [ -z "$(tiles -H "$h" -H "Connection: close, ${h%%:*}, X-Loge-Proxied")" ] ||
      fail "the player shows its profiles through a proxy when ${h%%:*} is a hop-by-hop header"
  done
  pass "profiles for a visitor at home, none for one who comes through another proxy"

  pw="$(indata 'cat /data/secrets/services.pass')"
  player_login() {
    curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:8090/api/auth/login \
      -H 'Content-Type: application/json' -H 'Origin: http://127.0.0.1:8090' -c "$WORK/player.cookies" \
      -d "$(jq -n --arg pw "$1" '{username: "admin", password: $pw}')"
  }
  [ "$(player_login "not the password")" = 401 ] || fail "a wrong password was not refused"
  [ "$(player_login "$pw")" = 200 ] || fail "Jellyfin's admin cannot sign in to the player"
  grep -q 'loge-player' "$WORK/player.cookies" || fail "the player set no session cookie"
  pass "the player signs in with the Jellyfin login, and refuses a wrong one"
  code="$(curl -s -o /dev/null -w '%{http_code}' -b "$WORK/player.cookies" "$P/api/config")"
  [ "$code" = 401 ] || fail "the player's cookie opened the panel's API ($code)"
  pass "the player's session opens nothing in the panel"
  loc="$(curl -s -o /dev/null -w '%{redirect_url}' -H "Cookie: $session" "$P/api/open/player")"
  hand="$(sed -n 's/.*#code=\([A-Za-z0-9_-]*\)$/\1/p' <<<"$loc")"
  [ -n "$hand" ] && [ "${loc%%/auth/handoff*}" = "http://127.0.0.1:8090" ] || fail "Open for the player goes to $loc"
  code="$(curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:8090/api/auth/handoff \
    -H 'Content-Type: application/json' -H 'Origin: http://127.0.0.1:8090' -c "$WORK/player.open" \
    -d "$(jq -n --arg c "$hand" '{code: $c}')")"
  [ "$code" = 200 ] || fail "the hand-off code from Open did not sign in ($code)"
  pass "Open in the panel signs the admin in to the player by a one-time code"

  # until here the Loge login and the login for apps had the same password; now the Loge login gets one of its own
  player_me() { curl -s -o /dev/null -w '%{http_code}' -b "$1" http://127.0.0.1:8090/api/auth/me; }
  [ "$(player_me "$WORK/player.open")" = 200 ] || fail "the session from Open does not work"
  loge password >"$WORK/password" 2>&1 || fail "loge password failed"
  logepw="$(sed -n 's/^  \([^ ]\{10,\}\)$/\1/p' "$WORK/password")"
  [ -n "$logepw" ] && [ "$logepw" != "$pw" ] || fail "loge password printed no new password"
  [ "$(player_me "$WORK/player.open")" = 401 ] || fail "a session from before the new Loge password still works in the player"
  pass "a new Loge password signs the player out"
  [ "$(player_login "$logepw")" = 200 ] || fail "the Loge login does not work in the player"
  [ "$(player_me "$WORK/player.cookies")" = 200 ] || fail "the session made with the Loge login does not work"
  [ "$(jellyfin_login 8096 "$logepw")" = 401 ] || fail "Jellyfin knows the Loge password"
  [ "$(player_login "$pw")" = 200 ] || fail "the login for apps no longer works in the player"
  pass "the player takes the Loge login and still the login for apps; Jellyfin does not know the Loge password"

  # Loge's app: a token of its own instead of the cookie, through the real Caddy
  curl -fs -X POST http://127.0.0.1:8090/api/auth/login -H 'Content-Type: application/json' -D "$WORK/app.headers" \
    -d "$(jq -n --arg pw "$logepw" '{username: "admin", password: $pw, client: "app", device: "Smoke phone"}')" \
    >"$WORK/app.json" || fail "the app cannot sign in with the Loge login"
  apptoken="$(jq -r .token "$WORK/app.json")"
  case "$apptoken" in loge_app_*) ;; *) fail "the app got no token of its own" ;; esac
  if grep -qi '^set-cookie' "$WORK/app.headers"; then fail "the app got a cookie"; fi
  app_me() { curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $apptoken" http://127.0.0.1:8090/api/auth/me; }
  [ "$(app_me)" = 200 ] || fail "the app's token does not work"
  docker exec loge-player cat /data/devices.json >"$WORK/devices.json" || fail "the player keeps no list of devices"
  grep -qF 'Smoke phone' "$WORK/devices.json" || fail "the app is not in the player's list"
  if grep -qF "$apptoken" "$WORK/devices.json"; then fail "the player stores the app's token"; fi
  curl -s -o /dev/null "http://127.0.0.1:8090/jf/t/SMOKETICKET/videos/x/master.m3u8"
  { docker logs loge-caddy; docker logs loge-player; } >"$WORK/logs" 2>&1
  if grep -qE "SMOKETICKET|$apptoken" "$WORK/logs"; then fail "a ticket or token is in a log"; fi
  curl -fs -o /dev/null -X DELETE -H 'Content-Type: application/json' -H 'Origin: http://127.0.0.1:8090' \
    -b "$WORK/player.cookies" -d '{}' "http://127.0.0.1:8090/api/auth/devices/$(jq -r .device.id "$WORK/app.json")" ||
    fail "the browser cannot sign the app out"
  [ "$(app_me)" = 401 ] || fail "the app's token works after it was signed out"
  pass "the app signs in with a token of its own, which is in no log, and a browser can sign it out"

  # the player is away for a moment, as during an update: a page for whoever opens it, the bare status for its own requests
  docker stop loge-player >/dev/null
  code="$(curl -s -o "$WORK/away.html" -w '%{http_code}' -H 'Accept: text/html' http://127.0.0.1:8090/)"
  [ "$code" = 503 ] && grep -q 'Loge is starting' "$WORK/away.html" && grep -qF 'html{color-scheme:dark;' "$WORK/away.html" || fail "without the player its address answers $code"
  curl -s -H 'Accept: text/html' -H 'Accept-Language: de-CH,de;q=0.9' http://127.0.0.1:8090/ | grep -q 'Loge startet gerade' ||
    fail "the page for a player that is away knows no German"
  [ "$(curl -s -H 'Accept: text/html' -w '%{http_code}' http://127.0.0.1:8090/api/health/live)" = 502 ] || fail "the player's own requests get a page"
  docker start loge-player >/dev/null
  for _ in $(seq 1 60); do
    code="$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8090/api/health/live)"
    [ "$code" = 200 ] && break
    sleep 1
  done
  [ "$code" = 200 ] || fail "the player does not come back ($code)"
  pass "while the player is away its address says so"

  say "Loge can be found in the home network"
  # the only one on the host's own network, and with nothing to give away
  on_host="$(for ct in $(managed); do docker inspect -f '{{.HostConfig.NetworkMode}} {{.Name}}' "$ct"; done | sed -n 's|^host /||p')"
  [ "$on_host" = loge-discovery ] || fail "on the host's network: ${on_host:-nothing}, expected loge-discovery alone"
  look="$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}} {{json .HostConfig.CapDrop}} {{json .HostConfig.SecurityOpt}} {{json .Mounts}} {{.Config.User}}' loge-discovery)"
  [ "$look" = 'true ["ALL"] ["no-new-privileges"] [] 1000:1000' ] || fail "loge-discovery has more than it needs: $look"
  said "This server can be found in your home network." "the run says that Loge can be found"
  lan_id="$(curl -fs http://127.0.0.1:8090/api/health | jq -r .serverId)"
  node "$HERE/find-loge.ts" 4 >"$WORK/found.json" || fail "nothing answers a search for Loge"
  jq -e --arg id "$lan_id" 'any(.[]; .port == 8090 and .txt.id == $id)' "$WORK/found.json" >/dev/null ||
    fail "the search finds something else: $(cat "$WORK/found.json")"
  # another Loge in the same network may answer, too
  addr="$(jq -r --arg id "$lan_id" 'first(.[] | select(.txt.id == $id)).address' "$WORK/found.json")"
  [ "$(curl -fs "http://$addr:8090/api/health" | jq -r .serverId)" = "$lan_id" ] || fail "no Loge at the address found, $addr"
  pass "a search finds Loge at an address where it answers"
  # an app that keeps the contract, and a stranger with the same id next to it
  app() { LOGE_USER=admin LOGE_PASSWORD="$logepw" node "$HERE/smoke-app.ts" "http://$addr:8090" >"$WORK/list.json"; }
  app || fail "an app does not find its server again, or a stranger gets its token"
  jq -e 'all(.[]; .kind == "home")' "$WORK/list.json" >/dev/null || fail "addresses nobody set up: $(cat "$WORK/list.json")"
  pass "a signed-in app learns the address at home, and gives its token to no stranger with the same id"

  say "apply again with the player: nothing may change"
  expect 0 "second apply with the player" loge apply
  said "all green, 0 changed" "the second apply with the player changes nothing"

  say "the search switched off: its container goes"
  docker stop loge-discovery >/dev/null
  code="$(docker inspect -f '{{.State.ExitCode}}' loge-discovery)"
  [ "$code" = 0 ] || fail "loge-discovery was ended before it could sign off (exit $code)"
  docker start loge-discovery >/dev/null
  indata 'printf "access: { mode: lan, discovery: false }\n" >>/data/loge.yaml'
  expect 0 "apply without the search" loge apply
  [ -z "$(docker ps -aq --filter name=^/loge-discovery$)" ] || fail "loge-discovery is still there"
  if node "$HERE/find-loge.ts" 3 >/dev/null; then fail "Loge still answers a search"; fi
  pass "switched off, nothing answers and no container is left"

  say "the apps' way through Tailscale (the fake tailscaled from before)"
  indata "sed -i 's|^access:.*|access: { mode: tailscale, tailscale: { socket: $TS/tailscaled.sock } }|' /data/loge.yaml"
  expect 0 "apply in mode tailscale with the player" loge apply
  said ":8090, https://loge-test.tail1234.ts.net:7443" "the run names the addresses for the apps"
  expect 0 "apply in mode tailscale with the player again" loge apply
  said "all green, 0 changed" "the second apply changes nothing, the addresses included"
  # The first of the two recreated Caddy, and the second, with nothing to change, does not wait for it: both checks
  # below need it listening on 8090 again (without it the first would pass and the app would find nobody).
  for _ in $(seq 30); do curl -fs -o /dev/null "http://$addr:8090/api/health" && break; sleep 1; done
  curl -fsS "http://$addr:8090/api/health" >/dev/null || fail "the player does not answer through Caddy after the apply"
  curl -fs http://127.0.0.1:8090/api/health | grep -q 'ts\.net' && fail "the tailnet name is in the public health"
  app || fail "the app does not get from home into the tailnet"
  jq -e 'any(.[]; .kind == "tailnet" and .url == "https://loge-test.tail1234.ts.net:7443")' "$WORK/list.json" >/dev/null ||
    fail "the app does not learn the name in the tailnet: $(cat "$WORK/list.json")"
  pass "the app learns the name in the tailnet and changes over to it away from home"

  say "a port of Caddy's is taken when Apply starts it, as by a connection of Tailscale's"
  docker stop loge-caddy >/dev/null
  node -e 'require("net").createServer().listen(48080, "127.0.0.1", () => console.log("held"))' >"$WORK/held" &
  holder=$!
  for _ in $(seq 50); do [ -s "$WORK/held" ] && break; sleep 0.1; done
  [ -s "$WORK/held" ] || fail "cannot take port 48080"
  # let go once Docker has refused the start
  {
    for _ in $(seq 240); do
      docker inspect -f '{{.State.Error}}' loge-caddy | grep -q 'already in use' && break
      sleep 0.5
    done
    kill "$holder"
  } &
  expect 0 "apply while the port is taken" loge apply
  said "port 48080 on this host is taken" "Apply waits for the port"
  # Docker 29 before 29.10 starts it without a network then (#199)
  for _ in $(seq 30); do curl -fs -o /dev/null http://127.0.0.1:8090/api/health && break; sleep 1; done
  curl -fsS http://127.0.0.1:8090/api/health >/dev/null || fail "Caddy runs, but nothing answers on its ports"
  pass "Caddy is on its network with its ports after a start that Docker refused"
}

# ------------------------------------------------------------------ adopting a stack that is not Loge's (UX5)

say "a stack that is not Loge's: Jellyfin, Sonarr and Radarr under odd names, started before Loge"
docker rm -f loge-smoke-panel >/dev/null # the UX4 part left the panel running on the data volume
forget_services
docker volume rm "$DATA" >/dev/null
docker network create homelab >/dev/null
# their media folders, owned by the uid the linuxserver images run as
docker run --rm -v "$ROOT:/x" --entrypoint sh "$IMAGE" -c 'mkdir -p /x/theirs/movies /x/theirs/tv && chown -R 1000:1000 /x/theirs'
lsio=(-e PUID=1000 -e PGID=1000 -e TZ=Etc/UTC)
# Jellyfin publishes a port Loge does not use; Sonarr publishes none (reachable only on a shared network); Radarr is
# reached through its published port, without joining Loge's network.
docker run -d --name media-box --network homelab -p 18096:8096 -v "$ROOT/theirs:/data/media" \
  "$(jq -r .images.jellyfin "$VERSIONS")" >/dev/null
docker run -d --name tv-thing --network homelab "${lsio[@]}" -v "$ROOT/theirs/tv:/tv" \
  "$(jq -r .images.sonarr "$VERSIONS")" >/dev/null
docker run -d --name films --network homelab -p 17878:7878 "${lsio[@]}" -v "$ROOT/theirs/movies:/movies" \
  "$(jq -r .images.radarr "$VERSIONS")" >/dev/null
pass "started media-box (Jellyfin), tv-thing (Sonarr) and films (Radarr)"

# the user's own setup: Jellyfin's wizard and an API key of their own, a root folder in Sonarr and Radarr
JF=http://127.0.0.1:18096
JH='MediaBrowser Client="smoke", Device="ci", DeviceId="smoke-owner", Version="1"'
up=0
code=""
for _ in $(seq 120); do
  code="$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: $JH" "$JF/Startup/Configuration" || true)"
  if [ "$code" = 200 ]; then
    up=1
    break
  fi
  sleep 2
done
[ "$up" = 1 ] || fail "the foreign Jellyfin did not start (last answer $code)"
jpost() { curl -fs -X POST "$JF$1" -H "Authorization: $JH" -H 'Content-Type: application/json' -d "$2"; }
jpost /Startup/Configuration '{"UICulture":"en-US","MetadataCountryCode":"US","PreferredMetadataLanguage":"en"}' >/dev/null
curl -fs "$JF/Startup/User" -H "Authorization: $JH" >/dev/null
jpost /Startup/User '{"Name":"owner","Password":"owner-password-1"}' >/dev/null
jpost /Startup/Complete '{}' >/dev/null
token="$(jpost /Users/AuthenticateByName '{"Username":"owner","Pw":"owner-password-1"}' | jq -r .AccessToken)"
curl -fs -X POST "$JF/Auth/Keys?app=mine" -H "Authorization: ${JH}, Token=\"$token\"" >/dev/null
curl -fs -X POST "$JF/Library/VirtualFolders?name=Films&collectionType=movies&paths=/data/media/movies&refreshLibrary=false" \
  -H "Authorization: ${JH}, Token=\"$token\"" -H 'Content-Type: application/json' -d '{"LibraryOptions":{}}' >/dev/null
pass "the foreign Jellyfin has an owner, an API key and a library of its own"
arr_key() { docker exec "$1" sh -c 'grep -o "<ApiKey>[^<]*" /config/config.xml 2>/dev/null | cut -d">" -f2'; }
for pair in tv-thing:8989:/tv films:7878:/movies; do
  IFS=: read -r name port dir <<<"$pair"
  key=""
  for _ in $(seq 90); do
    key="$(arr_key "$name" || true)"
    if [ -n "$key" ] && docker exec "$name" curl -fs -o /dev/null "http://localhost:$port/api/v3/system/status?apikey=$key"; then
      break
    fi
    key=""
    sleep 2
  done
  [ -n "$key" ] || fail "$name did not come up with an API key"
  docker exec "$name" curl -fs -o /dev/null -X POST "http://localhost:$port/api/v3/rootfolder" -H "X-Api-Key: $key" \
    -H 'Content-Type: application/json' -d "{\"path\":\"$dir\"}" || fail "could not add the root folder $dir to $name"
done
pass "the foreign Sonarr and Radarr have a root folder"
ident() { docker inspect -f '{{.Name}} {{.Id}} {{.State.StartedAt}} {{.RestartCount}}' media-box tv-thing films "$@"; }
ident >"$WORK/foreign-before"

say "loge adopt: what Loge finds, before anything is adopted"
indata 'cat > /data/loge.yaml' <<YAML
version: 1
storage: { media: $ROOT/media, downloads: $ROOT/media/downloads }
mode: download
content: [movies, series]
plugins: [core, downloads, requests]
admin: { user: admin }
YAML
expect 0 "loge adopt" loge adopt
said "media-box: Jellyfin" "it finds Jellyfin by its image"
said "tv-thing: Sonarr" "it finds Sonarr by its image"
said "films: Radarr" "it finds Radarr by its image"
said "API key readable (from its database)" "it reads Jellyfin's key from its database"
said "API key readable (from its config.xml)" "it reads the *arr keys from config.xml"
said "radarr: { container: films, connect: true }" "it suggests an adopt: section"
said "Loge's own containers: seerr (new)" "it would add only Seerr"
expect 0 "loge adopt --json" loge adopt --json
jq -e '.suggested.jellyfin.container == "media-box" and (.found | length) == 3' "$OUT" >/dev/null ||
  fail "loge adopt --json does not suggest media-box"
pass "loge adopt --json suggests the three"
[ "$(ident)" = "$(cat "$WORK/foreign-before")" ] || fail "the report changed a foreign container"
pass "the report changed nothing"

say "adopt them and apply"
indata 'cat >> /data/loge.yaml' <<YAML
adopt:
  jellyfin: { container: media-box }
  sonarr: { container: tv-thing }
  radarr: { container: films, connect: false }
YAML
expect 0 "apply with an adopted stack" loge apply
said "all green" "every step with the adopted stack is green"
said "connected to the loge network" "the apply says it connected a container"
# Caddy is Loge's front door in front of its Seerr (UX4)
[ "$(managed | wc -l)" = 2 ] && [ -n "$(docker ps -q --filter name=^loge-seerr$)" ] &&
  [ -n "$(docker ps -q --filter name=^loge-caddy$)" ] ||
  fail "Loge created more than its Seerr and Caddy: $(docker ps -a --filter label=loge.managed=true --format '{{.Names}}' | tr '\n' ' ')"
pass "Loge created only loge-seerr and loge-caddy: no second Jellyfin, Sonarr or Radarr"
docker inspect -f '{{json .NetworkSettings.Networks.loge.Aliases}}' media-box | grep -q '"jellyfin"' ||
  fail "media-box is not on the loge network as jellyfin"
docker inspect -f '{{json .NetworkSettings.Networks.loge.Aliases}}' tv-thing | grep -q '"sonarr"' ||
  fail "tv-thing is not on the loge network as sonarr"
[ -z "$(docker inspect -f '{{if index .NetworkSettings.Networks "loge"}}yes{{end}}' films)" ] ||
  fail "films was connected to the loge network although connect: false"
pass "media-box and tv-thing joined the loge network, films did not"
[ "$(jellyfin_login 18096)" = 200 ] || fail "the foreign Jellyfin does not know Loge's admin (for Seerr)"
pass "the foreign Jellyfin has Loge's admin user"
skey="$(indata 'cat /data/secrets/seerr.apikey')"
seerr() { curl -fs "http://127.0.0.1:5055/api/v1$1" -H "X-Api-Key: $skey"; }
seerr /settings/radarr | jq -e '.[0].port == 17878 and .[0].activeDirectory == "/movies"' >/dev/null ||
  fail "Seerr's Radarr is not the foreign one on port 17878: $(seerr /settings/radarr)"
seerr /settings/sonarr | jq -e '.[0].hostname == "sonarr" and .[0].activeDirectory == "/tv"' >/dev/null ||
  fail "Seerr's Sonarr is not the foreign one: $(seerr /settings/sonarr)"
pass "Seerr sends requests to the foreign Radarr and Sonarr, into their own root folders"
seerr /settings/jellyfin | jq -e '[.libraries[] | select(.name == "Films" and .enabled)] | length == 1' >/dev/null ||
  fail "Seerr does not use the foreign Jellyfin's library: $(seerr /settings/jellyfin)"
pass "Seerr uses the foreign Jellyfin's own library"

say "apply again: nothing may change, and the foreign containers were never restarted"
expect 0 "second apply with the adopted stack" loge apply
said "all green, 0 changed" "the second apply changes nothing"
[ "$(ident)" = "$(cat "$WORK/foreign-before")" ] ||
  fail "a foreign container was recreated or restarted: before $(cat "$WORK/foreign-before"), now $(ident)"
pass "the foreign containers have the same id, start time and restart count as before Loge"
EXTRA=(--network loge)
expect 0 "doctor with the adopted stack" loge doctor
said "Film downloads (Radarr), your own" "doctor lists the adopted containers"
EXTRA=()

# ------------------------------------------------------------------ their own Seerr and Bazarr too (UX5.1)

say "the same stack gets a Seerr (wishes) and a Bazarr (subs) of its own, set up by its owner"
docker run -d --name wishes --network homelab -p 15055:5055 "$(jq -r .images.seerr "$VERSIONS")" >/dev/null
# a fixed host name: Bazarr cannot save its settings when the one Docker makes up reads as a number (#248)
docker run -d --name subs --hostname subs --network homelab -p 16767:6767 "${lsio[@]}" -v "$ROOT/theirs/tv:/tv" \
  -v "$ROOT/theirs/movies:/movies" "$(jq -r .images.bazarr "$VERSIONS")" >/dev/null
W=http://127.0.0.1:15055/api/v1
B=http://127.0.0.1:16767/api
up=0
for _ in $(seq 120); do
  if curl -fs -o /dev/null "$W/status" && curl -fs -o /dev/null "$B/system/ping"; then
    up=1
    break
  fi
  sleep 2
done
[ "$up" = 1 ] || fail "the foreign Seerr or Bazarr did not start"
# Seerr: its owner signs in through their Jellyfin (that connects the two), adds their Radarr and finishes the setup.
# Their Sonarr is not in it yet.
jar="$WORK/wishes.cookies"
wpost() { curl -fs -b "$jar" -c "$jar" -X POST "$W$1" -H 'Content-Type: application/json' -d "$2"; }
wpost /auth/jellyfin '{"username":"owner","password":"owner-password-1","hostname":"media-box","port":8096,"useSsl":false,"urlBase":"","email":"owner@example.invalid","serverType":2}' >/dev/null ||
  fail "the owner could not sign in to the foreign Seerr through Jellyfin"
fkey="$(arr_key films)"
tkey="$(arr_key tv-thing)"
prof="$(curl -fs http://127.0.0.1:17878/api/v3/qualityprofile -H "X-Api-Key: $fkey" | jq -c '.[0] | {id, name}')"
wpost /settings/radarr "$(jq -n --arg key "$fkey" --argjson p "$prof" '{name: "My Radarr", hostname: "films", port: 7878,
  apiKey: $key, useSsl: false, baseUrl: "", activeProfileId: $p.id, activeProfileName: $p.name, activeDirectory: "/movies",
  is4k: false, isDefault: true, externalUrl: "", syncEnabled: false, preventSearch: false, tags: [],
  minimumAvailability: "released"}')" >/dev/null || fail "could not add the foreign Radarr to the foreign Seerr"
wpost /settings/initialize '{}' >/dev/null || fail "could not finish the foreign Seerr's setup"
wkey="$(docker exec wishes cat /app/config/settings.json | jq -r .main.apiKey)"
wishes() { curl -fs "$W$1" -H "X-Api-Key: $wkey"; }
wishes /settings/public | jq -e '.initialized and .mediaServerType == 2' >/dev/null ||
  fail "the foreign Seerr is not set up on Jellyfin: $(wishes /settings/public)"
pass "the foreign Seerr has its owner, their Jellyfin and their Radarr"
# Bazarr: its owner connected it to their Radarr; Sonarr not yet. No login, no language profile.
bkey=""
for _ in $(seq 60); do
  bkey="$(docker exec subs cat /config/config/config.yaml 2>/dev/null |
    awk '/^auth:/{a=1;next} /^[^ ]/{a=0} a && /^  apikey:/{print $2}' | tr -d "'\"" || true)"
  [ -z "$bkey" ] || break
  sleep 2
done
[ -n "$bkey" ] || fail "the foreign Bazarr wrote no API key"
subs() {
  local path="$1"
  shift
  curl -fs "$B$path" -H "X-API-KEY: $bkey" "$@"
}
# Bazarr's settings as the checks below read them: booleans and numbers as text
subs_now() { subs /system/settings | jq -c '{use_sonarr: (.general.use_sonarr | tostring), use_radarr: (.general.use_radarr | tostring),
  sonarr: "\(.sonarr.ip):\(.sonarr.port)", sonarr_key: .sonarr.apikey, radarr: "\(.radarr.ip):\(.radarr.port)",
  auth: (.auth.type // "None")}'; }
subs /system/settings -X POST --data-urlencode settings-general-use_radarr=true --data-urlencode settings-radarr-ip=films \
  --data-urlencode settings-radarr-port=7878 --data-urlencode settings-radarr-base_url=/ \
  --data-urlencode settings-radarr-ssl=false --data-urlencode "settings-radarr-apikey=$fkey" >/dev/null ||
  fail "could not connect the foreign Bazarr to the foreign Radarr"
subs_now | jq -e '.use_radarr == "true" and .radarr == "films:7878" and .use_sonarr == "false"' >/dev/null ||
  fail "the foreign Bazarr did not take its owner's settings: $(subs_now | jq -c 'del(.sonarr_key)')"
pass "the foreign Bazarr is connected to their Radarr, not to their Sonarr"
ident wishes subs >"$WORK/foreign-before"

say "loge adopt offers the two, and says what it would do"
indata 'cat > /data/loge.yaml' <<YAML
version: 1
storage: { media: $ROOT/media, downloads: $ROOT/media/downloads }
mode: download
content: [movies, series]
plugins: [core, downloads, requests, subtitles]
admin: { user: admin }
adopt:
  jellyfin: { container: media-box }
  sonarr: { container: tv-thing }
  radarr: { container: films, connect: false }
YAML
expect 0 "loge adopt --json with the two more" loge adopt --json
jq -e '.suggested.seerr.container == "wishes" and .suggested.bazarr.container == "subs" and (.found | length) == 5' "$OUT" >/dev/null ||
  fail "loge adopt --json does not suggest wishes and subs"
jq -e '[.found[] | select(.name == "wishes" or .name == "subs") | .key.ok] == [true, true]' "$OUT" >/dev/null ||
  fail "loge adopt --json could not read the key of wishes or subs"
pass "loge adopt --json suggests wishes as Seerr and subs as Bazarr, with their keys readable"
indata 'cat >> /data/loge.yaml' <<YAML
  seerr: { container: wishes }
  bazarr: { container: subs }
YAML
expect 0 "loge adopt with all five" loge adopt
said "wishes: Seerr" "it finds Seerr by its image"
said "API key readable (from its settings.json)" "it reads Seerr's key from its settings.json"
said "API key readable (from its config.yaml)" "it reads Bazarr's key from its config.yaml"
said "→ adopt as seerr" "it would adopt wishes"
said "→ adopt as bazarr" "it would adopt subs"
said "Loge's own seerr (loge-seerr) is stopped once you adopt wishes" "it says its own Seerr stops"
said 'Seerr: add your Radarr and Sonarr as a server named' "it says what it would add to their Seerr"
if grep -qF "Loge's own containers:" "$OUT"; then fail "the report still lists containers Loge would create"; fi
pass "the report lists no container of Loge's own"
[ "$(ident wishes subs)" = "$(cat "$WORK/foreign-before")" ] || fail "the report changed a foreign container"
pass "the report changed nothing"

say "adopt all five and apply"
expect 0 "apply with their Seerr and Bazarr adopted" loge apply
said "all green" "every step with all five adopted is green"
said "stopped (you adopted your own)" "Loge stopped its own Seerr first"
[ -z "$(docker ps -q --filter label=loge.managed=true)" ] ||
  fail "Loge still runs containers of its own: $(docker ps --filter label=loge.managed=true --format '{{.Names}}' | tr '\n' ' ')"
pass "Loge runs no container of its own: its Seerr and its Caddy are stopped"
docker inspect -f '{{json .NetworkSettings.Networks.loge.Aliases}}' wishes | grep -q '"seerr"' ||
  fail "wishes is not on the loge network as seerr"
docker inspect -f '{{json .NetworkSettings.Networks.loge.Aliases}}' subs | grep -q '"bazarr"' ||
  fail "subs is not on the loge network as bazarr"
pass "wishes and subs joined the loge network"
wishes /settings/radarr | jq -e 'length == 1 and .[0].name == "My Radarr" and .[0].hostname == "films" and .[0].isDefault
  and .[0].syncEnabled == false' >/dev/null || fail "Loge changed their Seerr's own Radarr server: $(wishes /settings/radarr)"
wishes /settings/sonarr | jq -e --arg key "$tkey" 'length == 1 and .[0].name == "Sonarr (Loge)" and .[0].hostname == "sonarr"
  and .[0].port == 8989 and .[0].apiKey == $key and .[0].activeDirectory == "/tv" and .[0].isDefault' >/dev/null ||
  fail "their Seerr did not get the foreign Sonarr as a server: $(wishes /settings/sonarr)"
pass "their Seerr keeps its Radarr server as it was and got the missing Sonarr as \"Sonarr (Loge)\""
wishes '/user?take=50' | jq -e '.results | length == 1' >/dev/null ||
  fail "their Seerr has more users than its owner: $(wishes '/user?take=50' | jq -c '[.results[].displayName]')"
wishes /settings/jellyfin | jq -e '.ip == "media-box"' >/dev/null || fail "their Seerr's Jellyfin address changed"
pass "their Seerr has only its owner and its own Jellyfin address"
subs_now | jq -e --arg key "$tkey" '.use_radarr == "true" and .radarr == "films:7878" and .use_sonarr == "true"
  and .sonarr == "sonarr:8989" and .sonarr_key == $key and .auth == "None"' >/dev/null ||
  fail "their Bazarr is not as expected: $(subs_now | jq -c 'del(.sonarr_key)')"
subs /system/languages/profiles | jq -e 'length == 0' >/dev/null ||
  fail "Loge added a language profile to their Bazarr: $(subs /system/languages/profiles)"
pass "their Bazarr keeps its Radarr connection, got the missing Sonarr, and no login or language profile from Loge"

say "apply again: nothing may change, and none of the five was restarted"
expect 0 "second apply with all five adopted" loge apply
said "all green, 0 changed" "the second apply changes nothing"
[ "$(ident wishes subs)" = "$(cat "$WORK/foreign-before")" ] ||
  fail "a foreign container was recreated or restarted: before $(cat "$WORK/foreign-before"), now $(ident wishes subs)"
pass "all five have the same id, start time and restart count as before"
EXTRA=(--network loge)
expect 0 "doctor with all five adopted" loge doctor
said "Requests (Seerr), your own" "doctor lists the adopted Seerr"
said "Subtitles (Bazarr), your own" "doctor lists the adopted Bazarr"
EXTRA=()

# ------------------------------------------------------------------ UX5.1 follow-ups (0.2.2)

say "UX5.1: Loge's language profile for their Bazarr, only when asked"
indata 'sed -i "s/^  bazarr: { container: subs }$/  bazarr: { container: subs, languageProfile: true }/" /data/loge.yaml'
indata 'grep -q "languageProfile: true" /data/loge.yaml' || fail "loge.yaml did not get the languageProfile switch"
expect 0 "apply with the language profile asked for" loge apply
said "all green" "every step is green"
said 'added the language profile "Loge" (en)' "the step says it added the profile"
subs /system/languages/profiles | jq -e 'length == 1 and .[0].name == "Loge" and ([.[0].items[].language] == ["en"])' >/dev/null ||
  fail "their Bazarr's profiles are: $(subs /system/languages/profiles)"
subs /system/settings | jq -e '[.general.serie_default_enabled, .general.serie_default_profile, .general.movie_default_enabled,
  .general.movie_default_profile] | map(tostring) == ["true", "1", "true", "1"]' >/dev/null ||
  fail "the profile is not the default for new series and films: $(subs /system/settings | jq -c .general)"
pass "their Bazarr, which had no language profile, got \"Loge\" as the default for new series and films"
subs_now | jq -e '.radarr == "films:7878" and .auth == "None"' >/dev/null || fail "something else changed in their Bazarr"
expect 0 "apply again with the profile there" loge apply
said "all green, 0 changed" "the second apply changes nothing"
[ "$(ident wishes subs)" = "$(cat "$WORK/foreign-before")" ] || fail "a foreign container was recreated or restarted for it"
pass "nothing else in their Bazarr changed, and nothing was restarted"

say "UX5.1: their Jellyfin and Seerr, but Loge's own Radarr: Loge's library is switched on in their Seerr"
# Sonarr, Radarr and Bazarr are no longer adopted; Loge's media folder is one their Jellyfin mounts (as /data/media/loge)
indata 'cat > /data/loge.yaml' <<YAML
version: 1
storage: { media: $ROOT/theirs/loge, downloads: $ROOT/theirs/loge/downloads }
mode: download
content: [movies]
plugins: [core, downloads, requests]
admin: { user: admin }
adopt:
  jellyfin: { container: media-box }
  seerr: { container: wishes }
YAML
# their Seerr's owner has the library "Films" switched on (the setup above never did): it must still be on afterwards
films_id="$(curl -fs -X POST "$W/settings/jellyfin/library/sync" -H "X-Api-Key: $wkey" -H 'Content-Type: application/json' -d '{}' |
  jq -r '.[] | select(.name == "Films") | .id')"
[ -n "$films_id" ] || fail "their Seerr does not list their Jellyfin's library Films"
curl -fs -o /dev/null -X PUT "$W/settings/jellyfin/library/$films_id" -H "X-Api-Key: $wkey" -H 'Content-Type: application/json' \
  -d '{"enabled": true}' || fail "could not switch Films on in their Seerr"
wishes /settings/jellyfin | jq -e '[.libraries[] | select(.name == "Films" and .enabled)] | length == 1' >/dev/null ||
  fail "Films is not on in their Seerr before Loge runs: $(wishes /settings/jellyfin | jq -c .libraries)"
expect 0 "apply with Loge's own Radarr next to their Jellyfin and Seerr" loge apply
said "all green" "every step is green"
said "films is no longer adopted: its API key forgotten" "Loge let go of their Radarr"
said 'tv-thing is no longer adopted: its API key forgotten; taken off the loge network' "and of their Sonarr, which leaves the loge network"
docker inspect -f '{{json .NetworkSettings.Networks}}' tv-thing | jq -e 'has("loge") | not' >/dev/null ||
  fail "tv-thing is still on the loge network"
[ "$(ident wishes subs)" = "$(cat "$WORK/foreign-before")" ] || fail "a foreign container was recreated or restarted while Loge let go of it"
okey="$(indata 'cat /data/secrets/radarr.apikey')"
[ -n "$okey" ] && [ "$okey" != "$fkey" ] || fail "Loge's own Radarr got the API key of their Radarr"
pass "their Sonarr left the loge network without a restart, and Loge's own Radarr has a key of its own"
wishes /settings/radarr | jq -e --arg key "$okey" 'length == 2 and .[0].name == "My Radarr" and .[0].isDefault
  and .[1].name == "Radarr (Loge)" and .[1].hostname == "radarr" and .[1].port == 7878 and .[1].apiKey == $key
  and (.[1].isDefault | not)' >/dev/null || fail "their Seerr's Radarr servers: $(wishes /settings/radarr | jq -c '[.[] | {name, hostname, port, isDefault}]')"
wishes /settings/sonarr | jq -e 'length == 0' >/dev/null || fail "Loge's Sonarr entry is still in their Seerr: $(wishes /settings/sonarr)"
pass "their Seerr got Loge's Radarr as \"Radarr (Loge)\" next to its own, and Loge's Sonarr entry is gone"
jf_libs="$(curl -fs "$JF/Library/VirtualFolders" -H "Authorization: ${JH}, Token=\"$token\"")"
jq -e '[.[] | select(.Name == "Movies (Loge)" and .Locations == ["/data/media/loge/Movies"])] | length == 1' <<<"$jf_libs" >/dev/null ||
  fail "their Jellyfin has no library for Loge's films: $(jq -c '[.[] | {Name, Locations}]' <<<"$jf_libs")"
wishes /settings/jellyfin | jq -e '[.libraries[] | select(.enabled) | .name] | sort == ["Films", "Movies (Loge)"]' >/dev/null ||
  fail "their Seerr's libraries: $(wishes /settings/jellyfin | jq -c .libraries)"
pass "\"Movies (Loge)\" is in their Jellyfin and switched on in their Seerr; their own library stays on"
expect 0 "apply again" loge apply
said "all green, 0 changed" "the second apply changes nothing"

printf '\nall %d checks passed\n' "$N"

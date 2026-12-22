#!/usr/bin/env bash
# Downloads through a VPN against the real thing (src/wire/vpn.ts): qBittorrent in the network of a gluetun container,
# and a WireGuard server of our own in another one that plays the provider. The unit tests fake Docker; only here can be
# seen that what qBittorrent sends comes from the VPN's address, and that nothing gets out when the VPN is down.
#
#   scripts/smoke-vpn.sh [IMAGE]        default image: loge:smoke (docker build -t loge:smoke .)
#
# The address pages are played by a small server on the host's Docker bridge (port 18999) that answers with the caller's
# address. Needs /dev/net/tun, internet for the images and about 3 GB. Like scripts/smoke.sh it removes every Loge
# container and volume at the end, so it refuses to start on a host that already runs Loge.
set -euo pipefail

IMAGE="${1:-loge:smoke}"
DATA="loge-smoke-data"
ROOT="${LOGE_SMOKE_ROOT:-/srv/loge-smoke}"
SOCK="/var/run/docker.sock"
SERVER="loge-smoke-wg"
ECHO="loge-smoke-address"
WORK="$(mktemp -d)"
OUT="$WORK/last-output"
CLEAN=0
N=0

say() { printf '\n=== %s\n' "$*"; }
pass() {
  N=$((N + 1))
  printf 'ok %d - %s\n' "$N" "$*"
}
fail() {
  printf '\nFAILED: %s\n' "$*" >&2
  docker ps -a --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}' >&2 || true
  docker logs --tail 40 loge-vpn >&2 2>&1 || true
  docker logs --tail 20 loge-qbittorrent >&2 2>&1 || true
  docker logs --tail 20 "$SERVER" >&2 2>&1 || true
  exit 1
}

GATE="$(docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}')"
PAGE="http://$GATE:18999/"
loge() { docker run --rm -e "LOGE_ADDRESS_URL=$PAGE" -v "$SOCK:$SOCK" -v "$DATA:/data" "$IMAGE" "$@"; }
# with_vpn <expression>: what the panel runs, with ctx (src/engine.ts) and vpn (src/wire/vpn.ts) at hand.
with_vpn() {
  docker run --rm -e "LOGE_ADDRESS_URL=$PAGE" -v "$SOCK:$SOCK" -v "$DATA:/data" --entrypoint node "$IMAGE" --disable-warning=ExperimentalWarning --input-type=module -e "
    const { makeCtx } = await import('/app/src/engine.ts');
    const { loadConfig } = await import('/app/src/config.ts');
    const vpn = await import('/app/src/wire/vpn.ts');
    const ctx = await makeCtx('/data', loadConfig('/data/loge.yaml'), console.log);
    console.log(JSON.stringify(await ($1)));"
}
indata() { docker run --rm -i -v "$DATA:/data" --entrypoint sh "$IMAGE" -c "$1"; }
expect() {
  local want="$1" what="$2" got=0
  shift 2
  "$@" >"$OUT" 2>&1 || got=$?
  cat "$OUT"
  [ "$got" = "$want" ] || fail "$what: exit code $got, expected $want"
  pass "$what (exit $got)"
}
said() { grep -qF -- "$1" "$OUT" && pass "$2" || fail "$2: the output does not say \"$1\""; }

managed() { docker ps -aq --filter label=loge.managed=true; }
cleanup() {
  local code=$? ids vols
  if [ "$CLEAN" = 1 ]; then
    docker rm -f -v "$SERVER" "$ECHO" >/dev/null 2>&1 || true
    ids="$(managed)"
    [ -z "$ids" ] || docker rm -f -v $ids >/dev/null 2>&1 || true
    vols="$(docker volume ls -q --filter label=loge.managed=true)"
    [ -z "$vols" ] || docker volume rm $vols >/dev/null 2>&1 || true
    docker network rm loge >/dev/null 2>&1 || true
    docker volume rm "$DATA" >/dev/null 2>&1 || true
    docker run --rm -v "$ROOT:/x" --entrypoint sh "$IMAGE" -c 'rm -rf /x/*' >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK" 2>/dev/null || true
  exit "$code"
}
trap cleanup EXIT

# The address the internet sees from qBittorrent's container; empty without a connection.
seen() { docker exec loge-qbittorrent curl -4 -s -m 5 "$PAGE" 2>/dev/null || true; }
# out: does anything get out of qBittorrent's container, by any way?
out() { docker exec loge-qbittorrent curl -4 -s -m 4 -o /dev/null "$1" 2>/dev/null; }
runs() { [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" = true ]; }
wait_seen() {
  for _ in $(seq 45); do
    [ "$(seen)" = "$1" ] && return 0
    sleep 2
  done
  return 1
}
# watch_out <file>: ask again and again who we are, and note every answer. What a leak would show up in.
watch_out() {
  # a restart of the container ends the inner loop
  while :; do
    docker exec loge-qbittorrent sh -c "while :; do curl -4 -s -m 1 '$PAGE'; echo; done" 2>/dev/null || sleep 0.1
  done >"$1" &
}

config() { # config <sources line>
  indata 'cat > /data/loge.yaml' <<EOF
version: 1
storage: { media: $ROOT/media, downloads: $ROOT/media/downloads }
mode: download
content: [movies]
plugins: [core, downloads]
admin: { user: admin }
$1
EOF
}
login() { # login <private key>
  jq -n --arg f "[Interface]
PrivateKey = $1
Address = 10.99.0.2/32
DNS = 10.99.0.1
[Peer]
PublicKey = $SERVER_PUB
AllowedIPs = 0.0.0.0/0, ::/0
Endpoint = $GATE:51820" '{provider: "other", file: $f}' | indata 'umask 077; mkdir -p /data/secrets; cat > /data/secrets/vpn.json'
}

# ------------------------------------------------------------------ start

docker image inspect "$IMAGE" >/dev/null 2>&1 || fail "no image $IMAGE; build it first: docker build -t $IMAGE ."
if [ -n "$(managed)" ] || docker volume inspect "$DATA" >/dev/null 2>&1; then
  printf 'This host already has Loge containers (or a volume %s). The smoke test removes them at the end, so it does not start here.\n' "$DATA" >&2
  exit 2
fi
CLEAN=1

say "a WireGuard server and an address page"
docker run -d --name "$ECHO" --network host --entrypoint node "$IMAGE" -e "
  require('node:http').createServer((q, r) => r.end(q.socket.remoteAddress.replace('::ffff:', ''))).listen(18999, '$GATE')" >/dev/null
# published on the bridge: Docker lets no container reach one of another network directly
docker run -d --name "$SERVER" -p "$GATE:51820:51820/udp" --cap-add NET_ADMIN --device /dev/net/tun --sysctl net.ipv4.ip_forward=1 alpine:3.22 sh -ec '
  apk add -q --no-cache wireguard-tools-wg wireguard-go iptables >/dev/null
  umask 077
  wg genkey > /server.key; wg genkey > /client.key
  ip link add wg0 type wireguard 2>/dev/null || wireguard-go wg0
  wg set wg0 listen-port 51820 private-key /server.key peer "$(wg pubkey < /client.key)" allowed-ips 10.99.0.2/32
  ip addr add 10.99.0.1/24 dev wg0; ip link set wg0 up
  iptables -t nat -A POSTROUTING -s 10.99.0.0/24 -o eth0 -j MASQUERADE
  touch /ready; exec sleep infinity' >/dev/null
for _ in $(seq 60); do docker exec "$SERVER" test -f /ready 2>/dev/null && break; sleep 1; done
docker exec "$SERVER" test -f /ready || fail "the WireGuard server did not start"
SERVER_IP="$(docker inspect -f '{{.NetworkSettings.Networks.bridge.IPAddress}}' "$SERVER")"
SERVER_PUB="$(docker exec "$SERVER" sh -c 'wg pubkey < /server.key')"
CLIENT_KEY="$(docker exec "$SERVER" cat /client.key)"
[ "$(docker exec "$SERVER" wget -qO- "$PAGE")" = "$SERVER_IP" ] || fail "the address page does not tell the VPN server's address"
pass "VPN server at $SERVER_IP, address page at $PAGE"

# ------------------------------------------------------------------ no login, wrong login, right login

VPN='sources: { vpn: { provider: other, country: CH } }'
say "the VPN is chosen, but its login is missing: nothing downloads"
config "$VPN"
expect 1 "apply without the VPN's login" loge apply
said "login for the VPN is missing" "apply says what is missing"
! runs loge-qbittorrent || fail "qBittorrent runs without a VPN"
pass "qBittorrent does not run"

say "a login the server does not know"
login "$(docker exec "$SERVER" wg genkey)"
expect 1 "apply with a wrong login" loge apply
said "Nothing is downloaded until it is up" "apply says that downloads wait"
[ -z "$(seen)" ] || fail "qBittorrent's container has a connection without a VPN"
pass "nothing gets out of qBittorrent's container"

say "the right login"
before="$(docker inspect -f '{{.Id}}' loge-vpn)"
login "$CLIENT_KEY"
expect 0 "apply with the right login" loge apply
[ "$(docker inspect -f '{{.Id}}' loge-vpn)" != "$before" ] || fail "the new login did not make a new VPN container"
pass "a new login makes a new VPN container"
[ "$(seen)" = "$SERVER_IP" ] || fail "the internet sees $(seen), not the VPN's $SERVER_IP"
pass "the internet sees the VPN's address"
expect 0 "second apply" loge apply
said "0 changed" "it changes nothing"

say "the login stays out of docker inspect; the apps still reach qBittorrent"
docker inspect loge-vpn | grep -qF "$CLIENT_KEY" && fail "the private key is in docker inspect"
pass "no private key in docker inspect"
[ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8081/)" = 200 ] || fail "qBittorrent's page does not answer on port 8081"
pass "qBittorrent's page answers on the host"
docker exec loge-radarr curl -sf -m 5 -o /dev/null http://qbittorrent:8081/ || fail "Radarr does not reach qBittorrent"
pass "Radarr reaches qBittorrent"
docker exec loge-qbittorrent grep -q 'Session\\Interface=tun0' /config/qBittorrent/qBittorrent.conf || fail "qBittorrent is not bound to the tunnel"
pass "qBittorrent uses the tunnel's interface only"

# ------------------------------------------------------------------ the VPN goes away

say "the VPN's server goes away"
watch_out "$WORK/seen"
watcher=$!
docker exec "$SERVER" ip link set wg0 down
sleep 25
for to in "$PAGE" https://1.1.1.1 https://example.com; do
  out "$to" && fail "with the VPN down, $to can be reached"
done
pass "nothing gets out: not to the address page, not by address, not by name"
expect 0 "doctor runs meanwhile" sh -c "docker run --rm -v $SOCK:$SOCK -v $DATA:/data $IMAGE doctor || true"
docker exec "$SERVER" ip link set wg0 up
wait_seen "$SERVER_IP" || fail "no connection after the VPN's server came back"
pass "it comes back by itself"

say "the VPN's container is restarted: qBittorrent would hang in its old network"
docker restart loge-vpn >/dev/null
expect 0 "the job connects it again" with_vpn 'vpn.vpnJob(ctx)'
said "connected to the VPN again" "it says so"
[ "$(seen)" = "$SERVER_IP" ] || fail "after the job the internet sees '$(seen)', not the VPN's $SERVER_IP"
expect 0 "the job finds nothing to do" with_vpn 'vpn.vpnJob(ctx)'
said '"status":"ok"' "it says so"
docker restart loge-vpn >/dev/null
expect 0 "apply connects it again, too" loge apply
[ "$(seen)" = "$SERVER_IP" ] || fail "after the restart the internet sees '$(seen)', not the VPN's $SERVER_IP"
pass "through the VPN again"

say "the VPN's container is removed by hand"
docker rm -f loge-vpn >/dev/null
[ -z "$(seen)" ] || fail "without the VPN's container the internet sees $(seen)"
expect 0 "apply makes it again" loge apply
[ "$(seen)" = "$SERVER_IP" ] || fail "the internet sees '$(seen)', not the VPN's $SERVER_IP"
pass "qBittorrent has moved to the new container"

say "the final test"
expect 0 "it takes the VPN down and looks" with_vpn 'vpn.vpnProbe(ctx, console.log)'
said '"ok":true' "nothing gets out, and the VPN is up again"
[ "$(seen)" = "$SERVER_IP" ] || fail "after the final test the internet sees '$(seen)'"

kill "$watcher" 2>/dev/null || true
if grep -E '^[0-9.]+$' "$WORK/seen" | grep -qvxF "$SERVER_IP"; then
  fail "another address than the VPN's was seen: $(sort "$WORK/seen" | uniq -c)"
fi
pass "no other address was ever seen meanwhile"

say "the final test notices a firewall with a hole"
docker exec loge-vpn sh -c 'iptables -I OUTPUT -j ACCEPT; iptables -I INPUT -j ACCEPT'
expect 0 "it looks again" with_vpn 'vpn.vpnProbe(ctx, console.log)'
said '"ok":false' "it fails"
! runs loge-qbittorrent || fail "qBittorrent still runs"
pass "qBittorrent is stopped"
expect 1 "the job leaves it stopped" with_vpn 'vpn.vpnJob(ctx)'
! runs loge-qbittorrent || fail "the job started qBittorrent again"

# ------------------------------------------------------------------ off and on again

say "without the VPN"
config "sources: {}"
expect 0 "apply without the VPN" loge apply
! runs loge-vpn || fail "the VPN's container still runs"
[ "$(docker inspect -f '{{.HostConfig.NetworkMode}}' loge-qbittorrent)" = loge ] || fail "qBittorrent is not back in Loge's network"
docker exec loge-qbittorrent curl -4 -sf -m 8 -o /dev/null https://example.com || fail "qBittorrent has no connection of its own"
pass "qBittorrent uses the host's connection again"
expect 0 "second apply without the VPN" loge apply
said "0 changed" "it changes nothing"

say "with it again"
config "$VPN"
expect 0 "apply with the VPN again" loge apply
[ "$(seen)" = "$SERVER_IP" ] || fail "the internet sees '$(seen)', not the VPN's $SERVER_IP"
pass "through the VPN again"

printf '\nall %d checks passed\n' "$N"

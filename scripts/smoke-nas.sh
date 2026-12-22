#!/usr/bin/env bash
# Storage dialogs (UX2) against real servers: Samba and an NFS server in containers. The built image lists their shares
# and exports, finds the protocol version that mounts (through the Docker daemon, so the host kernel mounts as it will
# for real) and runs the write test on the share. CI runs it after scripts/smoke.sh (job "smoke").
#
#   scripts/smoke-nas.sh [IMAGE]        default image: loge:smoke
#
# Needs the cifs, nfs and nfsd kernel modules on the host (loaded with sudo modprobe when sudo works without a password).
set -euo pipefail

IMAGE="${1:-loge:smoke}"
NET="loge-smoke-nas"
SOCK="/var/run/docker.sock"
PW="secret pw" # a space in it: the auth file and the mount options must keep it
N=0

pass() {
  N=$((N + 1))
  printf 'ok %d - %s\n' "$N" "$*"
}
fail() {
  printf '\nFAILED: %s\n' "$*" >&2
  docker logs --tail 30 loge-smoke-smb >&2 2>&1 || true
  docker logs --tail 30 loge-smoke-nfs >&2 2>&1 || true
  exit 1
}
cleanup() {
  docker rm -f loge-smoke-smb loge-smoke-nfs >/dev/null 2>&1 || true
  for l in loge.probe=true loge.nas=true; do
    docker volume ls -q --filter "label=$l" | xargs -r docker volume rm >/dev/null 2>&1 || true
  done
  docker volume rm loge-smoke-nfs-data >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# js <script>: run an ES module inside the image, on the servers' network and with the Docker socket, like the panel.
js() {
  docker run --rm -i --network "$NET" -v "$SOCK:$SOCK" -e SMB -e NFS -e PW="$PW" --entrypoint node "$IMAGE" \
    --disable-warning=ExperimentalWarning --input-type=module -
}
# check <what> <jq filter> <json>
check() { jq -e "$2" <<<"$3" >/dev/null && pass "$1" || fail "$1: $3"; }

if sudo -n true 2>/dev/null; then sudo modprobe -a cifs nfs nfsd || true; fi

# ------------------------------------------------------------------ servers

docker build -q -t loge-smoke-samba - >/dev/null <<'DOCKERFILE'
FROM alpine:3.22
RUN apk add --no-cache samba-server samba-common-tools \
 && adduser -D -H -u 1000 loge && mkdir -p /share/media/Filme /share/other && chown -R loge /share \
 && printf '%s\n' '[global]' 'server role = standalone server' 'disable netbios = yes' 'smb ports = 445' \
    'map to guest = never' 'server max protocol = SMB3_00' 'log level = 1' \
    '[media]' 'path = /share/media' 'read only = no' 'valid users = loge' \
    '[other]' 'path = /share/other' 'comment = second share' 'valid users = loge' > /etc/samba/smb.conf
CMD ["sh", "-c", "printf '%s\\n%s\\n' \"$PW\" \"$PW\" | smbpasswd -a -s loge && exec smbd --foreground --no-process-group --debug-stdout"]
DOCKERFILE
docker build -q -t loge-smoke-nfsd - >/dev/null <<'DOCKERFILE'
FROM alpine:3.22
RUN apk add --no-cache nfs-utils \
 && mkdir -p /exports/media/Serien && chown -R 1000:1000 /exports/media \
 && echo '/exports/media *(rw,sync,no_subtree_check,insecure,no_root_squash)' > /etc/exports
CMD ["sh", "-c", "mount -t nfsd nfsd /proc/fs/nfsd; rpcbind -w && exportfs -ra && rpc.nfsd -V 3 -V 4 8 && exec rpc.mountd -F -V 3"]
DOCKERFILE
docker network create "$NET" >/dev/null
docker run -d --name loge-smoke-smb --network "$NET" -e PW="$PW" loge-smoke-samba >/dev/null
# overlayfs cannot be exported: the export lives on a volume (Docker copies the image's folders into it)
docker run -d --name loge-smoke-nfs --network "$NET" --privileged -v loge-smoke-nfs-data:/exports loge-smoke-nfsd >/dev/null
ip() { docker inspect -f "{{(index .NetworkSettings.Networks \"$NET\").IPAddress}}" "$1"; }
SMB="$(ip loge-smoke-smb)"
NFS="$(ip loge-smoke-nfs)"
export SMB NFS
sleep 3
docker ps --filter name=loge-smoke-nfs --filter status=running -q | grep -q . || fail "the NFS server did not start"
pass "Samba at $SMB, NFS server at $NFS"

# ------------------------------------------------------------------ SMB

out="$(js <<'JS'
import { smbShares } from "/app/src/nas.ts";
const ok = await smbShares({ server: process.env.SMB, user: "loge", password: process.env.PW });
const bad = await smbShares({ server: process.env.SMB, user: "loge", password: "wrong" }).catch((e) => e.message);
console.log(JSON.stringify({ ok, bad }));
JS
)"
check "smbclient in the image lists the shares of the login" '.ok | map(.name) == ["media", "other"]' "$out"
check "the share comment comes along" '.ok[1].comment == "second share"' "$out"
check "a wrong password is said in words" '.bad | test("refused this user name or password")' "$out"

out="$(js <<'JS'
import { writeFileSync } from "node:fs";
import { parseConfig } from "/app/src/config.ts";
import { Docker } from "/app/src/docker.ts";
import { listNas, SMB_VERSIONS } from "/app/src/nas.ts";
import { checkStorage } from "/app/src/storage.ts";
const docker = new Docker();
const cfg = (pw) => {
  writeFileSync(`/tmp/${pw.length}`, pw);
  return parseConfig({
    version: 1,
    storage: {
      nas: { type: "smb", server: process.env.SMB, share: "media", user: "loge", passwordFile: `/tmp/${pw.length}` },
      media: "/",
      downloads: "/downloads",
    },
    admin: { passwordFile: "/x" },
  });
};
const found = await listNas(docker, cfg(process.env.PW), "/", SMB_VERSIONS);
const sub = await listNas(docker, cfg(process.env.PW), "/Filme", [found.version]);
const bad = await listNas(docker, cfg("wrong!"), "/", SMB_VERSIONS).catch((e) => e.message);
const c = cfg(process.env.PW);
c.storage.nas.version = found.version;
const test = await checkStorage(docker, c);
console.log(JSON.stringify({ found, sub, bad, test }));
JS
)"
echo "$out" | jq -c '{found: .found | {version, dirs, failed: [.failed[].version]}, bad, test: .test.lines}'
check "SMB 3.1.1 is refused by this server, 3.0 is found" '.found.version == "3.0" and (.found.failed | map(.version)) == ["3.1.1"]' "$out"
check "the share's folders are listed" '.found.dirs == ["Filme"] and .sub.exists and .sub.path == "/Filme"' "$out"
check "a wrong password stops the search and says why" '.bad | test("refused the login")' "$out"
check "the password never shows in an error" "(.bad + ([.found.failed[].error] | join(\" \"))) | contains(\"$PW\") | not" "$out"
check "the write test passes on the share with the found version" '.test.ok == true' "$out"
[ -z "$(docker volume ls -q --filter label=loge.probe=true)" ] || fail "probe volumes were left behind"
pass "no probe volume is left"

# ------------------------------------------------------------------ NFS

out="$(js <<'JS'
import { parseConfig } from "/app/src/config.ts";
import { Docker } from "/app/src/docker.ts";
import { listNas, NFS_VERSIONS, nfsExports } from "/app/src/nas.ts";
const exports = await nfsExports(process.env.NFS);
const c = parseConfig({
  version: 1,
  storage: { nas: { type: "nfs", server: process.env.NFS, export: "/exports/media" }, media: "/", downloads: "/downloads" },
  admin: { passwordFile: "/x" },
});
const found = await listNas(new Docker(), c, "/", NFS_VERSIONS).catch((e) => ({ error: e.message }));
console.log(JSON.stringify({ exports, found }));
JS
)"
echo "$out" | jq -c '{exports, found: .found | {version, dirs, owner, error}}'
check "the exports are listed over the MOUNT protocol" '.exports | map(.path) == ["/exports/media"]' "$out"
# this server has no NFSv4 pseudo-root (the container's / is overlayfs), so v4 does not find the path and v3 mounts
check "v4 does not find the path, v3 mounts and its folders are listed" '.found.version == "3" and .found.dirs == ["Serien"]' "$out"
check "the export's owner is read (fills uid:gid)" '.found.owner.uid == 1000' "$out"

printf '\nall %d NAS checks passed\n' "$N"

#!/bin/bash
# Signs a copy of Loge.app with a Developer ID and packs it into a signed .dmg, on a Mac (docs/release.md, "Signing the Mac app").
#
#   sign-macos.sh --app Loge.app --out NEW_FOLDER --identity SHA1   the 40 digits from: security find-identity -v -p codesigning
#   sign-macos.sh --app Loge.app --out NEW_FOLDER --test            the same way without any certificate, to try it
#
#   --keychain FILE   take the certificate from this keychain only (release.yml: a keychain of the job, deleted after it)
#
# Only a copy is changed. Nothing is uploaded; with --identity Apple's time server gets a hash for each signature.
# build.ts does not call this: it signs "ad hoc" as ever.
set -euo pipefail
export LC_ALL=C
here=$(cd "$(dirname "$0")" && pwd)
# next to this script when both were copied to a Mac without the repository
jit=$here/files/macos/jit.entitlements
[ -f "$jit" ] || jit=$here/jit.entitlements
fail() { echo "not signed: $*" >&2; exit 1; }

app='' out='' identity='' test='' keychain=''
while [ $# -gt 0 ]; do
  case $1 in
    --app) app=${2:-}; shift 2 || fail "--app needs a value" ;;
    --out) out=${2:-}; shift 2 || fail "--out needs a value" ;;
    --identity) identity=${2:-}; shift 2 || fail "--identity needs a value" ;;
    --keychain) keychain=${2:-}; shift 2 || fail "--keychain needs a value" ;;
    --test) test=1; shift ;;
    *) fail "unknown option $1" ;;
  esac
done
[ "$(uname -s)" = Darwin ] || fail "this needs a Mac"
[ -f "$jit" ] || fail "jit.entitlements is missing"
app=${app%/}
[ -f "$app/Contents/MacOS/Loge" ] || fail "--app: no Loge.app at '$app'"
[ -n "$out" ] || fail "--out is missing"
[ ! -e "$out" ] || fail "$out exists already; name a new folder"
if [ -n "$test" ]; then
  [ -z "$identity$keychain" ] || fail "--test takes neither --identity nor --keychain"
  sign=(--sign - --timestamp=none)
else
  [[ $identity =~ ^[0-9A-Fa-f]{40}$ ]] || fail "--identity needs the 40 hexadecimal digits of the certificate, not its name"
  identity=$(tr a-f A-F <<<"$identity")
  from=()
  if [ -n "$keychain" ]; then
    [ -f "$keychain" ] || fail "--keychain: no file $keychain"
    from=("$keychain")
  fi
  grep -q " $identity \"Developer ID Application: " <<<"$(security find-identity -v -p codesigning ${from[@]+"${from[@]}"})" ||
    fail "no valid Developer ID Application certificate $identity with its key in the keychain"
  sign=(--sign "$identity" --timestamp)
  [ -z "$keychain" ] || sign+=(--keychain "$keychain")
fi

version=$(plutil -extract CFBundleShortVersionString raw -o - "$app/Contents/Info.plist")
app=$(cd "$app" && pwd)
mkdir -p "$out"
out=$(cd "$out" && pwd)
# made above, by nobody else: a try that fails leaves nothing that looks like a result
mounted=
trap 'code=$?; [ -z "$mounted" ] || hdiutil detach -quiet -force "$work/mounted" || true; [ $code = 0 ] || rm -rf "$out"' EXIT
work=$out/.work
mkdir -p "$work/image" "$work/mounted"
echo "1/5 copying Loge $version"
ditto "$app" "$work/image/Loge.app"
copy=$work/image/Loge.app
expected='com.apple.security.cs.allow-jit '
if [ -n "$test" ]; then
  # The hardened runtime loads only libraries of the program's own team, and without a certificate there is no team. This
  # one right more is for the try only; what it hides shows in the same step 4 with the certificate.
  plutil -replace 'com\.apple\.security\.cs\.disable-library-validation' -bool true -o "$work/test.entitlements" "$jit"
  jit=$work/test.entitlements
  expected="${expected}com.apple.security.cs.disable-library-validation "
fi
# what a download or the Finder left there; codesign refuses it
xattr -cr "$copy"

echo "2/5 signing every program in it"
programs=$work/programs
find "$copy/Contents" -type f -print0 | while IFS= read -r -d '' f; do
  case $(file -b "$f") in Mach-O*) printf '%s\n' "$f" ;; esac
done >"$programs"
[ -s "$programs" ] || fail "no programs found"
# These two make machine code while they run. Nothing else gets a right, and neither gets another one.
wants() { case ${1#"$copy/Contents/Resources/runtime/"} in node | jellyfin-server/jellyfin) return 0 ;; *) return 1 ;; esac; }
while IFS= read -r f; do
  [ "$f" != "$copy/Contents/MacOS/Loge" ] || continue
  rights=()
  if wants "$f"; then rights=(--entitlements "$jit"); fi
  codesign --force --options runtime "${sign[@]}" ${rights[@]+"${rights[@]}"} "$f" 2>"$work/err" || fail "$(cat "$work/err")"
done <"$programs"
# last, for it seals everything else
codesign --force --options runtime "${sign[@]}" "$copy" 2>"$work/err" || fail "$(cat "$work/err")"

echo "3/5 checking the signatures"
# Every program where it lies in the app, never a copy of it alone: codesign, and Apple's notary service with it, reads the
# folders around a file, too. A file that is fine alone can be "invalid" at its place.
check() {
  local app=$1 team='' f name t got want kind
  codesign --verify --deep --strict "$app" 2>"$work/err" || fail "the app's signature does not hold: $(cat "$work/err")"
  while IFS= read -r f; do
    name=${f#"$copy/"}
    f=$app/$name
    codesign --verify --strict --all-architectures "$f" 2>"$work/err" ||
      fail "$name: the signature does not hold: $(cat "$work/err")"
    codesign -dvvv "$f" 2>"$work/info" || fail "$name: the signature cannot be read"
    kind=$(sed -n 's/^Format=//p' "$work/info")
    if [ "$name" = Contents/MacOS/Loge ]; then
      [[ $kind = 'app bundle with Mach-O '* ]] || fail "$name: is '$kind' and not the app's program"
    else
      [[ $kind = 'Mach-O '* ]] || fail "$name: codesign takes its folder for a bundle ('$kind'); is the folder named like the program?"
    fi
    grep -Eq '^CodeDirectory .*flags=0x[0-9a-f]+\(([a-z-]+,)*runtime' "$work/info" || fail "$name: no hardened runtime"
    t=$(sed -n 's/^TeamIdentifier=//p' "$work/info")
    [ -n "$t" ] || fail "$name: no team"
    [ "$t" = "${team:=$t}" ] || fail "$name: signed by team $t, the others by $team"
    if [ -z "$test" ]; then
      [ "$t" != "not set" ] || fail "$name: no team"
      grep -q '^Authority=Developer ID Application: ' "$work/info" || fail "$name: not signed with a Developer ID"
      grep -q '^Timestamp=' "$work/info" || fail "$name: no time stamp from Apple"
    fi
    codesign -d --entitlements - --xml "$f" >"$work/rights" 2>/dev/null || fail "$name: its rights cannot be read"
    got=$(grep -o '<key>[^<]*</key>' "$work/rights" | sed 's/<[^>]*>//g' | sort | tr '\n' ' ' || true)
    want=
    if wants "$copy/$name"; then want=$expected; fi
    [ "$got" = "$want" ] || fail "$name: has the rights '$got' instead of '$want'"
  done <"$programs"
  echo "    $(wc -l <"$programs" | tr -d ' ') programs at their places, hardened runtime, team $team"
}
check "$copy"

echo "4/5 starting the programs"
r=$copy/Contents/Resources/runtime
# by what it says, for not every one of them ends with 0 after its version
try() {
  local says=$1
  shift
  "$@" >"$work/said" 2>&1 </dev/null || true
  grep -q "$says" "$work/said" || fail "$1 does not run: $(tail -5 "$work/said")"
}
# shellcheck disable=SC2016 # JavaScript
try '^node runs$' "$r/node" -e '
  let n = 0;
  for (let i = 0; i < 2e6; i++) n += i % 7;
  for (const f of process.argv.slice(1)) require(f);
  console.log("node runs");' \
  "$(find "$r/aiostreams" -name better_sqlite3.node | head -1)" \
  "$(find "$r/aiostreams" -name yencode.node | head -1)" \
  "$(find "$r/aiostreams" -path '*darwin-arm64*' -name bcrypt.node | head -1)"
try '^Jellyfin.Server [0-9]' "$r/jellyfin-server/jellyfin" --version
try '^ffmpeg version' "$r/ffmpeg/ffmpeg" -hide_banner -version
try '^ffprobe version' "$r/ffmpeg/ffprobe" -hide_banner -version
try '^Loge is not running$' env LOGE_DESKTOP_DATA="$work/data" "$copy/Contents/MacOS/Loge" status
codesign --verify --deep --strict "$copy" || fail "a program changed the app while it ran"

echo "5/5 the disk image"
ln -s /Applications "$work/image/Applications"
name=Loge_${version}+desktop1_arm64${test:+-test}.dmg
hdiutil create -quiet -volname Loge -srcfolder "$work/image" -format ULMO "$work/$name"
codesign --force "${sign[@]}" "$work/$name" 2>"$work/err" || fail "$(cat "$work/err")"
codesign --verify --strict "$work/$name" || fail "the disk image's signature does not hold"
hdiutil verify -quiet "$work/$name" || fail "the disk image is damaged"
# and once more what is really in the image
hdiutil attach -quiet -readonly -nobrowse -noautoopen -mountpoint "$work/mounted" "$work/$name" || fail "the disk image does not open"
mounted=1
check "$work/mounted/Loge.app"
hdiutil detach -quiet "$work/mounted" || hdiutil detach -quiet -force "$work/mounted" || fail "the disk image stays mounted at $work/mounted"
mounted=
mv "$work/$name" "$out/$name"
mv "$copy" "$out/Loge.app"
rm -rf "$work"
echo "done: $out/$name"
if [ -n "$test" ]; then echo "Only a try: macOS does not trust this signature."; else echo "Signed, not notarised yet: macOS still blocks it after a download."; fi

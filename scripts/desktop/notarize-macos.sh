#!/bin/bash
# Sends a .dmg from sign-macos.sh to Apple's notary service and attaches the answer to it (docs/release.md).
#
#   notarize-macos.sh Loge_….dmg PROFILE   PROFILE: made once with `xcrun notarytool store-credentials PROFILE`
#
# This uploads the whole disk image to Apple. It asks before it does.
set -euo pipefail
export LC_ALL=C
fail() { echo "not notarised: $*" >&2; exit 1; }
[ $# = 2 ] || fail "usage: notarize-macos.sh DMG PROFILE"
dmg=$1 profile=$2
[ -f "$dmg" ] || fail "no file $dmg"
codesign --verify --strict "$dmg" || fail "the disk image is not signed"
info=$(codesign -dvvv "$dmg" 2>&1)
grep -q '^Authority=Developer ID Application: ' <<<"$info" || fail "the disk image is not signed with a Developer ID"
grep -q '^Timestamp=' <<<"$info" || fail "the signature has no time stamp from Apple"
printf 'Upload %s to Apple? Type yes: ' "$(basename "$dmg")"
read -r answer
[ "$answer" = yes ] || fail "nothing was uploaded"
result=$(mktemp)
trap 'rm -f "$result"' EXIT
xcrun notarytool submit "$dmg" --keychain-profile "$profile" --wait --output-format json >"$result" || true
id=$(plutil -extract id raw -o - "$result" 2>/dev/null) || fail "$(cat "$result")"
status=$(plutil -extract status raw -o - "$result" 2>/dev/null || echo unknown)
# also for one that was accepted: warnings of today are refusals of tomorrow
xcrun notarytool log "$id" --keychain-profile "$profile" "$dmg.notary.json" || true
# Apple's reasons in words, the file first
i=0
while m=$(plutil -extract "issues.$i.message" raw -o - "$dmg.notary.json" 2>/dev/null); do
  [ $i != 0 ] || echo "What Apple found:"
  s=$(plutil -extract "issues.$i.severity" raw -o - "$dmg.notary.json" 2>/dev/null || echo note)
  p=$(plutil -extract "issues.$i.path" raw -o - "$dmg.notary.json" 2>/dev/null || echo "the disk image")
  echo "  $s: ${p#*.dmg/}: $m"
  i=$((i + 1))
done
[ "$status" = Accepted ] || fail "Apple says $status (submission $id); all of its answer is in $dmg.notary.json"
xcrun stapler staple "$dmg"
xcrun stapler validate "$dmg"
spctl --assess --type open --context context:primary-signature --verbose=2 "$dmg"
echo "done: $dmg is notarised. Its bytes have changed: take its SHA-256 and make the release's manifest only now."

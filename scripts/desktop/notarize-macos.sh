#!/bin/bash
# Sends a .dmg from sign-macos.sh to Apple's notary service and attaches the answer to it (docs/release.md).
#
#   notarize-macos.sh Loge_….dmg PROFILE   PROFILE: made once with `xcrun notarytool store-credentials PROFILE`
#   notarize-macos.sh [--yes] --key AuthKey.p8 --key-id ID --issuer UUID Loge_….dmg
#                                          an App Store Connect API key instead (release.yml)
#
# This uploads the whole disk image to Apple. It asks before it does; --yes is for release.yml, where a person approved
# the run in the environment "release". What it prints names the team, never the certificate's holder: in CI the log
# is public. Apple's whole answer, which does name them, is left in DMG.notary.json.
set -euo pipefail
export LC_ALL=C
fail() { echo "not notarised: $*" >&2; exit 1; }
usage="usage: notarize-macos.sh DMG PROFILE | notarize-macos.sh [--yes] --key FILE --key-id ID --issuer UUID DMG"

yes='' key='' key_id='' issuer='' args=()
while [ $# -gt 0 ]; do
  case $1 in
    --yes) yes=1; shift ;;
    --key) key=${2:-}; shift 2 || fail "--key needs a value" ;;
    --key-id) key_id=${2:-}; shift 2 || fail "--key-id needs a value" ;;
    --issuer) issuer=${2:-}; shift 2 || fail "--issuer needs a value" ;;
    -*) fail "unknown option $1; $usage" ;;
    *) args+=("$1"); shift ;;
  esac
done
if [ -n "$key$key_id$issuer" ]; then
  if [ ${#args[@]} != 1 ] || [ -z "$key" ] || [ -z "$key_id" ] || [ -z "$issuer" ]; then fail "$usage"; fi
  [ -f "$key" ] || fail "--key: no file $key"
  auth=(--key "$key" --key-id "$key_id" --issuer "$issuer")
else
  [ ${#args[@]} = 2 ] || fail "$usage"
  auth=(--keychain-profile "${args[1]}")
fi
dmg=${args[0]}
[ -f "$dmg" ] || fail "no file $dmg"
codesign --verify --strict "$dmg" || fail "the disk image is not signed"
info=$(codesign -dvvv "$dmg" 2>&1)
grep -q '^Authority=Developer ID Application: ' <<<"$info" || fail "the disk image is not signed with a Developer ID"
grep -q '^Timestamp=' <<<"$info" || fail "the signature has no time stamp from Apple"
if [ -z "$yes" ]; then
  printf 'Upload %s to Apple? Type yes: ' "$(basename "$dmg")"
  read -r answer
  [ "$answer" = yes ] || fail "nothing was uploaded"
fi
result=$(mktemp)
trap 'rm -f "$result"' EXIT
# Apple usually answers within minutes; an hour is the end, then the submission's id says where to look
xcrun notarytool submit "$dmg" "${auth[@]}" --wait --timeout 1h --output-format json >"$result" || true
id=$(plutil -extract id raw -o - "$result" 2>/dev/null) || fail "notarytool gave no submission: $(plutil -extract message raw -o - "$result" 2>/dev/null || echo 'no answer')"
status=$(plutil -extract status raw -o - "$result" 2>/dev/null || echo unknown)
# also for one that was accepted: warnings of today are refusals of tomorrow
xcrun notarytool log "$id" "${auth[@]}" "$dmg.notary.json" >/dev/null || true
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
xcrun stapler staple -q "$dmg" || fail "the ticket does not staple"
xcrun stapler validate -q "$dmg" || fail "the stapled ticket does not hold"
# Gatekeeper's verdict, with the holder's name taken out of "origin="
assess=$(spctl --assess --type open --context context:primary-signature --verbose=2 "$dmg" 2>&1) || fail "Gatekeeper refuses it: $(sed -E 's/Developer ID Application: .* \(([A-Z0-9]{10})\)/Developer ID Application (\1)/' <<<"$assess")"
sed -E 's/Developer ID Application: .* \(([A-Z0-9]{10})\)/Developer ID Application (\1)/' <<<"$assess"
echo "done: $dmg is notarised. Its bytes have changed: take its SHA-256 and make the release's manifest only now."

#!/usr/bin/env bash
# Pull the images a CI job needs before its test starts, so that a busy registry (rate limit, 5xx, a dropped connection)
# delays the job instead of failing the test in the middle. Only the pull is repeated, never a test.
#
#   scripts/pull-images.sh NAME...        a name in versions.json (jellyfin), or an image (alpine:3.22)
#
# Each image gets four tries, 10, 30 and 60 s apart (PULL_WAITS). An image that does not exist fails at once.
set -euo pipefail

VERSIONS="$(dirname "$0")/../versions.json"
read -ra WAITS <<<"${PULL_WAITS:-10 30 60}"

for name in "$@"; do
  ref="$name"
  if [[ $name != *:* ]]; then
    ref="$(jq -r --arg n "$name" '.images[$n] // empty' "$VERSIONS")"
    [ -n "$ref" ] || { echo "no image \"$name\" in versions.json" >&2; exit 2; }
  fi
  for pause in "${WAITS[@]}" ""; do
    if out="$(docker pull -q "$ref" 2>&1)"; then
      echo "pulled $ref"
      break
    fi
    echo "$ref: $out" >&2
    if [ -z "$pause" ] || grep -qiE 'not found|manifest unknown|invalid reference' <<<"$out"; then
      echo "could not pull $ref" >&2
      exit 1
    fi
    echo "trying again in $pause s" >&2
    sleep "$pause"
  done
done

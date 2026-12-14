#!/usr/bin/env bash
# Fetch the latest unsigned tvOS .ipa from GitHub Actions / Releases
# and optionally stage it on a remote host for sideloading.
set -euo pipefail

REPO="${NUVIO_REPO:-pacoonrox/NuvioTVOS}"
REMOTE_HOST="${REMOTE_HOST:-}"
OUT_DIR="${OUT_DIR:-$HOME/Downloads/tvos-ipa}"
MODE="${1:-latest-release}" # latest-release | latest-run

mkdir -p "$OUT_DIR"
rm -f "$OUT_DIR"/*.ipa

echo "==> Fetching unsigned tvOS IPA from ${REPO} (mode: ${MODE})..."
if [[ "$MODE" == "latest-run" ]]; then
  RUN_ID="$(gh run list -R "$REPO" --workflow="build-tvos-ipa.yml" --status=success --limit 1 --json databaseId --jq '.[0].databaseId')"
  if [[ -z "$RUN_ID" || "$RUN_ID" == "null" ]]; then
    echo "Error: No successful build-tvos-ipa.yml run found yet." >&2
    exit 1
  fi
  gh run download "$RUN_ID" -R "$REPO" -n "NuvioTV-unsigned-ipa" -D "$OUT_DIR"
else
  TAG="$(gh release list -R "$REPO" --limit 1 --json tagName --jq '.[0].tagName')"
  if [[ -z "$TAG" || "$TAG" == "null" ]]; then
    exec "$0" latest-run
  fi
  gh release download "$TAG" -R "$REPO" -p "*.ipa" -D "$OUT_DIR" --clobber
fi

IPA_FILE="$(ls -1 "$OUT_DIR"/*-unsigned-release.ipa "$OUT_DIR"/*.ipa 2>/dev/null | head -n 1)"
if [[ -z "$IPA_FILE" || ! -f "$IPA_FILE" ]]; then
  echo "Error: No .ipa file found in $OUT_DIR" >&2
  exit 1
fi

echo "==> Downloaded: $IPA_FILE ($(du -h "$IPA_FILE" | cut -f1))"

if [[ -n "$REMOTE_HOST" ]]; then
  ssh "$REMOTE_HOST" "mkdir -p ~/ipas"
  scp "$IPA_FILE" "${REMOTE_HOST}:~/ipas/$(basename "$IPA_FILE")"
  echo "==> Staged to ${REMOTE_HOST}:~/ipas/$(basename "$IPA_FILE")"
fi

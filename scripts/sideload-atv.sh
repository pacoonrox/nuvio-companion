#!/usr/bin/env bash
# Fetch the latest unsigned tvOS .ipa from GitHub Actions / Releases (pacoonrox/NuvioTVOS)
# and stage it on the NAS (192.168.1.237) for signing & sideloading via atvloadly.
set -euo pipefail

REPO="${NUVIO_REPO:-pacoonrox/NuvioTVOS}"
NAS_HOST="${NAS_HOST:-david@192.168.1.237}"
ATVLOADLY_URL="${ATVLOADLY_URL:-http://192.168.1.237:5533}"
OUT_DIR="${OUT_DIR:-$HOME/Downloads/nuvio-ipa}"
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
  echo "==> Downloading artifact from run #${RUN_ID}..."
  gh run download "$RUN_ID" -R "$REPO" -n "NuvioTV-unsigned-ipa" -D "$OUT_DIR"
else
  TAG="$(gh release list -R "$REPO" --limit 1 --json tagName --jq '.[0].tagName')"
  if [[ -z "$TAG" || "$TAG" == "null" ]]; then
    echo "No release found; falling back to latest successful workflow run..."
    exec "$0" latest-run
  fi
  echo "==> Downloading release ${TAG}..."
  gh release download "$TAG" -R "$REPO" -p "*.ipa" -D "$OUT_DIR" --clobber
fi

IPA_FILE="$(ls -1 "$OUT_DIR"/*-unsigned-release.ipa "$OUT_DIR"/*.ipa 2>/dev/null | head -n 1)"
if [[ -z "$IPA_FILE" || ! -f "$IPA_FILE" ]]; then
  echo "Error: No .ipa file found in $OUT_DIR" >&2
  exit 1
fi

echo "==> Downloaded: $IPA_FILE ($(du -h "$IPA_FILE" | cut -f1))"

echo "==> Checking atvloadly on NAS (${ATVLOADLY_URL})..."
HTTP_CODE="$(curl -s -o /dev/null -w '%{http_code}' "${ATVLOADLY_URL}/healthcheck" || true)"
echo "    atvloadly /healthcheck -> HTTP ${HTTP_CODE}"

echo "==> Staging IPA on NAS (${NAS_HOST}:~/nuvio-ipas/)..."
ssh "$NAS_HOST" "mkdir -p ~/nuvio-ipas"
scp "$IPA_FILE" "${NAS_HOST}:~/nuvio-ipas/$(basename "$IPA_FILE")"

echo ""
echo "Ready to sign & install onto your Apple TV(s):"
echo "  1. Local IPA:  $IPA_FILE"
echo "  2. NAS copy:   ${NAS_HOST}:~/nuvio-ipas/$(basename "$IPA_FILE")"
echo "  3. Open atvloadly UI: ${ATVLOADLY_URL}"
echo "     Upload $(basename "$IPA_FILE") to sign and push to your paired Apple TVs."
echo "  4. In NuvioTVOS on Apple TV -> Settings -> Addons -> Add Addon:"
echo "     http://192.168.1.237:7080/manifest.json"

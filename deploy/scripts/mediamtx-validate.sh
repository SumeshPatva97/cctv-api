#!/usr/bin/env bash
# Validates docker/mediamtx/mediamtx.yml with the pinned gateway image and the same MTX_*
# overrides, user and read-only root filesystem as the "mediamtx" service of the stack.
set -Eeuo pipefail
cd "$(dirname "$0")/.."
. scripts/lib.sh

IMAGE=$(pinned_image mediamtx)
[ -n "$IMAGE" ] || { annotate "mediamtx validate" "gateway image not found in docker-compose.prod.yml"; exit 1; }

run_annotated "mediamtx --validate-conf failed" docker run --rm --read-only --user 65534:65534 \
    --cap-drop ALL --security-opt no-new-privileges:true \
    -e 'MTX_AUTHHTTPADDRESS=http://mediamtx:ci-secret_0123456789@api:4000/internal/mediamtx/auth' \
    -e MTX_APIADDRESS=:9997 \
    -e MTX_WEBRTCALLOWORIGINS=https://app.cctv.test \
    -e MTX_WEBRTCADDITIONALHOSTS=203.0.113.10 \
    -e MTX_LOGLEVEL=info \
    -v "$PWD/../docker/mediamtx/mediamtx.yml:/mediamtx.yml:ro" \
    "$IMAGE" --validate-conf=/mediamtx.yml
echo "mediamtx.yml is valid in $IMAGE"

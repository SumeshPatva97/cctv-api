#!/usr/bin/env bash
# `nginx -t` for the reverse-proxy configuration, inside the exact image the stack uses
# (no nginx needed on the host). Renders the templates with test host names and a throwaway
# self-signed certificate. Used by CI; also runnable on any machine with Docker + openssl.
set -Eeuo pipefail
cd "$(dirname "$0")/.."
. scripts/lib.sh

IMAGE=$(awk '$1 == "image:" && $2 ~ /nginx-unprivileged/ { print $2; exit }' docker-compose.prod.yml)
[ -n "$IMAGE" ] || { annotate "nginx -t" "proxy image not found in docker-compose.prod.yml"; exit 1; }

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=app.cctv.test" \
  -addext "subjectAltName=DNS:app.cctv.test,DNS:api.cctv.test,DNS:stream.cctv.test" \
  -keyout "$WORK/privkey.pem" -out "$WORK/fullchain.pem" 2>/dev/null
chmod 755 "$WORK" && chmod 644 "$WORK"/*.pem

if docker run --rm \
    -e APP_HOST=app.cctv.test -e API_HOST=api.cctv.test -e STREAM_HOST=stream.cctv.test \
    -e MONITORING_ALLOW=127.0.0.1/32 \
    -e 'NGINX_ENVSUBST_FILTER=^(APP_HOST|API_HOST|STREAM_HOST|MONITORING_ALLOW)$' \
    -v "$PWD/nginx/nginx.conf:/etc/nginx/nginx.conf:ro" \
    -v "$PWD/nginx/templates:/etc/nginx/templates:ro" \
    -v "$PWD/nginx/snippets:/etc/nginx/snippets:ro" \
    -v "$WORK:/etc/nginx/tls:ro" \
    "$IMAGE" nginx -t > "$WORK/out.txt" 2>&1; then
  cat "$WORK/out.txt"
  echo "nginx -t passed in $IMAGE"
else
  cat "$WORK/out.txt"
  annotate_file "nginx -t failed" "$WORK/out.txt" 25
  exit 1
fi

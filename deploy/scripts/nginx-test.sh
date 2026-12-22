#!/usr/bin/env bash
# `nginx -t` for the reverse-proxy configuration, inside the exact image the stack uses
# (no nginx needed on the host). Renders the templates with test host names and a throwaway
# self-signed certificate. Used by CI; also runnable on any machine with Docker + openssl.
set -Eeuo pipefail
cd "$(dirname "$0")/.."
. scripts/lib.sh

IMAGE=$(pinned_image '^nginx:')
[ -n "$IMAGE" ] || { annotate "nginx -t" "proxy image not found in docker-compose.prod.yml"; exit 1; }

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=app.cctv.test" \
  -addext "subjectAltName=DNS:app.cctv.test,DNS:api.cctv.test,DNS:stream.cctv.test" \
  -keyout "$WORK/privkey.pem" -out "$WORK/fullchain.pem" 2>/dev/null
chmod 755 "$WORK" && chmod 644 "$WORK"/*.pem

# Same mounts, variables, user and read-only root filesystem as the "proxy" service. The
# command must be `nginx …`: the image's entrypoint renders the templates into
# /etc/nginx/conf.d only then. `-T` tests the configuration AND dumps it, so an unrendered
# template (which would make a plain `nginx -t` pass vacuously) is detected below.
dump() {
  docker run --rm --read-only --user 101:101 \
    --tmpfs /tmp --tmpfs /etc/nginx/conf.d:uid=101,gid=101,mode=0755 \
    --cap-drop ALL --security-opt no-new-privileges:true \
    -e APP_HOST=app.cctv.test -e API_HOST=api.cctv.test -e STREAM_HOST=stream.cctv.test \
    -e MONITORING_ALLOW=127.0.0.1/32 \
    -e 'NGINX_ENVSUBST_FILTER=^(APP_HOST|API_HOST|STREAM_HOST|MONITORING_ALLOW)$' \
    -v "$PWD/nginx/nginx.conf:/etc/nginx/nginx.conf:ro" \
    -v "$PWD/nginx/templates:/etc/nginx/templates:ro" \
    -v "$PWD/nginx/snippets:/etc/nginx/snippets:ro" \
    -v "$WORK:/etc/nginx/tls:ro" \
    "$IMAGE" nginx -T
}

if ! dump > "$WORK/dump.txt" 2>&1; then
  cat "$WORK/dump.txt"
  annotate_file "nginx -t failed" "$WORK/dump.txt" 25
  exit 1
fi
grep -E 'syntax is ok|test is successful' "$WORK/dump.txt" || true

for expected in \
  'server_name app.cctv.test api.cctv.test stream.cctv.test;' \
  'server_name app.cctv.test;' \
  'server_name api.cctv.test;' \
  'server_name stream.cctv.test;' \
  'allow 127.0.0.1/32;' \
  'ssl_reject_handshake on;' \
  'location /socket.io/'; do
  if ! grep -qF "$expected" "$WORK/dump.txt"; then
    annotate "nginx -t" "rendered configuration lacks: $expected"
    exit 1
  fi
done
# Check only the rendered server blocks for leftovers: the image's own mime.types etc. are fine.
if sed -n '/# configuration file \/etc\/nginx\/conf.d\//,$p' "$WORK/dump.txt" | grep -n '\${' > "$WORK/leftover.txt"; then
  annotate_file "nginx -t: unsubstituted \${VAR} in the rendered configuration" "$WORK/leftover.txt" 10
  exit 1
fi
echo "nginx -t passed in $IMAGE (templates rendered: app, api, stream)"

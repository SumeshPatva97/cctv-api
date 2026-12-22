#!/usr/bin/env bash
# Boots the complete production stack (docker-compose.prod.yml + docker-compose.db.yml) from
# locally built images, runs the release step exactly as the runbook describes, and probes the
# result through the reverse proxy. This is the only place where the deploy files are really
# executed (the authoring machine has no Docker), so it is deliberately thorough.
#
#   API_IMAGE=cctv-api:ci WEB_IMAGE=cctv-admin-panel:ci bash deploy/scripts/stack-smoke.sh
#
# Needs: docker (compose v2), openssl, curl. Uses only generated throwaway secrets, a
# self-signed certificate and the reserved host names *.cctv.test. Leaves nothing behind.
set -Euo pipefail
cd "$(dirname "$0")/.."
. scripts/lib.sh

: "${API_IMAGE:?set API_IMAGE}" "${WEB_IMAGE:?set WEB_IMAGE}"

WORK=$(mktemp -d)
ENV_FILE="$WORK/env"
FAILURES="$WORK/failures.txt"
: > "$FAILURES"
C=(docker compose --env-file "$ENV_FILE" -f docker-compose.prod.yml -f docker-compose.db.yml)

note() { echo "── $*"; }
fail() { echo "FAIL: $*"; echo "$*" >> "$FAILURES"; }

finish() {
  local status=$?
  if [ -s "$FAILURES" ] || [ "$status" -ne 0 ]; then
    [ -s "$FAILURES" ] || echo "script aborted with exit code $status" >> "$FAILURES"
    annotate_file "Production stack smoke: failed checks" "$FAILURES" 40
    "${C[@]}" ps -a --format '{{.Service}} {{.State}} {{.Status}}' > "$WORK/ps.txt" 2>&1 || true
    annotate_file "Production stack smoke: container states" "$WORK/ps.txt" 20
    for service in migrate api proxy web mediamtx redis postgres; do
      "${C[@]}" --profile release logs --no-color --no-log-prefix --tail 25 "$service" > "$WORK/log-$service.txt" 2>&1 || true
      # Only the services that look unhealthy, to stay inside the annotation limit.
      if grep -Eiq 'error|fatal|denied|refus|invalid|emerg|cannot|not found|unhealthy' "$WORK/log-$service.txt"; then
        annotate_file "Production stack smoke: logs of $service" "$WORK/log-$service.txt" 25
      fi
    done
    status=1
  fi
  "${C[@]}" --profile release down --volumes --remove-orphans > /dev/null 2>&1 || true
  rm -rf "$WORK"
  exit "$status"
}
trap finish EXIT

# ── 1. Environment file: the committed example with generated values ────────────────────────
set_var() { # <KEY> <value>   (replaces the KEY= line of the env file, or appends it)
  awk -v key="$1" -v value="$2" '
    BEGIN { n = length(key) + 1 }
    substr($0, 1, n) == key "=" { print key "=" value; found = 1; next }
    { print }
    END { if (!found) print key "=" value }' "$ENV_FILE" > "$ENV_FILE.tmp" && mv "$ENV_FILE.tmp" "$ENV_FILE"
}
cp .env.production.example "$ENV_FILE"

mkdir -p "$WORK/tls" "$WORK/acme/.well-known/acme-challenge"
echo "acme-probe-ok" > "$WORK/acme/.well-known/acme-challenge/ci-probe"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=app.cctv.test" \
  -addext "subjectAltName=DNS:app.cctv.test,DNS:api.cctv.test,DNS:stream.cctv.test" \
  -keyout "$WORK/tls/privkey.pem" -out "$WORK/tls/fullchain.pem" 2> /dev/null
chmod -R a+rX "$WORK"

APP_DB_PASSWORD=$(rand 24)
MIGRATOR_DB_PASSWORD=$(rand 24)
ADMIN_EMAIL=admin@cctv.test
ADMIN_PASSWORD="Ci-$(rand 18)-9a"

set_var API_IMAGE "$API_IMAGE"
set_var WEB_IMAGE "$WEB_IMAGE"
set_var APP_HOST app.cctv.test
set_var API_HOST api.cctv.test
set_var STREAM_HOST stream.cctv.test
set_var TLS_CERT_DIR "$WORK/tls"
set_var ACME_WEBROOT "$WORK/acme"
set_var MONITORING_ALLOW 127.0.0.1/32
set_var DATABASE_URL "postgresql://cctv_app:${APP_DB_PASSWORD}@postgres:5432/cctv_crm?sslmode=disable&connection_limit=5"
set_var MIGRATE_DATABASE_URL "postgresql://cctv_migrator:${MIGRATOR_DB_PASSWORD}@postgres:5432/cctv_crm?sslmode=disable"
set_var POSTGRES_ADMIN_PASSWORD "$(rand 24)"
set_var CCTV_MIGRATOR_DB_PASSWORD "$MIGRATOR_DB_PASSWORD"
set_var CCTV_APP_DB_PASSWORD "$APP_DB_PASSWORD"
set_var REDIS_PASSWORD "$(rand 24)"
set_var AUTH_ACCESS_SECRET "$(rand 48)"
set_var AUTH_REFRESH_SECRET "$(rand 48)"
set_var ENCRYPTION_KEY_V1 "$(openssl rand -base64 32)"
set_var MEDIAMTX_AUTH_SHARED_SECRET "$(rand 48)"
set_var STREAMING_ENABLED true
set_var MEDIAMTX_PUBLIC_HOSTS 127.0.0.1
set_var CAMERA_ALLOWED_CIDRS 10.0.0.0/8

if grep -n '<[A-Z_ ]*>' "$ENV_FILE" | grep -v '^[0-9]*:#' > "$WORK/placeholders.txt"; then
  fail "placeholders left in the generated env file: $(cut -d= -f1 "$WORK/placeholders.txt" | tr '\n' ' ')"
  exit 1
fi

# ── 2. Database, release step, least-privilege proof, administrator bootstrap ───────────────
note "starting PostgreSQL (overlay)"
run_annotated "stack: postgres did not become healthy" "${C[@]}" up -d --wait --wait-timeout 120 postgres || exit 1

note "release step: prisma migrate deploy + grants (service migrate, role cctv_migrator)"
run_annotated "stack: release step (migrate) failed" "${C[@]}" --profile release run --rm migrate || exit 1

note "least-privilege verification as cctv_app (password authentication over TCP)"
if ! "${C[@]}" exec -T -e PGPASSWORD="$APP_DB_PASSWORD" postgres \
     psql -h 127.0.0.1 -U cctv_app -d cctv_crm -v ON_ERROR_STOP=1 -f - \
     < sql/verify-least-privilege.sql > "$WORK/verify.txt" 2>&1; then
  cat "$WORK/verify.txt"
  annotate_file "stack: least-privilege verification failed" "$WORK/verify.txt" 30
  fail "verify-least-privilege.sql failed as cctv_app"
else
  grep -c 'denied (42501)' "$WORK/verify.txt" | sed 's/^/forbidden statements denied: /'
fi

note "administrator bootstrap (guarded production seed, runtime role)"
run_annotated "stack: production bootstrap seed failed" "${C[@]}" run --rm --no-deps \
  -e ALLOW_PRODUCTION_SEED=bootstrap -e "BOOTSTRAP_ORGANIZATION_NAME=CI Organization" \
  -e BOOTSTRAP_ORGANIZATION_TIMEZONE=UTC -e "BOOTSTRAP_ADMIN_EMAIL=$ADMIN_EMAIL" \
  -e "BOOTSTRAP_ADMIN_PASSWORD=$ADMIN_PASSWORD" api node dist/seed/run.js || fail "bootstrap seed failed"

note "the seed refuses to run in production without the explicit switch"
if "${C[@]}" run --rm --no-deps api node dist/seed/run.js > "$WORK/seed-refuse.txt" 2>&1; then
  fail "production seed ran without ALLOW_PRODUCTION_SEED=bootstrap"
elif ! grep -q 'Refusing to seed a production database' "$WORK/seed-refuse.txt"; then
  # It must be the guard that says no — not a crash or a rejected configuration.
  fail "production seed failed for another reason than its guard: $(tail -n 3 "$WORK/seed-refuse.txt" | tr '\n' ' ' | cut -c1-240)"
fi

# ── 3. The stack ────────────────────────────────────────────────────────────────────────────
note "starting redis, mediamtx, api, web, proxy"
run_annotated "stack: up --wait failed" "${C[@]}" up -d --wait --wait-timeout 180 || exit 1
"${C[@]}" ps -a

CURL=(curl -sS --max-time 20 --cacert "$WORK/tls/fullchain.pem"
  --resolve app.cctv.test:443:127.0.0.1 --resolve api.cctv.test:443:127.0.0.1
  --resolve stream.cctv.test:443:127.0.0.1 --resolve other.cctv.test:443:127.0.0.1
  --resolve app.cctv.test:80:127.0.0.1 --resolve api.cctv.test:80:127.0.0.1)

# expect <name> <expected status regex> <curl args…>   (body → $WORK/body, headers → $WORK/headers)
expect() {
  local name=$1 want=$2 got
  shift 2
  got=$("${CURL[@]}" -o "$WORK/body" -D "$WORK/headers" -w '%{http_code}' "$@" 2> "$WORK/curl-error") || got="curl-error:$(tr '\n' ' ' < "$WORK/curl-error" | cut -c1-120)"
  if [[ "$got" =~ ^($want)$ ]]; then
    echo "ok   $name → $got"
  else
    fail "$name: expected HTTP $want, got $got; body: $(head -c 200 "$WORK/body" 2> /dev/null | tr '\n' ' ')"
  fi
}
header_has() { # <name> <case-insensitive regex over the response headers of the last request>
  grep -Eiq "$2" "$WORK/headers" && echo "ok   $1" || fail "$1: no header matching /$2/"
}

note "HTTP → HTTPS, ACME challenge, unknown hosts"
expect "http redirect" 301 http://app.cctv.test/some/path
header_has "redirect target is https" '^location: https://app\.cctv\.test/some/path'
expect "acme challenge over plain http" 200 http://api.cctv.test/.well-known/acme-challenge/ci-probe
grep -q acme-probe-ok "$WORK/body" || fail "acme challenge body is not the webroot file"
if "${CURL[@]}" -o /dev/null https://other.cctv.test/ 2> /dev/null; then
  fail "unknown TLS host name was served (ssl_reject_handshake expected)"
else
  echo "ok   unknown SNI: TLS handshake refused"
fi

note "web application"
expect "app index" 200 https://app.cctv.test/
header_has "CSP connect-src carries the API, WebSocket and stream origins" \
  "^content-security-policy: .*connect-src 'self' https://api\.cctv\.test wss://api\.cctv\.test https://stream\.cctv\.test;"
header_has "HSTS on the app host" '^strict-transport-security: max-age=31536000'
header_has "clickjacking protection" "^x-frame-options: DENY"
header_has "index.html is revalidated" '^cache-control: no-cache'
expect "SPA deep link falls back to index.html" 200 https://app.cctv.test/attendance/team
expect "missing hashed asset is a real 404" 404 https://app.cctv.test/assets/does-not-exist.js
expect "app host accepts no POST" 405 -X POST https://app.cctv.test/

note "API through the proxy"
expect "liveness is public" 200 https://api.cctv.test/health/live
header_has "exactly one HSTS header on API responses" '^strict-transport-security: max-age=31536000'
[ "$(grep -ci '^strict-transport-security:' "$WORK/headers")" = "1" ] || fail "duplicate HSTS header on the API host"
expect "readiness is not public" 404 https://api.cctv.test/health/ready
expect "/internal/ is not routed (exact case)" 404 -X POST -H 'Content-Type: application/json' -d '{}' https://api.cctv.test/internal/mediamtx/auth
expect "/internal/ is not routed (other case)" 404 -X POST -H 'Content-Type: application/json' -d '{}' https://api.cctv.test/INTERNAL/MediaMTX/auth
expect "dot segments are refused" 400 --path-as-is -X POST https://api.cctv.test/api/v1/../../internal/mediamtx/auth
expect "encoded dot segments are refused" 400 --path-as-is -X POST https://api.cctv.test/api/v1/%2e%2e/%2e%2e/internal/mediamtx/auth
expect "double slash is refused" 400 --path-as-is -X POST https://api.cctv.test//internal/mediamtx/auth
# The case that matters: nginx would merge the slashes, match the /api/v1/ allowlist entry and
# forward the ORIGINAL path to the API.
expect "double slash in front of the API prefix is refused" 400 --path-as-is https://api.cctv.test//api/v1/users
expect "double slash inside an API path is refused" 400 --path-as-is https://api.cctv.test/api/v1//users
expect "API documentation and unknown roots are not routed" 404 https://api.cctv.test/
head -c 300000 /dev/zero | tr '\0' 'a' > "$WORK/big-body"
expect "oversized body is refused by the proxy" 413 -X POST -H 'Content-Type: application/json' \
  --data-binary "@$WORK/big-body" https://api.cctv.test/api/v1/auth/login
expect "anonymous API call" 401 https://api.cctv.test/api/v1/users

note "sign-in through the proxy (cookies must be Secure + HttpOnly)"
JAR="$WORK/jar"
expect "csrf token" 200 -c "$JAR" -H 'Origin: https://app.cctv.test' https://api.cctv.test/api/v1/auth/csrf
header_has "CORS allows exactly the app origin" '^access-control-allow-origin: https://app\.cctv\.test'
CSRF=$(sed -n 's/.*"csrfToken":"\([^"]*\)".*/\1/p' "$WORK/body")
expect "login of the bootstrap administrator" 200 -b "$JAR" -c "$JAR" -X POST \
  -H 'Origin: https://app.cctv.test' -H 'Content-Type: application/json' -H "X-CSRF-Token: $CSRF" \
  -d "{\"email\":\"$ADMIN_EMAIL\",\"password\":\"$ADMIN_PASSWORD\"}" https://api.cctv.test/api/v1/auth/login
if grep -i '^set-cookie: cctv_at=' "$WORK/headers" | grep -qi 'secure' && grep -i '^set-cookie: cctv_at=' "$WORK/headers" | grep -qi 'httponly'; then
  echo "ok   access cookie is Secure and HttpOnly"
else
  fail "access cookie lacks Secure/HttpOnly: $(grep -i '^set-cookie: cctv_at=' "$WORK/headers" | sed 's/=[^;]*/=<redacted>/' | cut -c1-160)"
fi
expect "session works (GET /auth/me)" 200 -b "$JAR" https://api.cctv.test/api/v1/auth/me
expect "foreign origin is refused on mutations" 403 -b "$JAR" -X POST -H 'Origin: https://evil.cctv.test' \
  -H 'Content-Type: application/json' -H "X-CSRF-Token: $CSRF" -d '{}' https://api.cctv.test/api/v1/auth/logout
expect "Socket.IO handshake reaches the API" '200|400|401|403' -b "$JAR" -H 'Origin: https://app.cctv.test' \
  "https://api.cctv.test/socket.io/?EIO=4&transport=polling"

note "stream host → MediaMTX (signalling only)"
expect "WHEP for an unknown camera path reaches the gateway" '400|401' -X POST -H 'Content-Type: application/sdp' \
  -H 'Origin: https://app.cctv.test' --data-binary 'v=0' https://stream.cctv.test/cam_0123456789abcdef0123456789abcdef/whep
expect "gateway pages other than WHEP are not routed" 404 https://stream.cctv.test/cam_0123456789abcdef0123456789abcdef/
expect "gateway root is not routed" 404 https://stream.cctv.test/

note "readiness from inside the API container (database, redis, gateway → hook → API)"
READY=$("${C[@]}" exec -T api node -e "fetch('http://127.0.0.1:4000/health/ready').then((r) => r.text()).then((t) => console.log(t))" 2>&1)
echo "$READY"
for check in '"database":"ok"' '"redis":"ok"' '"streaming":"ok"'; do
  [[ "$READY" == *"$check"* ]] || fail "readiness lacks $check: $(echo "$READY" | cut -c1-200)"
done

note "nothing but 80, 443 and 8189 is reachable on the host"
for port in 4000 5432 6379 8080 8889 9997; do
  if (exec 3<> "/dev/tcp/127.0.0.1/$port") 2> /dev/null; then
    fail "port $port is reachable on the host"
  fi
done
echo "ok   4000 5432 6379 8080 8889 9997 are closed"

note "containers: non-root user, read-only root filesystem"
for service in api redis mediamtx web proxy postgres; do
  id=$("${C[@]}" ps -q "$service")
  ro=$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}}' "$id")
  user=$(docker inspect -f '{{.Config.User}}' "$id")
  case "$user" in '' | 0 | root | 0:*) fail "$service runs as root (Config.User='$user')" ;; esac
  [ "$ro" = "true" ] || fail "$service root filesystem is writable"
  echo "ok   $service user=$user read-only=$ro"
done

note "graceful shutdown of the API on SIGTERM"
api_id=$("${C[@]}" ps -q api)
start=$(date +%s)
"${C[@]}" stop api > /dev/null 2>&1
code=$(docker inspect -f '{{.State.ExitCode}}' "$api_id")
took=$(( $(date +%s) - start ))
if [ "$code" = "0" ] && [ "$took" -le 15 ]; then
  echo "ok   API exited 0 after ${took}s"
else
  fail "API did not stop gracefully: exit code $code after ${took}s"
fi

if [ -s "$FAILURES" ]; then
  echo "Production stack smoke FAILED: $(wc -l < "$FAILURES") check(s)"
  exit 1
fi
echo "Production stack smoke passed"

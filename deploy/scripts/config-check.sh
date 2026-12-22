#!/usr/bin/env bash
# Static checks of the compose files with the real `docker compose` (no container is started):
# they render with the committed example env file, publish only the intended ports, harden
# every service and pin every third-party image by digest. Used by CI.
set -Euo pipefail
cd "$(dirname "$0")/.."
. scripts/lib.sh

ENV=(--env-file .env.production.example)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
status=0

run_annotated "compose config: docker-compose.prod.yml" \
  docker compose "${ENV[@]}" -f docker-compose.prod.yml config --quiet || status=1
run_annotated "compose config: prod + docker-compose.db.yml" \
  docker compose "${ENV[@]}" -f docker-compose.prod.yml -f docker-compose.db.yml config --quiet || status=1
run_annotated "compose config: development docker-compose.yml" \
  env MEDIAMTX_AUTH_SHARED_SECRET=ci docker compose -f ../docker-compose.yml --profile redis --profile mediamtx config --quiet || status=1
[ "$status" -eq 0 ] || exit 1

docker compose "${ENV[@]}" -f docker-compose.prod.yml -f docker-compose.db.yml --profile release \
  config --format json > "$WORK/stack.json" 2> "$WORK/err.txt" || { annotate_file "compose config --format json" "$WORK/err.txt"; exit 1; }

# 1. Published ports: the reverse proxy (80, 443) and the ICE port of the media gateway. Nothing else.
published=$(jq -r '[.services | to_entries[] | .key as $s | (.value.ports // [])[] | "\($s):\(.published)/\(.protocol)"] | sort | join(" ")' "$WORK/stack.json")
echo "published ports: $published"
expected="mediamtx:8189/tcp mediamtx:8189/udp proxy:443/tcp proxy:80/tcp"
if [ "$published" != "$expected" ]; then
  annotate "Unexpected published ports" "got '$published', expected '$expected'"
  status=1
fi

# 2. Hardening on every service: read-only root fs, no capabilities, no-new-privileges, limits.
bad=$(jq -r '.services | to_entries[]
        | select((.value.read_only != true)
                 or (((.value.cap_drop // []) | index("ALL")) == null)
                 or (((.value.security_opt // []) | index("no-new-privileges:true")) == null)
                 or (.value.mem_limit == null) or (.value.pids_limit == null) or (.value.cpus == null))
        | .key' "$WORK/stack.json" | tr '\n' ' ')
if [ -n "$bad" ]; then
  annotate "Service without the hardening flags or resource limits" "$bad"
  status=1
fi

# 3. Explicit non-root user wherever the image does not already default to one.
for service in api migrate redis mediamtx proxy postgres; do
  user=$(jq -r --arg s "$service" '.services[$s].user // ""' "$WORK/stack.json")
  case "$user" in '' | 0 | root | 0:*) annotate "Service runs as root" "$service (user='$user')"; status=1 ;; esac
done

# 4. Third-party images are pinned by digest; ours are injected (API_IMAGE / WEB_IMAGE).
floating=$(jq -r '.services | to_entries[] | select(.key != "api" and .key != "migrate" and .key != "web")
                  | select(.value.image | contains("@sha256:") | not) | "\(.key)=\(.value.image)"' "$WORK/stack.json" | tr '\n' ' ')
if [ -n "$floating" ]; then
  annotate "Image not pinned by digest" "$floating"
  status=1
fi

# 5. The API and the release step never share a database role.
api_db=$(jq -r '.services.api.environment.DATABASE_URL' "$WORK/stack.json")
migrate_db=$(jq -r '.services.migrate.environment.DATABASE_URL' "$WORK/stack.json")
case "$api_db" in postgresql://cctv_app:*) ;; *) annotate "API database role" "DATABASE_URL of the api service must use cctv_app"; status=1 ;; esac
case "$migrate_db" in postgresql://cctv_migrator:*) ;; *) annotate "Release step database role" "the migrate service must use cctv_migrator"; status=1 ;; esac

# 6. The example env file holds placeholders only.
if grep -Ev '^\s*(#|$)' .env.production.example | grep -E '(PASSWORD|SECRET|KEY_V[0-9]+)=' | grep -Ev '=(<[A-Z0-9_]+>)?$' > "$WORK/real.txt"; then
  annotate "Non-placeholder secret in .env.production.example" "$(cut -d= -f1 "$WORK/real.txt" | tr '\n' ' ')"
  status=1
fi

[ "$status" -eq 0 ] && echo "compose configuration checks passed"
exit "$status"

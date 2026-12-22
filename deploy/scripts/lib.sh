#!/usr/bin/env bash
# Shared helpers for the CI scripts in this directory.
#
# GitHub Actions annotations are the only diagnostics readable without access to the job log
# (public REST API: /check-runs/<job id>/annotations), so every failure puts the relevant
# output into one. Outside GitHub Actions the same lines are simply printed.

# Annotation with the tail of a file as its body.
annotate_file() { # <title> <file> [lines]
  local title=$1 file=$2 lines=${3:-40} body
  [ -s "$file" ] || { echo "::error title=${title}::(no output)"; return 0; }
  body=$(tail -n "$lines" "$file" | cut -c1-300 | sed -e 's/%/%25/g' -e 's/\r//g' | awk 'BEGIN{ORS="%0A"} {print}')
  echo "::error title=${title}::${body}"
}

annotate() { # <title> <message>
  echo "::error title=$1::$2"
}

# Runs a command; on failure the last lines of its output become an annotation.
#   run_annotated "<title>" <command> [args…]
run_annotated() {
  local title=$1 out status
  shift
  out=$(mktemp)
  if "$@" > "$out" 2>&1; then
    cat "$out"
    rm -f "$out"
    return 0
  fi
  status=$?
  cat "$out"
  annotate_file "$title (exit $status)" "$out" 30
  rm -f "$out"
  return "$status"
}

# URL-safe random secret of N bytes.
rand() { openssl rand -base64 "$1" | tr '+/' '-_' | tr -d '=\n'; }

# The image a service of docker-compose.prod.yml is pinned to (first match of the pattern).
pinned_image() { # <pattern> [file]
  awk -v p="$1" '$1 == "image:" && $2 ~ p { print $2; exit }' "${2:-docker-compose.prod.yml}"
}

#!/usr/bin/env bash
# Shared helpers for the CI scripts in this directory.

# GitHub Actions annotation with the tail of a file as its body. Annotations are the only
# diagnostics visible without log access, so failures put the relevant output there.
annotate_file() { # <title> <file> [lines]
  local title=$1 file=$2 lines=${3:-40} body
  [ -s "$file" ] || return 0
  body=$(tail -n "$lines" "$file" | cut -c1-300 | sed -e 's/%/%25/g' -e 's/\r//g' | awk 'BEGIN{ORS="%0A"} {print}')
  echo "::error title=${title}::${body}"
}

annotate() { # <title> <message>
  echo "::error title=$1::$2"
}

# URL-safe random secret of N bytes.
rand() { openssl rand -base64 "$1" | tr '+/' '-_' | tr -d '=\n'; }

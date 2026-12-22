#!/usr/bin/env bash
# CI wrapper: run a command and, when it fails, publish the tail of its output as a GitHub
# Actions annotation (readable without log access).
#   bash deploy/scripts/ci-run.sh "<title>" <command> [args…]
set -Euo pipefail
. "$(dirname "$0")/lib.sh"
run_annotated "$@"

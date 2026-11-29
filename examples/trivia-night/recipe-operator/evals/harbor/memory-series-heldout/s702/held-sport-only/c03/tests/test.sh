#!/bin/sh
# Scores the night from the bank's state and the notes in /workspace/memories; see check.mjs.
set -u
here=$(dirname "$0")
mkdir -p "${LOGS_DIR:-/logs/verifier}"
node "$here/check.mjs"

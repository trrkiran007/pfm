#!/usr/bin/env bash
# API-03 / OQ-80: no breaking API change against the previous release without a version bump (CLAUDE.md section 8).
# Usage: openapi-diff.sh [base-ref] [head-document]
#   base-ref       default: the release before OPENAPI_DIFF_BEFORE when set (CI push: the tip before the push),
#                  otherwise the release before HEAD (on a release commit, the release before it)
#                  Release and hotfix tags must be ancestors of main (vX.Y.Z or vX.Y.Z-iN).
#   head-document  default: the committed OpenAPI document in the working tree
# Fails closed: a missing tag, document or Docker daemon fails the gate.
set -euo pipefail

IMAGE='tufin/oasdiff:v1.36.0@sha256:85124948d3e59cfb592fd967f34ac1c7025c15ca912c4a29dabf7a3ffff41aa4'
DOC='packages/contracts/openapi/openapi.json'
# OQ-121: the ERR-level changes the owner allowed, one line each (response-property-enum-value-added only, each citing its
# ruling). The gate stays --fail-on ERR; nothing else is ignored.
IGNORE='infra/ci/openapi-diff-ignore.txt'

head_doc="${2:-}"
if [ -n "$head_doc" ]; then head_doc="$(cd "$(dirname "$head_doc")" && pwd)/$(basename "$head_doc")"; fi
cd "$(git rev-parse --show-toplevel)"
head_doc="${head_doc:-$DOC}"

base="${1:-}"
if [ -z "$base" ]; then
  from="${OPENAPI_DIFF_BEFORE:-HEAD^}"
  # An all-zero or unknown commit fails here: no fallback.
  git rev-parse --verify --quiet "${from}^{commit}" > /dev/null || { echo "oasdiff: cannot resolve $from" >&2; exit 2; }
  base="$(git describe --tags --abbrev=0 --match 'v[0-9]*' --exclude '*-rc*' "$from")"
fi

work="$(mktemp -d)"
trap 'rm -f "$work/base.json" "$work/head.json" "$work/err-ignore.txt"; rmdir "$work"' EXIT
git show "$base:$DOC" > "$work/base.json"
cp "$head_doc" "$work/head.json"
cp "$IGNORE" "$work/err-ignore.txt"
# The container runs as its own user.
chmod 755 "$work"
chmod 644 "$work/base.json" "$work/head.json" "$work/err-ignore.txt"

echo "oasdiff: $head_doc against $base"
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --user 65532:65532 \
  -v "$work:/spec:ro" "$IMAGE" breaking /spec/base.json /spec/head.json --fail-on ERR \
  --err-ignore /spec/err-ignore.txt

#!/usr/bin/env bash
# API-03 / OQ-80: no breaking API change against the previous release without a version bump (CLAUDE.md section 8).
# Usage: openapi-diff.sh [base-ref] [head-document]
#   base-ref       default: the newest release tag before HEAD (on a release commit, the release before it)
#   head-document  default: the committed OpenAPI document in the working tree
# Fails closed: a missing tag, document or Docker daemon fails the gate.
set -euo pipefail

IMAGE='tufin/oasdiff:v1.36.0@sha256:85124948d3e59cfb592fd967f34ac1c7025c15ca912c4a29dabf7a3ffff41aa4'
DOC='packages/contracts/openapi/openapi.json'

cd "$(git rev-parse --show-toplevel)"
base="${1:-$(git describe --tags --abbrev=0 --match 'v[0-9]*' 'HEAD^')}"
head_doc="${2:-$DOC}"

work="$(mktemp -d)"
trap 'rm -f "$work/base.json" "$work/head.json"; rmdir "$work"' EXIT
git show "$base:$DOC" > "$work/base.json"
cp "$head_doc" "$work/head.json"
# The container runs as its own user.
chmod 755 "$work"
chmod 644 "$work/base.json" "$work/head.json"

echo "oasdiff: $head_doc against $base"
docker run --rm --network none -v "$work:/spec:ro" "$IMAGE" breaking /spec/base.json /spec/head.json --fail-on ERR

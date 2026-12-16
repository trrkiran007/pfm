#!/usr/bin/env bash
# CLAUDE.md section 6 / R67 (T-n4): migrations are forward-only; a merged migration is never edited, renamed or deleted. Since the
# last release tag, every change under infra/db/migrations must be an added file.
# Usage: migrations-append-only.sh [base-ref]
#   base-ref  default: the release before MIGRATIONS_DIFF_BEFORE when set (CI push: the tip before the push), otherwise the
#             release before HEAD (on a release commit, the release before it), as the OpenAPI gate resolves it.
# Exit 0: only added files. Exit 1: a non-added change (listed on stderr). Exit 2: the base cannot be resolved (fails closed).
set -euo pipefail

DIR='infra/db/migrations'
cd "$(git rev-parse --show-toplevel)"

base="${1:-}"
if [ -z "$base" ]; then
  from="${MIGRATIONS_DIFF_BEFORE:-HEAD^}"
  git rev-parse --verify --quiet "${from}^{commit}" > /dev/null || { echo "migrations gate: cannot resolve $from" >&2; exit 2; }
  base="$(git describe --tags --abbrev=0 --match 'v[0-9]*' --exclude '*-rc*' "$from" 2> /dev/null)" ||
    { echo "migrations gate: no release tag before $from" >&2; exit 2; }
fi
git rev-parse --verify --quiet "${base}^{commit}" > /dev/null || { echo "migrations gate: cannot resolve $base" >&2; exit 2; }

echo "migrations gate: $DIR against $base"
changes="$(git diff --name-status --find-renames "$base" HEAD -- "$DIR")"
bad="$(printf '%s\n' "$changes" | grep -v -E '^(A[[:space:]]|$)' || true)"
if [ -n "$bad" ]; then
  echo "migrations gate: a released migration was changed (only added files are allowed; write a new migration instead):" >&2
  printf '%s\n' "$bad" >&2
  exit 1
fi
echo "migrations gate: $(printf '%s\n' "$changes" | grep -c -E '^A[[:space:]]' || true) added, nothing else changed"

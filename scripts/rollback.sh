#!/usr/bin/env bash
set -euo pipefail

if ! git show-ref --verify --quiet refs/tags/stable/last-good; then
  echo "Missing rollback tag stable/last-good." >&2
  exit 1
fi

git checkout main
git reset --hard refs/tags/stable/last-good
pnpm build
git rev-parse HEAD

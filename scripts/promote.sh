#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 || -z $1 ]]; then
  echo "Usage: $0 <branch_name>" >&2
  exit 1
fi

branch=$(git branch --show-current)
if [[ $branch != main ]]; then
  echo "Promotion requires the main branch." >&2
  exit 1
fi
changes=$(git status --porcelain)
if [[ -n $changes ]]; then
  echo "Promotion requires a clean working tree." >&2
  exit 1
fi

git tag -f stable/last-good HEAD
if ! git merge --no-ff -- "$1" || ! pnpm verify || ! pnpm build; then
  echo "Promotion failed. Restoring stable/last-good." >&2
  git reset --hard refs/tags/stable/last-good
  exit 1
fi

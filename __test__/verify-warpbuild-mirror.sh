#!/bin/bash
# Compares a checkout made by this action (./co) with one made by actions/checkout (./ref).
# Usage: verify-warpbuild-mirror.sh <cache-hit output> [--expect-hit]

set -euo pipefail

hit="$1"
echo "cache-hit=$hit"

if [ "$(git -C co rev-parse HEAD)" != "$GITHUB_SHA" ]; then
  echo "Expected ./co to be at $GITHUB_SHA"
  exit 1
fi

if [ -n "$(git -C co status --porcelain)" ]; then
  echo "Expected ./co to have a clean working tree"
  git -C co status --short | head
  exit 1
fi

if ! diff <(git -C co ls-files -s) <(git -C ref ls-files -s); then
  echo "Expected ./co and ./ref to have the same index"
  exit 1
fi

if ! diff -r --exclude=.git co ref > /dev/null; then
  echo "Expected ./co and ./ref to have the same files"
  exit 1
fi

if [ "$(git -C co rev-list --count HEAD)" != "$(git -C ref rev-list --count HEAD)" ]; then
  echo "Expected ./co and ./ref to have the same history depth"
  exit 1
fi

git -C co fsck --connectivity-only --no-dangling

if [ -n "$(git -C co for-each-ref refs/wb)" ]; then
  echo "Did not expect the mirror's internal refs to be left in ./co"
  exit 1
fi

if [ "${2:-}" = "--expect-hit" ] && [ "$hit" != "true" ]; then
  echo "Expected ./co to be seeded from the mirror cache"
  exit 1
fi

#!/bin/bash
# Verify the actual Azure packager reads the exact committed pins (including CI-proof comments).
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
export GIT_AUTHOR_NAME=Fixture GIT_AUTHOR_EMAIL=fixture@example.invalid
export GIT_COMMITTER_NAME=Fixture GIT_COMMITTER_EMAIL=fixture@example.invalid
BE=$T/ALSM_WEB_BE
mkdir -p "$BE/deploy/azure/scripts" "$BE/deploy/azure/tests" "$BE/deploy/azure/nginx"
git -C "$BE" init -q
cp "$ROOT/scripts/package-release.sh" "$BE/deploy/azure/scripts/"
for f in Dockerfile.backend Dockerfile.web docker-compose.yml menus.json nginx/template tests/fixture; do
  printf 'fixture\n' > "$BE/deploy/azure/$f"
done
LOCK=$BE/deploy/azure/components.lock
for component in ALSM_TOOL_BE ALSM_TOOL ALSM_WEB_FE_1 ALSM_WEB_FE_2 ALSM_WEB_FE_3; do
  dir=$T/$component
  mkdir "$dir"
  git -C "$dir" init -q
  printf 'verified %s\n' "$component" > "$dir/source.txt"
  git -C "$dir" add source.txt
  git -C "$dir" commit -qm verified
  pin=$(git -C "$dir" rev-parse HEAD)
  printf '%s ALSM-Project/%s %s\n# ci-proof %s %s 123 1\n' "$component" "$component" "$pin" "$component" "$pin" >> "$LOCK"
  printf 'newer unverified\n' > "$dir/source.txt"
  git -C "$dir" commit -qam newer
  git -C "$dir" update-ref refs/remotes/origin/develop HEAD
  printf 'dirty working tree\n' > "$dir/source.txt"
done
git -C "$BE" add .
git -C "$BE" commit -qm release
backend=$(git -C "$BE" rev-parse HEAD)
git -C "$BE" update-ref refs/remotes/origin/develop "$backend"
ALSM_ROOT="$T" bash "$BE/deploy/azure/scripts/package-release.sh" "$T/release" "$backend"
while read -r name _ sha; do
  case "$name" in '#'*|'' ) continue;; esac
  grep -Fxq "$name $sha" "$T/release/COMMITS"
  grep -Fxq "verified $name" "$T/release/src/$name/source.txt"
done < "$LOCK"
cmp "$LOCK" "$T/release/components.lock"
echo 'PASS: central package uses committed lock SHA, not repository HEAD or dirty working tree'

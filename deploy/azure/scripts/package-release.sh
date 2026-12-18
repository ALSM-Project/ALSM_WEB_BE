#!/usr/bin/env bash
# Run on the workstation: package one release from Git only.
#
#   package-release.sh <output dir> [backend ref]     (default ref: origin/develop)
#
# ALSM_WEB_BE is taken at <backend ref>. Every other component is taken at the commit pinned in
# deploy/azure/components.lock of that same backend commit, and the deploy kit (Dockerfiles, compose,
# nginx, scripts) comes from that commit as well. Nothing is read from a working tree, and every
# commit must already be on GitHub (contained in a remote branch or a tag), so the release can be
# rebuilt from the recorded SHAs alone.
#
# The other repositories are read from sibling checkouts in ALSM_ROOT (default: the folder that
# holds this ALSM_WEB_BE checkout). Run `git fetch` in them first if a pinned commit is missing.
set -euo pipefail
export MSYS_NO_PATHCONV=1   # Git Bash on Windows would rewrite "<sha>:<path>" arguments
OUT=${1:?output directory}; REF=${2:-origin/develop}
BE_REPO=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
ROOT=${ALSM_ROOT:-$(cd "$BE_REPO/.." && pwd)}

published() { # repo sha: the commit is in a remote branch or a tag
  [ -n "$(git -C "$1" for-each-ref --count=1 --contains "$2" refs/remotes refs/tags)" ] ||
    { echo "$(basename "$1") $2 is not on GitHub (push it, or git fetch in that checkout)" >&2; exit 1; }
}

BE=$(git -C "$BE_REPO" rev-parse --verify "$REF^{commit}"); published "$BE_REPO" "$BE"
mkdir -p "$OUT/src"
git -C "$BE_REPO" archive --format=tar --prefix=ALSM_WEB_BE/ "$BE" | tar -xf - -C "$OUT/src"
KIT="$OUT/src/ALSM_WEB_BE/deploy/azure"
[ -f "$KIT/components.lock" ] || { echo "ALSM_WEB_BE $BE has no deploy/azure/components.lock" >&2; exit 1; }

echo "ALSM_WEB_BE $BE" > "$OUT/COMMITS"
while read -r name repo sha; do
  case "$name" in ''|'#'*) continue ;; esac
  [ ${#sha} -eq 40 ] || { echo "components.lock: $name needs a full 40-character SHA" >&2; exit 1; }
  dir="$ROOT/$name"
  git -C "$dir" cat-file -e "$sha^{commit}" 2>/dev/null || { echo "$name $sha not found in $dir (git fetch)" >&2; exit 1; }
  published "$dir" "$sha"
  git -C "$dir" archive --format=tar --prefix="$name/" "$sha" | tar -xf - -C "$OUT/src"
  echo "$name $sha" >> "$OUT/COMMITS"
done < "$KIT/components.lock"

cp -r "$KIT/Dockerfile.backend" "$KIT/Dockerfile.web" "$KIT/docker-compose.yml" "$KIT/nginx" "$KIT/scripts" \
  "$KIT/tests" "$KIT/menus.json" "$KIT/components.lock" "$OUT/"
ENGINE=$(awk '$1=="ALSM_TOOL_BE"{print substr($2,1,7)}' "$OUT/COMMITS")
echo "$(date -u +%Y%m%d%H%M)-${BE:0:7}-${ENGINE:?ALSM_TOOL_BE missing from components.lock}" > "$OUT/RELEASE_ID"
cat "$OUT/COMMITS" "$OUT/RELEASE_ID"

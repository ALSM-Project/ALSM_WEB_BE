#!/usr/bin/env bash
# Keep the newest N releases (default 5) plus the running and the previous one; remove older release folders and
# their alsm-backend/alsm-web image tags. Data volumes, backups and /opt/alsm/shared are never touched.
set -euo pipefail
N=${1:-5}; [[ $N =~ ^[0-9]+$ ]] && [ "$N" -ge 2 ] || { echo "usage: prune-releases.sh <N >= 2>"; exit 2; }
CUR=$(basename "$(readlink -f /opt/alsm/current)"); PREV=$(basename "$(cat /opt/alsm/previous 2>/dev/null || true)")
ls -1 /opt/alsm/releases | grep -E '^[0-9]{12}-' | sort -r | tail -n +$((N + 1)) | while read -r r; do
  [ "$r" = "$CUR" ] || [ "$r" = "$PREV" ] && continue
  sudo docker image rm "alsm-backend:$r" "alsm-web:$r" >/dev/null 2>&1 || true
  rm -rf "/opt/alsm/releases/${r:?}"; echo "removed $r"
done
sudo docker image prune -f >/dev/null   # dangling layers only

#!/usr/bin/env bash
# Return to the previous (or a named) release whose images are still on this host.
set -euo pipefail
REL=${1:-$(basename "$(cat /opt/alsm/previous)")}; DIR=/opt/alsm/releases/$REL; cd "$DIR"
sudo docker image inspect "alsm-backend:$REL" "alsm-web:$REL" >/dev/null
sudo docker compose up -d --wait --wait-timeout 300
readlink /opt/alsm/current > /opt/alsm/previous; ln -sfn "$DIR" /opt/alsm/current; echo "rolled back to $REL"

#!/usr/bin/env bash
# Workstation entry point: package a release from Git, upload it, build and switch on the server.
#
#   ALSM_SSH_HOST=<user>@<vm> ALSM_SSH_KEY=<path to private key> bash scripts/release.sh [backend ref]
#
# The host and key are not kept in the repository. They may also be set in deploy/azure/.deploy.local
# (ignored by Git), one VAR=value per line.
set -euo pipefail
LOCAL="$(dirname "$0")/../.deploy.local"; [ -f "$LOCAL" ] && . "$LOCAL"
KEY=${ALSM_SSH_KEY:?set ALSM_SSH_KEY}; HOST=${ALSM_SSH_HOST:?set ALSM_SSH_HOST}
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
bash "$(dirname "$0")/package-release.sh" "$TMP/r" "${1:-origin/develop}"; REL=$(cat "$TMP/r/RELEASE_ID")
tar -C "$TMP/r" -czf - . | ssh -i "$KEY" -o BatchMode=yes "$HOST" "mkdir -p /opt/alsm/releases/$REL && tar -xzf - -C /opt/alsm/releases/$REL"
ssh -i "$KEY" -o BatchMode=yes "$HOST" "cd /opt/alsm/releases/$REL && bash scripts/deploy.sh $REL > /opt/alsm/deploy-$REL.log 2>&1; rc=\$?; tail -3 /opt/alsm/deploy-$REL.log; exit \$rc"

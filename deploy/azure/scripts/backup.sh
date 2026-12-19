#!/usr/bin/env bash
# Azure backup: local Mongo with oplog or the configured Atlas database, storage and checksums. Keeps 7.
set -euo pipefail
umask 077
source "$(dirname "$0")/backup-db.sh"
cd /opt/alsm/current
backup_db_target
mkdir -p /opt/alsm/backups
O=/opt/alsm/backups/$(date -u +%Y%m%dT%H%M%SZ)
mkdir "$O"
trap 'rm -rf "$O"' EXIT
printf '%s\n%s\n' "$DB_MODE" "$DB_NAME" > "$O/DB_TARGET"
if [ "$DB_MODE" = atlas ]; then
  atlas_dump > "$O/mongo.archive.gz" || { echo "Atlas backup failed" >&2; exit 1; }
else
  sudo docker compose exec -T mongo sh -c 'mongodump --quiet --uri "mongodb://127.0.0.1:27017/?replicaSet=alsm&directConnection=true" -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --oplog --archive --gzip' > "$O/mongo.archive.gz" 2>/dev/null || { echo "Local MongoDB backup failed" >&2; exit 1; }
fi
unset DB_URI
sudo docker run --rm -v alsm_storage_data:/s:ro alpine:3.22 tar -C /s -czf - . > "$O/storage.tgz"
(cd "$O" && sha256sum DB_TARGET ./*.gz ./*.tgz > SHA256SUMS)
trap - EXIT
ls -1dt /opt/alsm/backups/2* | tail -n +8 | xargs -r rm -rf
echo "$O"

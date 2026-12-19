#!/usr/bin/env bash
# Consistent Azure backup: Mongo with oplog, storage volume, checksums. Keeps 7. Never deletes live data.
set -euo pipefail
umask 077; cd /opt/alsm/current; O=/opt/alsm/backups/$(date -u +%Y%m%dT%H%M%SZ); mkdir -p "$O"
sudo docker compose exec -T mongo sh -c 'mongodump --quiet --uri "mongodb://127.0.0.1:27017/?replicaSet=alsm&directConnection=true" -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --oplog --archive --gzip' > "$O/mongo.archive.gz"
sudo docker run --rm -v alsm_storage_data:/s:ro alpine:3.22 tar -C /s -czf - . > "$O/storage.tgz"
(cd "$O" && sha256sum ./*.gz ./*.tgz > SHA256SUMS)
ls -1dt /opt/alsm/backups/2* | tail -n +8 | xargs -r rm -rf
echo "$O"

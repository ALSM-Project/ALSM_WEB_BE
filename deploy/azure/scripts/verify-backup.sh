#!/usr/bin/env bash
# Restore one backup into a throwaway MongoDB and compare it with the live database and storage volume.
# Run it while no jobs are being written; the live data is only read.
set -euo pipefail
umask 077; B=${1:-$(ls -1dt /opt/alsm/backups/2* | head -1)}; T=$(mktemp -d); C=alsm-restore-check-$$
trap 'sudo docker rm -fv $C >/dev/null 2>&1; rm -rf "$T"' EXIT
(cd "$B" && sha256sum -c --quiet SHA256SUMS)
echo "checksums ok"
source "$(dirname "$0")/backup-db.sh"
cd /opt/alsm/current
backup_db_target
# Prior backups were local-only; refuse to verify those against an Atlas deployment.
if [ -f "$B/DB_TARGET" ]; then
  printf '%s\n%s\n' "$DB_MODE" "$DB_NAME" | cmp -s - "$B/DB_TARGET" ||
    { echo "Backup targets a different database" >&2; exit 1; }
elif [ "$DB_MODE" != local ]; then
  echo "Atlas backup target metadata missing" >&2; exit 1
fi
if [ "$DB_MODE" = atlas ]; then
  # Atlas may restrict dbHash. Hash BSON-preserving Extended JSON in a stable _id order.
  cat > "$T/inv.js" <<'JS'
const d = db.getSiblingDB(process.env.ALSM_BACKUP_DB);
const crypto = require('crypto');
for (const c of d.getCollectionInfos().filter(x => x.type !== 'view' && !x.name.startsWith('system.')).map(x => x.name).sort()) {
  const collection = d.getCollection(c);
  const hash = crypto.createHash('sha256');
  let count = 0;
  collection.find().sort({_id: 1}).forEach(doc => {
    hash.update(EJSON.stringify(doc, null, 0, {relaxed: false}) + '\n');
    count++;
  });
  print([d.getName(), c, count, collection.getIndexes().map(i => i.name).sort().join(','), hash.digest('hex')].join('|'));
}
JS
  atlas_inventory "$T/inv.js" > "$T/live" || { echo "Atlas backup inventory failed" >&2; exit 1; }
else
cat > "$T/inv.js" <<'JS'
for (const { name } of db.adminCommand({ listDatabases: 1 }).databases.filter((d) => !['admin', 'local', 'config'].includes(d.name))) {
  const d = db.getSiblingDB(name);
  for (const c of d.getCollectionNames().filter((n) => !n.startsWith('system.')).sort()) {
    const h = d.runCommand({ dbHash: 1, collections: [c] }).collections[c];
    print([name, c, d[c].countDocuments({}), d[c].getIndexes().map((i) => i.name).sort().join(','), h].join('|'));
  }
}
JS
sudo docker compose exec -T mongo sh -c 'cat >/tmp/inv.js; mongosh --quiet "mongodb://127.0.0.1:27017/?replicaSet=alsm&directConnection=true" -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin /tmp/inv.js' < "$T/inv.js" > "$T/live" 2>/dev/null || { echo "Local backup inventory failed" >&2; exit 1; }
fi
unset DB_URI
sudo docker run -d --name $C --network none --memory 1g mongo:8.0 --replSet chk --bind_ip 127.0.0.1 >/dev/null
for _ in $(seq 30); do sudo docker exec $C mongosh --quiet --eval 'try{rs.status().ok}catch(e){rs.initiate()};if(!db.hello().isWritablePrimary)quit(1)' >/dev/null 2>&1 && break; sleep 1; done
sudo docker exec "$C" mongosh --quiet --eval 'if(!db.hello().isWritablePrimary)quit(1)' >/dev/null
RESTORE_ARGS=()
[ "$DB_MODE" != local ] || RESTORE_ARGS+=(--oplogReplay)
sudo docker exec -i "$C" mongorestore --quiet --archive --gzip --stopOnError "${RESTORE_ARGS[@]}" < "$B/mongo.archive.gz" >/dev/null 2>&1 ||
  { echo "Isolated MongoDB restore failed" >&2; exit 1; }
sudo docker exec -i -e "ALSM_BACKUP_DB=$DB_NAME" "$C" sh -c 'cat >/tmp/inv.js; mongosh --quiet /tmp/inv.js' < "$T/inv.js" > "$T/restored" 2>/dev/null || { echo "Restored database inventory failed" >&2; exit 1; }
echo "collections $(wc -l < "$T/live"), documents $(awk -F'|' '{n+=$3} END{print n}' "$T/live") live / $(awk -F'|' '{n+=$3} END{print n}' "$T/restored") restored"
LC_ALL=C sort -o "$T/live" "$T/live"
LC_ALL=C sort -o "$T/restored" "$T/restored"
if [ "${VERIFY_SCHEMA_ONLY:-0}" = 1 ]; then
  cut -d'|' -f1,2,4 "$T/live" > "$T/live.schema"
  cut -d'|' -f1,2,4 "$T/restored" > "$T/restored.schema"
  cmp -s "$T/live.schema" "$T/restored.schema" || {
    echo "Database backup collections/indexes differ from live database" >&2
    diff -u "$T/live.schema" "$T/restored.schema" >&2 || true
    exit 1
  }
  if cmp -s "$T/live" "$T/restored"; then
    echo "counts, indexes and content hashes identical"
  else
    echo "collections and indexes identical (live data changed during backup window)"
  fi
else
  cmp -s "$T/live" "$T/restored" || { echo "Database backup differs from live data" >&2; exit 1; }
  echo "counts, indexes and content hashes identical"
fi
sudo docker run --rm -v alsm_storage_data:/s:ro alpine:3.22 sh -c 'cd /s; find . -type f -exec sha256sum {} + | sort -k2 | sha256sum; find . -type f | wc -l' > "$T/s1"
mkdir "$T/x"; tar -xzf "$B/storage.tgz" -C "$T/x" 2>/dev/null
(cd "$T/x"; LC_ALL=C; find . -type f -exec sha256sum {} + | sort -k2 | sha256sum; find . -type f | wc -l) > "$T/s2"
cmp -s "$T/s1" "$T/s2" && echo "storage identical: $(tail -1 "$T/s1") files" || { echo "storage DIFFERENT" >&2; exit 1; }

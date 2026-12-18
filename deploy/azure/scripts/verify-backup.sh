#!/usr/bin/env bash
# Restore one backup into a throwaway MongoDB and compare it with the live database and storage volume.
# Run it while no jobs are being written; the live data is only read.
set -euo pipefail
umask 077; B=${1:-$(ls -1dt /opt/alsm/backups/2* | head -1)}; T=$(mktemp -d); C=alsm-restore-check
trap 'sudo docker rm -fv $C >/dev/null 2>&1; rm -rf "$T"' EXIT
(cd "$B" && sha256sum -c --quiet SHA256SUMS) && echo "checksums ok"
cat > "$T/inv.js" <<'JS'
for (const { name } of db.adminCommand({ listDatabases: 1 }).databases.filter((d) => !['admin', 'local', 'config'].includes(d.name))) {
  const d = db.getSiblingDB(name);
  for (const c of d.getCollectionNames().filter((n) => !n.startsWith('system.')).sort()) {
    const h = d.runCommand({ dbHash: 1, collections: [c] }).collections[c];
    print([name, c, d[c].countDocuments({}), d[c].getIndexes().map((i) => i.name).sort().join(','), h].join('|'));
  }
}
JS
cd /opt/alsm/current
sudo docker compose exec -T mongo sh -c 'cat >/tmp/inv.js; mongosh --quiet "mongodb://127.0.0.1:27017/?replicaSet=alsm&directConnection=true" -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin /tmp/inv.js' < "$T/inv.js" > "$T/live"
sudo docker run -d --name $C --network none --memory 1g mongo:8.0 --replSet chk --bind_ip 127.0.0.1 >/dev/null
for _ in $(seq 30); do sudo docker exec $C mongosh --quiet --eval 'try{rs.status().ok}catch(e){rs.initiate()};if(!db.hello().isWritablePrimary)quit(1)' >/dev/null 2>&1 && break; sleep 1; done
sudo docker exec -i $C mongorestore --quiet --archive --gzip --oplogReplay < "$B/mongo.archive.gz"
sudo docker exec -i $C sh -c 'cat >/tmp/inv.js; mongosh --quiet /tmp/inv.js' < "$T/inv.js" > "$T/restored"
echo "collections $(wc -l < "$T/live"), documents $(awk -F'|' '{n+=$3} END{print n}' "$T/live") live / $(awk -F'|' '{n+=$3} END{print n}' "$T/restored") restored"
diff "$T/live" "$T/restored" > "$T/d" && echo "counts, indexes and content hashes identical" || { echo "DIFFERENT:"; cut -c1-200 "$T/d" | head -20; }
sudo docker run --rm -v alsm_storage_data:/s:ro alpine:3.22 sh -c 'cd /s; find . -type f -exec sha256sum {} + | sort -k2 | sha256sum; find . -type f | wc -l' > "$T/s1"
mkdir "$T/x"; tar -xzf "$B/storage.tgz" -C "$T/x" 2>/dev/null
(cd "$T/x"; LC_ALL=C; find . -type f -exec sha256sum {} + | sort -k2 | sha256sum; find . -type f | wc -l) > "$T/s2"
cmp -s "$T/s1" "$T/s2" && echo "storage identical: $(tail -1 "$T/s1") files" || { echo "storage DIFFERENT"; cat "$T/s1" "$T/s2"; }

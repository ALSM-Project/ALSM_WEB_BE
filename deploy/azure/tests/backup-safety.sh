#!/bin/bash
# Exercise local and Atlas backup/verification with an isolated mock Docker adapter and files.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/alsm/current" "$T/kit" "$T/bin" "$T/storage"
printf 'fixture data\n' > "$T/storage/item"
export PATH="$T/bin:$PATH" FIXTURE="$T" EVENTS="$T/events" MODE=atlas
export ATLAS_URI='mongodb+srv://fixture:synthetic-password@cluster.example/app?authSource=admin'
export LOCAL_URI='mongodb://fixture:synthetic-password@mongo:27017/app?replicaSet=alsm'
for s in backup.sh backup-db.sh verify-backup.sh; do
  sed "s|/opt/alsm|$T/alsm|g" "$ROOT/scripts/$s" > "$T/kit/$s"
done
cat > "$T/bin/sudo" <<'SH'
#!/bin/bash
set -euo pipefail
[[ $1 == docker ]]; shift
case "$*" in
  'exec alsm-backend-1 printenv MONGODB_URI')
    case "$MODE" in atlas) echo "$ATLAS_URI";; local) echo "$LOCAL_URI";; *) echo mongodb://other.example/app;; esac ;;
  'exec alsm-backend-1 node -e '*) echo -n app ;;
  'run --rm -i --network alsm_app '*mongodump*)
    read -r uri; [[ $uri == "$ATLAS_URI" ]]
    echo atlas-dump >> "$EVENTS"; printf 'archive' ;;
  'run --rm -i --network alsm_app '*mongosh*)
    read -r uri; [[ $uri == "$ATLAS_URI" ]]
    echo atlas-read >> "$EVENTS"; echo 'app|items|1|_id_|hash' ;;
  'compose exec -T mongo '*mongodump*)
    [[ $* == *--oplog* ]]; echo local-dump >> "$EVENTS"; printf 'archive' ;;
  'compose exec -T mongo '*mongosh*)
    cat >/dev/null; echo local-read >> "$EVENTS"; echo 'app|items|1|_id_|hash' ;;
  'run --rm -v alsm_storage_data:/s:ro alpine:3.22 tar '*)
    tar -czf - -C "$FIXTURE/storage" . ;;
  'run --rm -v alsm_storage_data:/s:ro alpine:3.22 sh '*)
    (cd "$FIXTURE/storage"; find . -type f -exec sha256sum {} + | sort -k2 | sha256sum; find . -type f | wc -l) ;;
  'run -d --name alsm-restore-check-'*) [[ $* == *'--network none'* ]] ;;
  'exec alsm-restore-check-'*' mongosh '*) ;;
  'exec -i alsm-restore-check-'*' mongorestore '*)
    if [ "$MODE" = local ]; then [[ $* == *--oplogReplay* ]]; else [[ $* != *--oplogReplay* ]]; fi
    [[ $(cat) == archive ]]; echo restore >> "$EVENTS" ;;
  'exec -i -e ALSM_BACKUP_DB='*' mongosh '*)
    cat >/dev/null
    if [ "${MISMATCH:-0}" = 1 ]; then echo 'app|items|1|_id_|different'; else echo 'app|items|1|_id_|hash'; fi ;;
  'rm -fv alsm-restore-check-'*) ;;
  *) exit 90 ;;
esac
SH
chmod +x "$T/bin/sudo"
for MODE in atlas local; do
  export MODE
  : > "$EVENTS"
  B=$(/bin/bash "$T/kit/backup.sh")
  grep -qx "$MODE" "$B/DB_TARGET"
  /bin/bash "$T/kit/verify-backup.sh" "$B" > "$T/result" 2>&1
  grep -qx "$MODE-dump" "$EVENTS"
  grep -qx "$MODE-read" "$EVENTS"
  grep -qx restore "$EVENTS"
  ! grep -Rq 'synthetic-password' "$B" "$T/result" || exit 1
  if MISMATCH=1 /bin/bash "$T/kit/verify-backup.sh" "$B" > "$T/result" 2>&1; then exit 1; fi
  grep -q 'differs from live' "$T/result"
  printf 'corrupt' >> "$B/mongo.archive.gz"
  if /bin/bash "$T/kit/verify-backup.sh" "$B" > "$T/result" 2>&1; then exit 1; fi
  rm -rf "$B"
done
if MODE=unknown /bin/bash "$T/kit/backup.sh" > "$T/result" 2>&1; then exit 1; fi
echo 'PASS: Atlas and local backup selection, isolated restore, no URI in backups, mismatches and checksum errors fail closed'

#!/usr/bin/env bash
# Shared backup target detection. Read the URI used by the running backend, never log it.
backup_db_target() {
  DB_URI=$(sudo docker exec alsm-backend-1 printenv MONGODB_URI 2>/dev/null) ||
    { echo "Cannot determine the running database" >&2; return 1; }
  case "$DB_URI" in
    mongodb+srv://*) DB_MODE=atlas ;;
    mongodb://*@mongo:27017/*|mongodb://mongo:27017/*) DB_MODE=local ;;
    *) echo "Unsupported database topology; backup refused" >&2; return 1 ;;
  esac
  if [ "$DB_MODE" = atlas ]; then
    DB_NAME=$(sudo docker exec alsm-backend-1 node -e '
      try {
        const name=decodeURIComponent(new URL(process.env.MONGODB_URI).pathname.slice(1));
        if (!/^[A-Za-z0-9_-]+$/.test(name) || ["admin","local","config"].includes(name)) process.exit(1);
        process.stdout.write(name);
      } catch { process.exit(1); }' 2>/dev/null) ||
      { echo "Atlas URI must specify an application database" >&2; return 1; }
    [ -n "$DB_NAME" ] || return 1
  else
    DB_NAME=all
  fi
}
# Feed credentials via stdin so neither Docker configuration nor command output contains the URI.
atlas_dump() {
  printf '%s\n' "$DB_URI" | sudo docker run --rm -i --network alsm_app mongo:8.0 sh -c '
    IFS= read -r uri
    exec mongodump --quiet --uri "$uri" --archive --gzip
  ' 2>/dev/null
}
atlas_inventory() {
  printf '%s\n' "$DB_URI" | sudo docker run --rm -i --network alsm_app \
    -v "$1:/inventory.js:ro" -e "ALSM_BACKUP_DB=$DB_NAME" mongo:8.0 sh -c '
    IFS= read -r uri
    exec mongosh --quiet "$uri" /inventory.js
  ' 2>/dev/null
}

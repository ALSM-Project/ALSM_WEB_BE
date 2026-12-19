#!/usr/bin/env bash
# Load the exported Menu Builder configuration into the isolated database. Existing items are kept; repeatable.
set -euo pipefail
F=${1:-/opt/alsm/current/menus.json}; A=$(readlink -f "$(dirname "$0")/alsm.sh")
{ printf 'const data = '; cat "$F"; cat <<'JS'
;
if (db.getName() !== 'alsm_preprod') { print('refused: ' + db.getName()); quit(1); }
const dates = (o) => { for (const k of ['createdAt', 'updatedAt']) if (o[k]) o[k] = new Date(o[k]); return o; };
let items = 0, links = 0;
for (const row of data.menu_items) items += db.menu_items.updateOne({ id: row.id }, { $setOnInsert: dates(row) }, { upsert: true }).upsertedCount;
for (const { menuItemId, permissionKey } of data.menu_item_permissions) links += db.menu_item_permissions.updateOne({ menuItemId, permissionKey }, { $setOnInsert: { menuItemId, permissionKey } }, { upsert: true }).upsertedCount;
const known = new Set(db.permissions.distinct('key')), ids = new Set(db.menu_items.distinct('id'));
print(JSON.stringify({ itemsAdded: items, linksAdded: links, items: db.menu_items.countDocuments(), links: db.menu_item_permissions.countDocuments(),
  unknownPermissions: db.menu_item_permissions.distinct('permissionKey').filter((k) => !known.has(k)),
  orphanItems: db.menu_items.find({ parentId: { $ne: null } }).toArray().filter((i) => !ids.has(i.parentId)).map((i) => i.id) }));
JS
} | bash "$A" mq

// Read-only export of the Menu Builder configuration (no user data) from the database in the backend .env.
// Usage: node export-menus.cjs <path to ALSM_WEB_BE> <output.json>. The connection string is never printed.
const path = require('node:path'), fs = require('node:fs');
const [, , backend, out] = process.argv;
const { MongoClient } = require(path.resolve(backend, 'node_modules/mongodb'));
require(path.resolve(backend, 'node_modules/dotenv')).config({ path: path.resolve(backend, '.env'), quiet: true });
(async () => {
  const client = new MongoClient(process.env.MONGODB_URI, { readPreference: 'secondaryPreferred', retryWrites: false, serverSelectionTimeoutMS: 15000 });
  await client.connect(); const db = client.db(), data = {};
  for (const name of ['menu_items', 'menu_item_permissions', 'menus']) data[name] = await db.collection(name).find({}, { projection: { _id: 0, __v: 0, createdBy: 0, updatedBy: 0 } }).toArray();
  fs.writeFileSync(out, JSON.stringify(data, null, 1));
  console.log('database', db.databaseName, Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v.length])));
  await client.close();
})().catch((e) => { console.error(String(e.message).replace(/\/\/[^@]*@/g, '//***@')); process.exit(1); });

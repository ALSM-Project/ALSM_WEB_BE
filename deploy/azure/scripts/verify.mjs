// Technical check after a deployment: connectivity, sign-in, menus and access rules. Converts nothing.
import { call, ok, url } from './lib.mjs';
const password = process.env.TEST_PASSWORD, results = []; const must = (c, m) => { if (!c) throw Error(m); };
const t = async (name, f) => { try { const d = await f(); results.push(true); console.log('PASS', name, d === undefined ? '' : typeof d === 'string' ? d : JSON.stringify(d)); } catch (e) { results.push(false); console.log('FAIL', name, String(e.message).slice(0, 300)); } };
const token = {}; const login = async (k) => (token[k] = (await ok(null, 'POST', '/auth/login', { email: `${k}@test.example.com`, password })).json.accessToken);
const flat = (n) => n.flatMap((x) => [x, ...flat(x.children ?? [])]); const nav = async (k, app, base) => flat((await ok(token[k], 'GET', `/navigation?application=${app}`, null, { base: url(base) })).json).filter((x) => x.route).map((x) => x.label);
for (const p of ['user', 'staff', 'web3']) await t(`${p} portal: page, deep link, API, TLS`, async () => {
  const page = await fetch(url(p) + '/'), html = await page.text(); must(page.status === 200 && /<div id="root"/.test(html), 'page ' + page.status); must((await fetch(url(p) + '/projects/x')).status === 200, 'deep link');
  for (const src of [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1])) must((await fetch(url(p) + src)).status === 200, src); return (await ok(null, 'GET', '/health/ready', null, { base: url(p) })).json.services; });
for (const k of ['admin', 'teamlead', 'sales', 'staff', 'support', 'trial', 'enterprise', 'partner']) await t(`sign in: ${k}`, async () => { await login(k); must((await ok(token[k], 'GET', '/auth/me')).json, 'me'); });
for (const k of ['admin', 'teamlead', 'sales', 'staff', 'support']) await t(`staff menu: ${k}`, async () => { const m = await nav(k, 'WEB_2', 'staff'); must(m.length > 1, 'only ' + m); return m.join(', '); });
await t('user menu: trial', async () => { const m = await nav('trial', 'WEB_1', 'user'); must(m.includes('Projects'), m.join()); return m.join(', '); });
await t('web3 menu: enterprise (self-service)', async () => { const m = await nav('enterprise', 'WEB_3', 'web3'); must(m.includes('Organization Analytics') && !m.includes('Conversion Deliverables'), m.join()); return m.join(', '); });
await t('web3 menu: partner (managed)', async () => { const m = await nav('partner', 'WEB_3', 'web3'); must(m.includes('Conversion Deliverables') && !m.includes('Organization Analytics'), m.join()); return m.join(', '); });
await t('session bootstrap: partner', async () => { must((await call(token.partner, 'GET', '/session/bootstrap', null, { base: url('web3') })).status === 200, 'status'); });
await t('access rules', async () => {
  const expect = async (status, k, route, method = 'GET', body) => { const r = await call(token[k], method, route, body); must(status.includes(r.status), `${k} ${method} ${route} -> ${r.status}`); };
  for (const k of ['trial', 'enterprise', 'partner']) { await expect([403], k, '/admin/bank-accounts'); await expect([403], k, '/menu-builder/tree?application=WEB_2').catch(() => expect([403, 404], k, '/admin/menu-builder')); await expect([403], k, '/roles'); }
  await expect([200], 'admin', '/admin/bank-accounts'); await expect([403], 'staff', '/admin/bank-accounts'); await expect([401], 'none', '/projects'); });
await t('managed project cannot be converted by the partner', async () => { const l = (await ok(token.partner, 'GET', '/projects')).json, p = (Array.isArray(l) ? l : l.items ?? l.data)[0]; must(p, 'no managed project');
  const r = await call(token.partner, 'POST', `/projects/${p.id}/conversions/bulk`, { screenIds: ['000000000000000000000000'] }); must(r.status === 403 && r.json.code === 'MANAGED_SERVICE_STAFF_ONLY', r.status + ' ' + r.json?.code); return p.name; });
await t('chat WebSocket', async () => { const talk = (tk) => new Promise((done) => { const seen = [], ws = new WebSocket(url().replace('https', 'wss') + '/ws/crm-chat'); ws.onopen = () => ws.send(JSON.stringify({ type: 'AUTH', token: tk })); ws.onmessage = (m) => { const p = JSON.parse(m.data); seen.push(p.type + (p.message ? ': ' + p.message : '')); }; ws.onerror = () => seen.push('socket error'); setTimeout(() => { ws.close(); done(seen); }, 2000); });
  const good = await talk(token.trial), bad = await talk('x.y.z'); must(good.includes('CONNECTED') && !good.some((x) => /ERROR|error/.test(x)), good.join()); must(bad.some((x) => x.startsWith('ERROR')), bad.join()); return good.join(', '); });
await t('audit log is readable by the administrator', async () => { const r = await call(token.admin, 'GET', '/admin/audit-logs?limit=5'); must(r.status === 200, r.status); const l = r.json.items ?? r.json.data ?? r.json; must(l.length, 'empty'); return l.map((x) => x.action); });
await t('conversion queue page data', async () => { const r = await call(token.staff, 'GET', '/conversion-queue/live-order'); must(r.status === 200, r.status); });
console.log(`${results.filter(Boolean).length} PASS, ${results.filter((x) => !x).length} FAIL`);

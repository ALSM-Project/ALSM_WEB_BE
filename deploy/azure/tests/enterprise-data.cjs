// Runs after contract-lifecycle.e2e.cjs in the same throwaway stack: TXT -> CSV for a contracted workspace.
const fs = require('node:fs'), assert = require('node:assert/strict'), JSZip = require('/app/node_modules/jszip');
const { MongoClient } = require('/app/node_modules/mongodb');
const o = 'http://127.0.0.1:3000/api/v1', sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const c = await new MongoClient(process.env.ALSM_PAYMENT_TEST_URI).connect();
  const u = await c.db().collection('users').findOne({ email: /^platform-/ }, { sort: { createdAt: -1 } }); await c.close();
  let token; const api = async (m, r, b) => { const f = b instanceof FormData; const x = await fetch(o + r, { method: m, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(b && !f ? { 'content-type': 'application/json' } : {}) }, body: f ? b : b ? JSON.stringify(b) : undefined }); const y = Buffer.from(await x.arrayBuffer()); assert(x.status < 300, `${m} ${r} ${x.status} ${y.toString().slice(0, 500)}`); try { return JSON.parse(y); } catch { return y; } };
  token = (await api('POST', '/auth/login', { email: u.email, password: process.env.SYNTHETIC_PASSWORD })).accessToken;
  const p = (await api('POST', '/projects', { name: 'TXT to CSV', conversionType: 'COBOL_TO_JAVA' })).id, up = (d, re) => { const f = new FormData(); for (const n of fs.readdirSync(d).filter((x) => re.test(x))) f.append('files', new Blob([fs.readFileSync(d + '/' + n)]), n); return f; };
  const src = new FormData(); for (const [d, re] of [['/fx/cbl', /^(CBACT0[1-4]C|CBCUS01C|CBTRN0\dC)\.cbl$/i], ['/fx/cpy', /\.cpy$/i]]) for (const [, v] of up(d, re)) src.append('files', v, v.name);
  const { screens } = await api('POST', `/projects/${p}/conversion-sources`, src);
  await api('POST', `/projects/${p}/conversions/bulk`, { screenIds: screens.map((s) => s.id) });
  for (let i = 0; i < 90; i++) { const l = await api('GET', `/projects/${p}/conversions`); if ((l.items ?? l).every((j) => /COMPLETED|FAILED/.test(j.status))) break; await sleep(1000); }
  const b = `/projects/${p}/data-migration`; await api('POST', b + '/datasets', up('/fx/data', /\.txt$/i));
  await api('POST', b + '/mappings/confirm-all', { duplicatePolicy: 'SKIP_DUPLICATES' });
  const t = await api('POST', b + '/transform', {}); const id = t.id ?? t.job?.id ?? t.jobId; let j;
  for (let i = 0; i < 120; i++) { j = await api('GET', `${b}/jobs/${id}`); if (!/QUEUED|PROCESSING|RUNNING|PENDING/.test((j.job ?? j).status)) break; await sleep(1000); }
  const ov = await api('GET', b); const rows = ov.datasets.map((d) => ({ file: d.fileName, table: d.mapping?.targetTableName ?? d.targetTableName, status: d.status, ...(d.summary ?? d.stats ?? {}) }));
  const zip = await JSZip.loadAsync(await api('POST', `/projects/${p}/export/download`, { outputOption: 'scaffold', frameworkTarget: 'java-17', stylingOption: 'tailwind', includeTypeScriptStrict: true, includeUnitTests: false, includeStorybook: false, includeDocumentation: true, includeMigratedData: true, exportMode: 'source', selectedScreenIds: screens.map((s) => s.id) }));
  const csv = []; for (const f of Object.values(zip.files)) if (/\.csv$/.test(f.name)) csv.push([f.name, (await f.async('string')).trim().split('\n').length - 1]);
  console.log(JSON.stringify({ job: (j.job ?? j).status, state: ov.overallState, datasets: rows, csvRowsInExport: csv }, null, 1)); assert(csv.length, 'no CSV in export');
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });

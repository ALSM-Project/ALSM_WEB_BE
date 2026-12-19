// Ready-to-Run Java build of results that already exist: java-build.mjs <organizationId> <projectId> [name pattern to leave out]. Converts nothing.
import { call, ok, sleep } from './lib.mjs';
const [org, pid, skip] = process.argv.slice(2), headers = { 'x-organization-id': org };
const t = (await ok(null, 'POST', '/auth/login', { email: 'admin@test.example.com', password: process.env.TEST_PASSWORD })).json.accessToken;
const s = (await ok(t, 'GET', `/projects/${pid}/screens`, null, { headers })).json, ids = (Array.isArray(s) ? s : s.items ?? s.data).filter((x) => !skip || !new RegExp(skip, 'i').test(x.name ?? x.fileName ?? x.screenName)).map((x) => x.id);
const dto = { outputOption: 'scaffold', frameworkTarget: 'java-21', stylingOption: 'tailwind', includeTypeScriptStrict: true, includeUnitTests: false, includeStorybook: false, includeDocumentation: true, selectedScreenIds: ids, exportMode: 'ready-to-run' };
const at = Date.now(), r = await call(t, 'POST', `/projects/${pid}/export/build`, dto, { headers }); console.log(ids.length, 'items', r.status, JSON.stringify(r.json).slice(0, 400));
for (let i = 0; i < 150 && r.status < 300; i++) { await sleep(2000); const b = (await ok(t, 'POST', `/projects/${pid}/export/build-status`, dto, { headers })).json;
  if (!/QUEUED|BUILDING|PROCESSING|RUNNING|PENDING/.test(b.uiStatus)) { console.log(((Date.now() - at) / 1000).toFixed(0) + ' s', JSON.stringify(b).slice(0, 700)); break; } }

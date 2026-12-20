import { account, call, ok, project, files, upload, screens, jobs, settle, tally } from './lib.mjs';
const s = (x) => JSON.stringify(x)?.slice(0, 900);
const a = await account('explore'); console.log('login before verify', a.loginBeforeVerify);
console.log('me', s((await call(a.token, 'GET', '/auth/me')).json));
const p = await project(a, 'Explore COBOL', 'COBOL_TO_JAVA');
console.log('upload', s(await upload(a, p, [...files('/fx/cbl', /\.cbl$/i), ...files('/fx/cpy', /\.cpy$/i)])));
const sc = await screens(a, p); console.log('screens', sc.length, s(sc[0]), tally(sc.map((x) => ({ status: x.dependencyStatus }))));
const b = await call(a.token, 'POST', `/projects/${p}/conversions/bulk`, { screenIds: sc.map((x) => x.id) }); console.log('bulk', b.status, s(b.json));
const l = await settle(a, p, 1); console.log(tally(l), s(l[0]), s([...new Set(l.filter((j) => j.status !== 'COMPLETED').map((j) => j.errorMessage ?? j.error ?? j.failureMessage))]));
console.log('result', s((await call(a.token, 'GET', `/conversions/${l.find((j) => j.status === 'COMPLETED')?.id}/result`)).json));
for (const r of ['/notifications', `/projects/${p}/data-migration`, '/audit-logs', '/audit', '/organizations', `/projects/${p}/export/builds`]) { const x = await call(a.token, 'GET', r); console.log(r, x.status, s(x.json)); }

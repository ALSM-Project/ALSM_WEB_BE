// Creates the manual-test accounts through the public API: registration, e-mail verification, role assignment,
// and two signed and paid contracts. Credentials come from the environment and are never printed.
import { call, mailCode, ok } from './lib.mjs';
const domain = 'test.example.com', password = process.env.TEST_PASSWORD, phase = process.argv[2];
const people = { admin: 'Quan Tri', teamlead: 'Truong Nhom', sales: 'Quan Ly Ban Hang', staff: 'Nhan Vien Convert', support: 'Ho Tro', trial: 'Khach Trial', enterprise: 'Khach Enterprise', partner: 'Khach Partner' };
const email = (k) => `${k}@${domain}`;
const login = async (k) => (await ok(null, 'POST', '/auth/login', { email: email(k), password })).json.accessToken;
const me = async (token) => (await ok(token, 'GET', '/auth/me')).json;
if (phase === 'register') {
  for (const [k, name] of Object.entries(people)) {
    if ((await call(null, 'POST', '/auth/login', { email: email(k), password })).status === 200) { console.log(k, 'exists'); continue; }
    await ok(null, 'POST', '/auth/register', { email: email(k), password, fullName: name });
    await ok(null, 'POST', '/auth/verify-email', { email: email(k), code: await mailCode(email(k)) }); console.log(k, 'registered and verified');
  }
} else {
  const admin = await login('admin');
  const users = (await ok(admin, 'GET', '/users')).json, list = Array.isArray(users) ? users : users.items ?? users.data;
  const id = (k) => { const u = list.find((x) => x.email === email(k)); return u.id ?? u._id; };
  for (const [k, role] of [['teamlead', 'TEAM_LEAD'], ['sales', 'SALES_MANAGER'], ['staff', 'CONVERSION_STAFF'], ['support', 'INTERNAL_SUPPORT']]) { await ok(admin, 'PUT', `/users/${id(k)}/roles`, { roles: [role] }); console.log(k, role); }
  const accounts = (await ok(admin, 'GET', '/admin/bank-accounts')).json;
  if (!(accounts.items ?? accounts.data ?? accounts).length) {
    // 999999 is not a bank: a VietQR made from it cannot send real money anywhere.
    await ok(admin, 'POST', '/admin/bank-accounts', { bankName: 'TEST BANK - KHONG CHUYEN TIEN', bankCode: 'TEST', bin: '999999', accountHolderName: 'ALSM TEST', accountNumber: '9900112233', currency: 'VND', country: 'VN', isDefault: true, description: 'Pre-production only' });
    console.log('test receiving account created');
  }
  const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  for (const [k, serviceMode, billingTerms] of [
    ['enterprise', 'SELF_SERVICE_CONVERSION', { mode: 'INSTALLMENT', activationStages: [1], deliveryStages: [], graceDays: 7, reminderDays: [], restrictedActions: [], stages: [{ name: 'Dot 1', trigger: 'SIGNED', days: 3, basisPoints: 5000 }, { name: 'Dot 2', trigger: 'FIXED_DATE', paymentDate: day(30), basisPoints: 5000 }] }],
    ['partner', 'WE_CONVERT_FOR_YOU', { mode: 'ONE_TIME', activationStages: [1], deliveryStages: [], graceDays: 7, reminderDays: [], restrictedActions: [], stages: [{ name: 'Thanh toan mot lan', trigger: 'SIGNED', days: 3, basisPoints: 10000 }] }],
  ]) {
    const token = await login(k), profile = await me(token);
    const org = profile.organizationId ?? profile.organization?.id ?? (await ok(token, 'GET', '/organizations')).json[0]?.id;
    const c = (await ok(admin, 'POST', '/enterprise-contracts', { title: `Hop dong kiem thu ${k}`, serviceMode, contractType: 'ENTERPRISE_HYBRID_MSA', organizationId: org, planTier: 'ENTERPRISE', effectiveDate: day(-1), endDate: day(365),
      customer: { companyName: `Cong ty kiem thu ${k}`, taxId: '0101234567', businessAddress: '10 Duong Kiem Thu, Ha Noi', representativeName: people[k], representativeTitle: 'Giam doc', contactEmail: email(k), contactPhone: '0900000000' },
      scope: { screensQuota: 2000, programsQuota: 2000, storageGb: 50, targetTechnology: 'React + Java', sourceCodeType: 'BMS/COBOL' }, commercialTerms: { totalValue: 100000, currency: 'VND', discountPercent: 0, vatRate: 10 }, billingTerms })).json;
    const cid = c.id ?? c._id ?? c.contract?.id, base = `/enterprise-contracts/${cid}`;
    await ok(admin, 'POST', `${base}/submit-review`, {});
    if ((await ok(admin, 'GET', base)).json.lifecycleStatus === 'READY_FOR_SIGNATURE') await ok(admin, 'POST', `${base}/send`, {});
    await ok(token, 'POST', `${base}/customer-sign/request-otp`, {});
    let code; for (let i = 0; i < 40 && !code; i++) { const q = await (await fetch(`http://127.0.0.1:8025/api/v1/search?query=${encodeURIComponent(`to:${email(k)} subject:OTP`)}`)).json();
      if (q.messages?.length) code = (await (await fetch(`http://127.0.0.1:8025/api/v1/message/${q.messages[0].ID}`)).json()).HTML.match(/letter-spacing:8px[^>]*>(\d{6})</)?.[1]; else await new Promise((r) => setTimeout(r, 500)); }
    await ok(token, 'POST', `${base}/customer-sign`, { signerName: people[k], signerTitle: 'Giam doc', signerEmail: email(k), otpCode: code });
    if ((await ok(admin, 'GET', base)).json.signingProcess?.providerSigningStatus !== 'SIGNED') await ok(admin, 'POST', `${base}/sign`, { signerRole: 'ALSM_PROVIDER', signerName: 'ALSM QA', signerTitle: 'Giam doc', signerEmail: email('admin') });
    const bill = (await ok(token, 'GET', `${base}/billing`)).json;
    console.log('PAY', k, cid, bill.stages[0].reference, bill.stages[0].amountVnd, JSON.stringify(bill.stages.map((s) => [s.sequence, s.amountVnd])));
  }
}

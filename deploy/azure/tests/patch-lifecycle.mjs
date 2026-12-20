// Writes a copy of the repository's lifecycle test that reads the signing OTP from the throwaway Mailpit.
// The repository test predates the mandatory OTP (commit 859f0b1); assertions are left untouched.
import fs from 'node:fs';
const [, , from, to] = process.argv;
const source = fs.readFileSync(from, 'utf8');
const sign = "{ signerName: 'Tran Kiem Thu', signerTitle: 'Giam doc', signerEmail: account.email }";
if (source.split(sign).length !== 2) throw new Error('signing call not found exactly once');
const helper = `async function otpFor(account, id) {
  await ok(\`/enterprise-contracts/\${id}/customer-sign/request-otp\`, account.token, 'POST', {});
  const number = (await contractDoc(id)).contractNumber;
  const mail = 'http://127.0.0.1:8025/api/v1';
  for (let i = 0; i < 20; i++) {
    const { messages } = await (await fetch(mail + '/messages?limit=50')).json();
    const hit = messages.find((m) => m.Subject.includes('OTP') && m.Subject.includes(number));
    if (hit) return (await (await fetch(mail + '/message/' + hit.ID)).json()).HTML.match(/letter-spacing:8px[^>]*>(\\d{6})</)[1];
    await sleep(250);
  }
  throw new Error('OTP mail not received');
}
`;
fs.writeFileSync(to, source.replace('async function sign(', () => helper + 'async function sign(')
  .replace(sign, () => sign.replace(' }', ', otpCode: await otpFor(account, id) }')));

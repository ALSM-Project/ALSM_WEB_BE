# Staging functional regression

Run this only in an isolated local Docker network with fresh synthetic MongoDB,
Redis and a local SMTP sink. Never point the regression at an existing/customer DB.
The HTTP runner deliberately rejects other database names and API origins.

1. Build the backend image (Node 22). The image includes the repository's Unicode
   fonts in `/app/fonts`; no writable font mount is needed.
2. Start API and worker together against a fresh Mongo replica set. Set
   `DISABLE_IN_PROCESS_WORKERS=true` for the API, enable the dedicated conversion
   and validation worker, and share only the isolated storage volume.
3. Disable real signing, SMS, AI and payments. Leave `CASSO_API_KEY` empty, use fresh
   synthetic JWT/MFA/evidence encryption keys and an internal SMTP sink. Configure
   Python/Java and read-only converter release mounts explicitly.
4. Run `npm run test:staging-regression` inside the candidate runtime, with
   `QA_SYNTHETIC_ONLY=true`, `QA_API_ORIGIN=http://audit-api:3000/api/v1`,
   `QA_OUTPUT_DIR` set to a writable fixture output folder, and Mongo URI
   `mongodb://audit-mongo:27017/alsm_fixes_20261130_rc?replicaSet=alsmAudit`.
   It uses real `/auth/login`, JWT/session guards and synthetic persisted users.
5. Parse the saved HTTP PDFs with
   `python test/pdf-runtime-regression.py <fixture-output-dir>` (dev dependency:
   `pypdf`). Render them with Poppler for human inspection. Decode the generated
   QR offline and compare its bank BIN/account/amount/reference with invoice JSON.
6. Capture API/worker readiness and seed cardinalities, restart both without
   changing DB/storage, and compare role grants and the approved bank record.

`test/staging-payment-regression.cjs` inserts fixtures and never clears a database.
A used namespace is rejected. Use a fresh isolated namespace for another run.
The runner produces `http-regression.json`, PDFs, QR and synthetic JSON evidence.
Ordinary unit/E2E tests do not execute this opt-in runner.

## Bank approval and finance permissions

Only `bank_configs` supplies live invoice JSON, PDF and VietQR instructions.
Startup neither selects a default account nor modifies existing bank data.
Unapproved or missing configurations produce `UNAVAILABLE` payment instructions;
payment creation and confirmation are blocked. Conflicting stored totals produce
HTTP 409 and require an approved correction, without rewriting invoice history.
Historical gross-only invoices keep their gross total and an unknown tax breakdown.

An administrator must verify the bank BIN (six digits), full account number,
beneficiary and bank name, then submit all four fields to authenticated
`PUT /api/v1/billing/payment/bank-config`. The server requires
`billing.payments.configure` and stamps `approvedBy`/`approvedAt` itself; client
approval fields are rejected. Only use synthetic account data in local/staging.
The separate bank-account catalog is not an automatic approval of this receiving
configuration. No production account or existing invoice is migrated by this fix.

`billing.payments.confirm` authorizes finance confirmation; platform administrators
use persisted administrator authority. Assign finance permissions deliberately.
Customer payment submission uses the persisted contract customer identity, not
organization membership, client roles or client-supplied user IDs. Force activation
and retry actions require the same confirmation authority. Provider reconciliation
uses a separate internal entry point after provider authentication and bank approval,
and requires an exact issued-invoice amount. There is no public payment simulator.

Contract cosmetic pagination, extra pages, footer positions and visual font styling
are ACCEPTED DEFERRED DEFECTS. This change fixes runtime fonts and financial/legal
content only. Production release still requires isolated AWS staging integration,
admin bank approval, target/environment verification and a rollback rehearsal.

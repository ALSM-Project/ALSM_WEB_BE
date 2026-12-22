# Azure pre-production deploy kit

Everything needed to build and run ALSM on the Azure VM, except secrets. Operating the VM
(`alsm status`, `alsm backup`, `alsm rollback`, ...) is described in `ALSM_AZURE_OPERATIONS_GUIDE.md`.

## What a release is

A release is one ALSM_WEB_BE commit. That commit holds this folder, and `components.lock` in it
pins every other component by full SHA:

| Component | Where it comes from |
|---|---|
| Backend (NestJS) | the ALSM_WEB_BE commit itself |
| COBOL engine | `ALSM_TOOL_BE` at the pinned SHA, built from source in `Dockerfile.backend` |
| convert2fe | `ALSM_TOOL` at the pinned SHA |
| Portals | `ALSM_WEB_FE_1/2/3` at the pinned SHAs, built in `Dockerfile.web` |
| Dockerfiles, compose, nginx, scripts | this folder, from the same commit |

`scripts/package-release.sh` reads only Git objects and refuses a commit that is not on GitHub, so
the same backend commit always gives the same sources. The release keeps `COMMITS` and
`components.lock`; its id is `<UTC time>-<backend sha7>-<engine sha7>`.

## Deploying

From Git Bash on the workstation, with the five sibling repositories checked out next to ALSM_WEB_BE
and fetched:

```
ALSM_SSH_HOST=<user>@<vm> ALSM_SSH_KEY=<private key path> bash deploy/azure/scripts/release.sh [backend ref]
```

The default ref is `origin/develop`. The host and key may instead go in `deploy/azure/.deploy.local`,
which Git ignores. On the VM, `scripts/deploy.sh` builds the images for the release, keeps the worker
concurrency chosen with `alsm concurrency`, starts the stack and waits for health; data volumes and
`/opt/alsm/shared` are never touched.

## Host names and certificates

The release's three host names decide the nginx server names, the URLs built into the portals and the
URLs the API uses (links, e-mails, CORS: set in `docker-compose.yml`, not in `app.env`). `deploy.sh`
takes them, first match wins, from:

1. a base given as its second argument: `user.<base>`, `staff.<base>`, `web3.<base>` (sslip.io);
2. `/opt/alsm/shared/site.env`, which holds the official names once you switch to them:
   ```
   USER_HOST=user.alsmplatform.id.vn
   STAFF_HOST=staff.alsmplatform.id.vn
   WEB3_HOST=workspace.alsmplatform.id.vn
   ```
3. the release running now.

Pre-production keeps the sslip.io names, so there is no `site.env` yet. `deploy.sh` refuses names
outside sslip.io unless a valid certificate that is not self-signed covers all three of them, so the
official names can never go live with a browser warning.

A certificate for the official names can be issued before DNS points to Azure, by DNS-01:
`ssh -t` to the VM, then run `alsm https --agree --dns` with the official names in `site.env`. Let's
Encrypt shows one TXT value per host. Add each one as `_acme-challenge.<host>` at the DNS provider,
without touching any A record, and check it with `nslookup -type=TXT` before you press Enter. The
certificate is stored in `/opt/alsm/letsencrypt` and installed by the first deploy that serves those
names. Without DNS automation, renew it the same way within 90 days; after the DNS cutover, plain
`alsm https --agree` (HTTP-01) renews it.

## Deploying from GitHub Actions

`.github/workflows/azure-release.yml` builds and deploys a release without anyone logging in to the VM:

1. **When it runs.** After `Backend CI Pipeline` succeeds on a push to `develop`, or when started by
   hand for an exact backend commit with successful develop CI (with a *dry run* option).
2. **Build job.** Runs `package-release.sh` on the runner, so the release comes from the same Git
   commits as a workstation release. It builds `ghcr.io/alsm-project/alsm-backend:<backend sha>` and
   `alsm-web:<backend sha>-<host set>`, and pushes them to GHCR. An existing tag is reused, never
   rebuilt or overwritten. The job refuses to go on if a package is public.
3. **Deploy job.** Waits for a reviewer of the `azure-production` environment, logs in to Azure by
   OIDC (no stored secret), and starts `scripts/remote-deploy.sh` on the VM with `az vm run-command`.
   No inbound port is opened.
4. **On the VM.**
   1. Check the inputs, the host names and certificate, and the stack's health.
   2. Pull both images by digest, with the job's token, which expires with the job.
   3. Drain the job queues.
   4. Back up, then verify the backup.
   5. Switch, then health-check every portal.
   6. On failure, roll back to the release that was running.
   7. Keep the last 5 releases.

   The full log is at `/opt/alsm/deploy-<release>.log`.

Automatic releases stop if backend develop advances before build or deployment. For an approved
rollback to an older verified backend commit, dispatch Azure release with that exact SHA. Until the
repository variable `AZURE_USER_HOST` exists, the workflow is skipped.

One-time setup, done by an administrator:

1. **Entra ID app registration** `alsm-github-deploy`, with no secret. Add one federated credential
   for GitHub Actions on `ALSM-Project/ALSM_WEB_BE`, entity *Environment*, name `azure-production`.
2. **Custom role** `ALSM VM Deploy`, assigned to that app on the VM only, with these actions:
   - `Microsoft.Compute/virtualMachines/read`
   - `Microsoft.Compute/virtualMachines/runCommands/read`
   - `Microsoft.Compute/virtualMachines/runCommands/write`
   - `Microsoft.Compute/virtualMachines/runCommands/delete`
3. **GitHub environment** `azure-production`:
   - Required reviewers, with *Prevent self-review* on if there are two or more reviewers.
   - Deployment branches limited to `develop`.
   - Variables `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `AZURE_RESOURCE_GROUP`,
     `AZURE_VM_NAME`, and `AZURE_VM_USER` (optional).
4. **Repository variables** `AZURE_USER_HOST`, `AZURE_STAFF_HOST`, `AZURE_WEB3_HOST` and
   `AZURE_GOOGLE_CLIENT_ID`. These must be the names the VM serves.
5. After the first build, set both GHCR packages to **Private**. Then start a dry run.

   Managed Run Command uses an unnamed public parameter containing the release inputs and an unnamed
   protected parameter containing the short-lived GHCR token. Linux runs the wrapper as the VM user,
   which can lose named environment parameters. The wrapper validates its positional arguments before
   extracting the release and explicitly invokes Bash. The dry run checks the stack, certificate and
   image metadata without switching the release or modifying shared certificates.

   The backup scripts detect the running backend's MongoDB connection. Local MongoDB uses the replica
   set oplog; Atlas uses a logical dump of the configured application database over the app network.
   The verification restores into an isolated temporary MongoDB and compares the live and restored
   inventories and storage. Atlas verification requires read access to the application collections and
   stable data during the dump and verification. A target mismatch, checksum failure or data difference
   prevents the automated release from switching. The connection URI is never written to the backup.


## Multi-repository CI and component synchronization

Each component uses its own `.github/workflows/ci.yml` and the required `Build & Validate` check.

| Component | CI |
|---|---|
| ALSM_WEB_FE_1 / FE_2 / FE_3 | Node 22, design-color checks, lint, Vitest, TypeScript/Vite build; existing verified source releases |
| ALSM_TOOL_BE | Java 21, Maven CI compiler lint, normal unit tests, JAR build |
| ALSM_TOOL | Python 3.11, Ruff correctness checks, compileall, BMS/DSPF unit tests, source artifact |
| ALSM_WEB_BE | Node 22, lint, unit/E2E, type check, NestJS build, Docker build, deployment and synchronization regressions |

Source branches differ per repository and are defined once in `SOURCE_BRANCHES` in
`scripts/component-sync.py`:

| Repository | Source branch |
|---|---|
| ALSM_WEB_BE, ALSM_WEB_FE_1/2/3 | `develop` |
| ALSM_TOOL_BE, ALSM_TOOL | `main` (their default branch) |

The two tool repositories integrate on `main`; their `develop` branches are not release sources.
Both tool repositories run the required `Build & Validate` CI on pushes to `main`. The two original
tool pins predate successful CI; they are allowed as unchanged migration baselines only. Every changed
SHA must carry verified CI evidence from its own source branch and must be reachable from that
branch's current head.

`Synchronize verified components` runs on backend develop every ten minutes, subject to GitHub's
scheduler availability. It inspects all five current source-branch heads and their latest push CI
runs. It requires the successful `Build & Validate` job and required build/lint/test steps,
rejects older, failed, pending and non-fast-forward candidates, and records the exact SHA,
workflow run ID and attempt in `# ci-proof` comments in `components.lock`. It creates or
updates a single reviewed PR on `chore/component-lock-sync`, built from the latest backend
develop. A second scan before publication and a Git push lease prevent stale updates and
lost concurrent changes. Superseded proposals are closed if no verified updates remain.
The scheduled scan needs no credentials in component workflows and recovers from missed
or delayed schedules. A manual dry run can preview the current state immediately.

Backend CI verifies every changed pin against public GitHub CI evidence and checks the
lock structure. The existing Azure workflow verifies backend develop CI before release,
defers image build until all five component SHAs carry CI evidence, packages exactly the pinned Git objects, and still waits for `azure-production` approval.
The proof comments are ignored by the existing release packager.

### One-time GitHub App setup

Create two private organization GitHub Apps in **ALSM-Project → Settings → Developer
settings → GitHub Apps → New GitHub App**. Set the homepage to the backend repository,
disable webhooks, and select **Only on this account**. Separate installations make
their maximum permissions as narrow as their runtime tokens.

| App | Selected repositories | Repository permissions |
|---|---|---|
| ALSM component CI reader | ALSM_WEB_FE_1, ALSM_WEB_FE_2, ALSM_WEB_FE_3, ALSM_TOOL_BE, ALSM_TOOL | Actions read; Contents read; Metadata read (automatic) |
| ALSM component PR writer | ALSM_WEB_BE only | Contents read/write; Pull requests read/write; Metadata read (automatic) |

Do not grant organization/account permissions or add either App to a bypass list.
Install each App on the selected repositories only. Generate a private key for each App.
Keep the keys in the backend GitHub environment `component-sync`, restricted to the
`develop` branch with no production approval requirement. This is separate from
`azure-production`.

In **ALSM_WEB_BE → Settings → Secrets and variables → Actions → Variables** create:

- `ALSM_COMPONENT_READER_APP_ID` — numeric App ID of the reader.
- `ALSM_COMPONENT_WRITER_APP_ID` — numeric App ID of the writer.
- `ALSM_COMPONENT_SYNC_ENABLED` — leave `false` until setup and PR reviews are complete.

In **Settings → Environments → component-sync → Environment secrets** create:

- `ALSM_COMPONENT_READER_PRIVATE_KEY` — contents of the reader PEM.
- `ALSM_COMPONENT_WRITER_PRIVATE_KEY` — contents of the writer PEM.

The workflow creates short-lived installation tokens with explicit repository scopes and
permissions. The App action revokes tokens at job completion. The GitHub App credentials
are never distributed to the five component repositories.

On each source branch (`develop`, or `main` for the two tool repositories), require a pull request and strict **Build & Validate** status
check from GitHub Actions, dismiss stale reviews when the branch changes, prohibit force
pushes and branch deletion, and enforce the rules for administrators. Protect existing
default branches according to the team's policy. Reserve `chore/component-lock-sync`
for the writer App; automation uses a lease only on that branch and never merges PRs.

### Activation and rollback

1. Review and merge any tool CI PRs into the protected `main` branches of the two tool repositories.
   Wait for their `main` CI to succeed.
2. Review and merge the backend synchronization PR into develop. Its normal backend CI
   runs the Azure verification gate; image build is deferred until both tool pins have source-branch CI evidence.
3. In Actions, run **Synchronize verified components** on develop with `dry_run=true`.
   This previews the real states without creating a branch or PR.
4. After checking the GitHub App setup, set `ALSM_COMPONENT_SYNC_ENABLED=true`.
   Alternatively run the workflow with `dry_run=false` for the first reconciliation.
5. Review the automatically generated lock PR and its backend CI. Merge via GitHub.
   Approval of the separate Azure release remains required; it deploys by immutable
   image digests and retains the existing health, backup, rollback and retention behavior.

If a component regression is discovered, set the activation variable to `false`,
revert the component lock and its CI evidence using a normal backend PR, and verify
the historical exact SHA through the required CI check. After merging and checking the
approved release, re-enable synchronization when the source component is corrected.
An intentional rollback can also dispatch **Azure release** with a previous verified
backend develop SHA, subject to the existing production approval. Historical CI runs must
still be available for new manual CI-evidence checks. The VM retains its automatic
failure rollback to the previously running release.

Run local regression checks without GitHub or Azure writes:

```bash
python3 -m unittest discover -s deploy/azure/tests -p test_component_sync.py -v
python3 deploy/azure/scripts/component-sync.py sync
bash deploy/azure/tests/component-package.sh
bash deploy/azure/tests/deployment-safety.sh
```

The preview reads public GitHub data; all six repositories are currently public.
The automated reconciliation uses the scoped reader App for cross-repository API reads.

## Never in this folder

Secrets (`/opt/alsm/shared` on the VM: `app.env`, `mongo.env`, `redis.env`, certificates, the IP
allow list, test-account passwords), backups, test results, contract or invoice documents, and the
VM's address or SSH key. `.gitignore` here excludes them; CI also refuses tracked `.env`, `.pem` and
`.key` files.

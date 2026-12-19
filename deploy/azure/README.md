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
   hand for any pushed commit (with a *dry run* option).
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

Re-running an older run's deploy job redeploys exactly its images. Until the repository variable
`AZURE_USER_HOST` exists, the workflow is skipped.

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


## Changing a component

1. Push the component's commit and let its CI pass.
2. Change its line in `components.lock` (full SHA) in a backend pull request.
3. Deploy that pull request's branch to pre-production, test, then merge.

Engine and backend change together when generated code and the backend's Ready-to-Run post-processing
depend on each other: pin the engine in the same pull request as the backend change that needs it.

## Never in this folder

Secrets (`/opt/alsm/shared` on the VM: `app.env`, `mongo.env`, `redis.env`, certificates, the IP
allow list, test-account passwords), backups, test results, contract or invoice documents, and the
VM's address or SSH key. `.gitignore` here excludes them; CI also refuses tracked `.env`, `.pem` and
`.key` files.

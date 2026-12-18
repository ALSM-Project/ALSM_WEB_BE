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

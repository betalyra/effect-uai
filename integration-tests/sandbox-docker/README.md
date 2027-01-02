# sandbox-docker: integration test

Live test for `@effect-uai/docker`. It creates real sandboxes through the
Docker Sandboxes daemon on this machine, or in Docker Cloud, and deletes them
again.

Excluded from the default `pnpm test` run. This folder is a standalone package
outside the pnpm workspace, like the other sandbox tests.

## Prerequisites

- The workspace installed and built once from the repo root: `pnpm install && pnpm build`
- For local sandboxes: the `sbx` CLI 0.56.0 or later, signed in, with its daemon
  running and its API turned on (see `docs/sandboxes/providers/docker.md`)
- For Docker Cloud: a Docker account with Docker Sandboxes, and a personal access token

## Run

```bash
# install once
pnpm -C integration-tests/sandbox-docker install

# local daemon, from the repo root
pnpm test:integration:docker

# Docker Cloud; sandboxes may be billed while they run
DOCKER_SANDBOX_TARGET=cloud DOCKER_API_USERNAME=... DOCKER_API_PAT=... pnpm test:integration:docker
```

Set `DOCKER_SANDBOX_KIT` to boot from a kit other than Docker's default.

## What it covers

- `exec` with argv and with a shell string, `execStream`, environment, exit codes
- stdin, and end of input for a command that gets none
- the process is gone after a timeout and after its scope closes
- file write, read, list and remove, with binary contents and an awkward name
- deletion with the scope; `detached` and `attach`
- publishing a port
- the typed refusal of `Network.blocked`

Not covered: kits with credentials or volumes, `policyIds`, `storageMounts`,
and the cloud `timeout`.

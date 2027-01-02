# sandbox-microsandbox — integration test

End-to-end test for `@effect-uai/microsandbox`. Boots a real microVM
via the local `msb` runtime, exercises exec / streaming / FS / list /
scope finalizer, and tears it down.

Excluded from the default `pnpm test` run.

This package is a **standalone**, deliberately kept out of the pnpm
workspace so its native deps (`microsandbox`, vitest's esbuild binary)
don't get pulled into the monorepo's root `node_modules`. Same pattern
as [`recipes-extras/`](../../recipes-extras/).

## Prerequisites

- Linux with KVM **or** macOS on Apple Silicon
- Node ≥ 22 (the SDK relies on `await using` / `Symbol.asyncDispose`)
- The workspace built once from the repo root: `pnpm build`
- Network access: the secret and allowlist tests call `postman-echo.com`,
  `httpbin.org`, `example.com` and `www.iana.org`

## Run

```bash
# install once
pnpm -C integration-tests/sandbox-microsandbox install

# install the microsandbox runtime once (into ~/.microsandbox)
(cd integration-tests/sandbox-microsandbox &&
  node --input-type=module -e 'import { ensureRuntime } from "microsandbox"; await ensureRuntime()')

# run from the repo root (uses this folder's local vitest)
pnpm test:integration
```

Override the OCI image via env:

```bash
MSB_IMAGE=python:3.12 pnpm test:integration
```

The local `pnpm-workspace.yaml` and `link:`-based deps are
explained in [`recipes-extras/README.md`](../../recipes-extras/README.md).

## What it covers

- Provisioning a sandbox bound to an Effect scope (auto-destroy on exit).
- `exec` with a shell string and with argv, env, cwd, stdin, timeout.
- Streaming `execStream` and `spawn`, including stream stdin.
- Filesystem write → read → list roundtrip.
- Secrets: placeholder in the guest, real value only in headers to a listed host.
- Network allowlist, on a fresh and on a restored sandbox.
- Volumes, snapshots and restore.
- Detached sandboxes, and `attach` to a running and a stopped one.

Not exercised here: attaching to a paused sandbox.

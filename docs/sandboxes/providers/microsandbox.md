---
title: Microsandbox
description: "Local microVM sandbox provider: no API key, no cloud, real microVMs on your machine."
---

[Microsandbox](https://microsandbox.dev) boots real microVMs locally
(KVM on Linux, Apple Hypervisor on macOS): fast cold start, kernel
isolation, no network round-trip. This adapter wraps its
[`microsandbox`](https://www.npmjs.com/package/microsandbox) Node SDK
and maps it onto the core `SandboxService` shape.

Good fit for: local dev, CI runners, anywhere "no API key, no cloud
account" matters. Less good fit for: production multi-tenant workloads
(use a managed provider).

## Install

```sh
pnpm add @effect-uai/core @effect-uai/microsandbox microsandbox effect
```

Requires `microsandbox` 0.8. Creating a sandbox doesn't download the
runtime, so install it once from your project folder:

```sh
node --input-type=module -e 'import { ensureRuntime } from "microsandbox"; await ensureRuntime()'
```

`ensureRuntime()` reuses a runtime it finds, so you can also call it at
application startup. There is no daemon to start.

Requirements: Linux with KVM, or macOS on Apple Silicon. Node ≥ 22.

## Wire it up

```ts
import { Effect, Layer } from "effect"
import { layer as microsandboxLayer } from "@effect-uai/microsandbox/MicrosandboxSandbox"

const provider = microsandboxLayer({
  defaultImage: "python:3.12", // optional, fallback when request omits `image`
})
```

`microsandboxLayer` registers two service tags and four capability
markers from one underlying implementation:

- **`MicrosandboxSandbox`**: the typed tag. Yield this for the
  narrowed request shape (`cpus`, `memory`, `replace`, `detached`,
  `idleTimeout`, …).
- **`Sandbox`**: the generic tag. Yield this for provider-portable
  code; only `CommonCreateRequest` is accepted at the call site.
- Capability markers shipped: `SandboxSnapshots`, `SandboxVolumes`,
  `SandboxSecretInjection`, `SandboxHostnameAllowlist`. See
  [capabilities](#capabilities) below.

## Config

```ts
interface MicrosandboxConfig {
  readonly defaultImage?: string
}
```

There's no API key: everything runs locally. `defaultImage` is the OCI
ref used when a create request omits `image` (or sets it to
`ImageRef.Default`). Leaving it unset is fine if every call site
supplies its own image.

## Request shape

```ts
interface MicrosandboxCreateRequest extends Omit<CommonCreateRequest, "secrets"> {
  readonly secrets?: ReadonlyArray<MicrosandboxBoundSecret> // no `header` field
  readonly name?: string // explicit id (else auto-generated)
  readonly cpus?: number
  readonly memory?: Memory.Input // bytes, branded Memory, or "1 GiB"
  readonly workdir?: string
  readonly user?: string
  readonly maxDuration?: Duration.Input // hard wall-clock cap
  readonly idleTimeout?: Duration.Input // auto-shutdown when idle
  readonly replace?: boolean | { readonly graceMs: number }
  readonly detached?: boolean
}
```

On top of [`CommonCreateRequest`](/sandboxes/#pick-an-image)
(`image`, `timeout`, `env`, `network`, `volumes`):

- **`name`**: explicit sandbox id. Microsandbox keys by name; omit it
  and the adapter generates `eff-uai-<random>`.
- **`cpus` / `memory`**: VM sizing. `memory` accepts a byte count, a
  [`Memory`](/sandboxes/#cpu-memory-and-other-sizing-knobs) branded value, or a
  human string like `"1 GiB"` / `"512 MiB"`, rounded up to whole MiB
  before handing off to the SDK. Defaults come from the SDK builder.
- **`workdir` / `user`**: process cwd and effective user inside the
  guest.
- **`maxDuration`**: hard wall-clock cap on the sandbox. Distinct
  from `timeout` on `CommonCreateRequest`, which the adapter also maps
  here (both round up to whole seconds for the SDK).
- **`idleTimeout`**: auto-shutdown after this much idle time. Useful
  for "leave it running, but cap the bill" semantics.
- **`replace`**: if a sandbox with the same `name` is alive, stop it
  first. `true` uses the SDK's default grace; `{ graceMs }` waits then
  `SIGKILL`s. Not available when booting from a snapshot.
- **`detached`**: see [detached sandboxes](#detached-sandboxes) below.

### Detached sandboxes

```ts
const sb =
  yield *
  msb.create({
    name: "long-running",
    image: Image.registry("python:3.12"),
    detached: true, // ← survives scope close
  })
```

The default lifetime model destroys the sandbox when its scope closes.
`detached: true` skips that: the scope finalizer just drops the
connection, and the microVM keeps running. Clean up later with
`Sandbox.destroy(id)`.

Pair `detached` with `name` so you can `attach(id)` back to it in a
later Effect. `attach` starts the sandbox if it's stopped and resumes it
if it's paused. It never stops the sandbox, neither on scope close nor
when your process exits.

A sandbox that isn't detached also stops when your process exits, even if
the scope never got to close.

### Network allowlist

```ts
const sb =
  yield *
  msb.create({
    image: Image.registry("python:3.12"),
    network: Network.allowHosts("api.github.com"),
  })
```

Listing hosts turns on TLS inspection, because Microsandbox only allows
HTTPS by hostname when it can check which host the request is for. The
guest's system trust store is set up for you. Tools that bring their own
certificates need to be pointed at the CA in the guest, for example
`NODE_EXTRA_CA_CERTS=/.msb/tls/ca.pem` for Node or
`REQUESTS_CA_BUNDLE=/.msb/tls/ca.pem` for Python's `requests`.

Only HTTP and HTTPS get through to a listed host. For other protocols,
such as a database connection, allow the address with `cidrs`. An
allowlist with only `cidrs` leaves TLS alone.

### Snapshots

```ts
const id = yield * Sandbox.snapshot(sb, "deps-installed")

const fresh =
  yield *
  msb.create({
    image: Image.snapshot(id),
    cpus: 2,
    network: Network.blocked,
  })
```

A snapshot saves the filesystem, not running processes. The source
sandbox keeps running. The id is the name you pass in, and a name can't
be taken twice: destroy the old snapshot before reusing it.
`destroySnapshot(id)` also deletes checkpoints you added to the same
snapshot with the `msb` CLI.

The request applies to the restored sandbox as usual, with these limits:

- **`secrets` and `replace` fail with `SandboxUnsupported`.** A sandbox
  that needs secrets has to boot from an image.
- **Set `network` explicitly** if egress matters. Without it, the sandbox
  gets the policy saved with the snapshot or the default one.
- **Prefer `cidrs` over hosts in an allowlist.** TLS inspection can't be
  turned on while restoring, so HTTPS to a listed host may be blocked.
- **Mount the volumes again.** A snapshot doesn't contain the source's
  named volumes, and restoring fails if one is missing from `volumes`.
- **A restored sandbox keeps running if your process crashes** before the
  scope closes. Clean it up with `Sandbox.destroy(id)`.

### Secrets

See the [secrets section](/sandboxes/#inject-secrets)
in the overview for what `BoundSecret` is and why it exists.

```ts
const sb =
  yield *
  msb.create({
    image: Image.registry("node:22"),
    secrets: [
      {
        name: "OPENAI_KEY", // env var in the guest, holds "$MSB_OPENAI_KEY"
        value: Redacted.make("sk-..."),
        hosts: ["api.openai.com"], // only these hosts receive the real value
      },
    ],
  })

yield *
  sb.exec({
    cmd: 'curl -s https://api.openai.com/v1/models -H "Authorization: Bearer $OPENAI_KEY"',
  })
```

Microsandbox-specific notes:

- **You send the header.** The env var holds a placeholder. Put it in
  whichever request header the API expects, and the real value is swapped
  in on the way to a listed host. That's why `MicrosandboxBoundSecret`
  has no `header` field; setting one through the generic `Sandbox.create`
  fails with `SandboxUnsupported`.
- **Headers only, HTTPS only.** A placeholder in the URL or the body is
  never replaced. A request that carries it to a host you didn't list is
  blocked.
- **List hosts you trust not to echo headers.** A host that returns
  request headers in its response hands the real value back to the guest.
- **`*.example.com`** covers `example.com` and all its subdomains. A bare
  `*` is rejected.
- **Tools with their own certificates** need the CA from
  [network allowlist](#network-allowlist) here too.
- **On headless Linux, set `MSB_SECRET_STORE=file`.** Microsandbox keeps
  the value in the host's credential store until the sandbox is removed,
  and CI machines usually don't have one.

## Capabilities

| Marker                     | Shipped | Notes                                                                                              |
| -------------------------- | ------- | -------------------------------------------------------------------------------------------------- |
| `SandboxSnapshots`         | ✓       | Filesystem only, taken while the source runs; see [snapshots](#snapshots).                         |
| `SandboxVolumes`           | ✓       | Named persistent volumes; `quotaBytes` rounded up to MiB.                                          |
| `SandboxSecretInjection`   | ✓       | Request headers only; see [secrets](#secrets).                                                     |
| `SandboxHostnameAllowlist` | ✓       | Turns on TLS inspection; see [network allowlist](#network-allowlist).                              |
| `SandboxPauseResume`       | no      | `stop()` + `start()` resumes from disk, not RAM. Different semantics.                              |
| `SandboxCustomImage`       | no      | OCI registry refs and snapshots only: no Dockerfile.                                               |
| `SandboxPortExposure`      | no      | Ports forward at **create** time via the SDK's port mapping; runtime `exposePort` isn't supported. |
| `SandboxKernelSession`     | no      | No Jupyter/REPL surface.                                                                           |
| `SandboxPty`               | no      | Use `execStream` for byte-oriented IO.                                                             |

Calling `snapshot(from)` or `exposePort(instance, port)` against an
unmarked layer is a **compile-time** error, not a runtime
`SandboxUnsupported`. The unmarked-but-attempted case only fires if
you reach into `service.ports.expose` directly past the marker check.

## Errors

| What went wrong                        | Error                          |
| -------------------------------------- | ------------------------------ |
| Name already taken                     | `SandboxAlreadyExists`         |
| Unknown sandbox, snapshot or volume id | `SandboxNotFound`              |
| `exec` ran past its `timeout`          | `SandboxTimeout` (`exec`)      |
| Filesystem failure                     | `SandboxExecFailed`            |
| Dockerfile request                     | `SandboxUnsupported` (`image`) |
| Missing image + no `defaultImage`      | `SandboxUnsupported` (`image`) |
| `secrets` or `replace` with a snapshot | `SandboxUnsupported`           |
| Custom secret `header` via generic     | `SandboxUnsupported`           |
| Empty argv array                       | `SandboxInvalidRequest`        |
| Anything else on create / lookup       | `SandboxCreateFailed`          |

Recover per-tag with `Effect.catchTag` / `Stream.catchTag`.

## Known quirks

- **`pid` on `ProcessHandle` is `0`.** The SDK has no getter for it yet.
- **`exec` restarts a stopped sandbox.** If `idleTimeout` or
  `maxDuration` stopped it, the next `exec` or file call boots it again
  with its files but without its processes.
- **Missing runtime.** If the runtime isn't [installed](#install),
  `create` fails with `SandboxCreateFailed`.

## Upgrading from microsandbox 0.6

Stop your sandboxes and upgrade every tool on the machine that uses
microsandbox together, including the `msb` CLI: older versions can't read
the upgraded data. Snapshots taken with 0.6 don't show up in
`listSnapshots`, so take them again.

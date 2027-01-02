---
title: OpenShell
description: "Run agent code on your own NVIDIA OpenShell gateway, with every outbound connection denied unless a policy allows it."
---

[NVIDIA OpenShell](https://docs.nvidia.com/openshell/latest/) runs sandboxes
on a gateway you operate: your laptop, a server, or a Kubernetes cluster. Code
in a sandbox can reach only the files and hosts its policy names.

Good fit for: agents that handle sensitive code or data, teams that already
run a gateway, GPU workloads.

## Install

```sh
pnpm add @effect-uai/core @effect-uai/openshell @ai-openshell/sdk effect
```

You also need Node.js 20.3 or later and
[a running gateway](https://docs.nvidia.com/openshell/latest/about/installation).
Keep the SDK and the gateway on the same OpenShell release.

## Wire it up

Against a remote gateway with an OIDC token:

```ts
import { Config, Effect, Layer } from "effect"
import { layer as openShellLayer } from "@effect-uai/openshell/OpenShellSandbox"

const provider = Layer.unwrap(
  Effect.gen(function* () {
    const oidcToken = yield* Config.Redacted("OPENSHELL_TOKEN")
    return openShellLayer({ gateway: "https://gateway.example.com", oidcToken })
  }),
)
```

A local gateway expects a client certificate instead:

```ts
import { readFileSync } from "node:fs"
import { Redacted } from "effect"

const provider = openShellLayer({
  gateway: "https://localhost:17670",
  caCert: readFileSync(`${mtls}/ca.crt`),
  clientCert: readFileSync(`${mtls}/tls.crt`),
  clientKey: Redacted.make(readFileSync(`${mtls}/tls.key`)),
})
```

Then create a sandbox and use it like any other:

```ts
const program = Effect.gen(function* () {
  const sb = yield* Sandbox.create({
    image: Image.registry("python:3.12"),
    network: Network.allowHosts("api.github.com"),
  })
  yield* sb.files.write("/tmp/script.py", script)
  return yield* sb.exec({ cmd: ["python", "/tmp/script.py"] })
}).pipe(Effect.scoped, Effect.provide(provider))
```

The layer registers `Sandbox` for portable code and `OpenShellSandbox` for the
[OpenShell options](#request-shape) below.

## Config

| Field                                     | Meaning                                                                      |
| ----------------------------------------- | ---------------------------------------------------------------------------- |
| `gateway`                                 | Gateway URL. Required.                                                       |
| `caCert`                                  | CA certificate (PEM). Defaults to the system roots.                          |
| `clientCert`, `clientKey`                 | mTLS client identity (PEM). Always set both.                                 |
| `oidcToken`                               | A fixed OIDC token.                                                          |
| `oidcTokenProvider`                       | A renewing one, such as `clientCredentials(...)` from the SDK.               |
| `edgeToken`                               | Cloudflare Access token.                                                     |
| `workspace`                               | Workspace for every operation. Defaults to `"default"`.                      |
| `defaultImage`                            | Image for requests without one. Defaults to the gateway's image.             |
| `readyTimeout`                            | How long `create` and `attach` wait, image pull included. Defaults to 5 min. |
| `insecureSkipVerify`, `allowInsecureAuth` | Development only: skip TLS checks, send tokens over plain HTTP.              |

Use one of `oidcToken`, `oidcTokenProvider`, and `edgeToken`. The layer fails
with `SandboxInvalidRequest` when credentials contradict each other. It does
not contact the gateway, so a wrong address surfaces on your first operation.

Already have an `OpenShellClient`? Use
`layerFromClient(client.sandbox, { workspace })`.

## Request shape

```ts
const sb =
  yield *
  Effect.flatMap(OpenShellSandbox, (openShell) =>
    openShell.create({
      image: Image.registry("python:3.12"),
      name: "train-42",
      labels: { team: "research" },
      gpu: true,
      providers: ["my-github"],
      detached: true,
    }),
  )
```

On top of `image`, `env`, and `network`:

- **`name`**: the sandbox's name and id. The gateway picks one when omitted.
  Keep it short: a gateway can limit it to 19 characters.
- **`workspace`**: overrides the layer's workspace. The sandbox's id is then
  `workspace/name`, which `attach` and `destroy` understand.
- **`labels`**: for filtering with the `openshell` CLI.
- **`gpu`**: request a GPU.
- **`providers`**: [credentials](#credentials) to attach.
- **`policy`**: an [OpenShell policy](#finer-rules-with-policy).
- **`detached`**: keep the sandbox when the scope closes. Find it again with
  `Sandbox.attach(id)` and clean up with `Sandbox.destroy(id)`.

Sandboxes have no lifetime of their own: `timeout` on `Sandbox.create` fails
with `SandboxUnsupported`. Close the scope to end one, or wrap your program in
`Effect.timeout`.

### Images

On Docker and Podman gateways, the sandbox runs as the image's user, or as UID
1000 when the image names none. An image that explicitly runs as root is
rejected unless your `policy` sets a `process.runAsUser`. `files` needs `sh`
and coreutils in the image.

## Network

| You pass                  | The sandbox can reach                               |
| ------------------------- | --------------------------------------------------- |
| nothing                   | what the gateway's or the image's own policy allows |
| `Network.blocked`         | nothing                                             |
| `Network.allowHosts(...)` | those hosts on ports 443 and 80, from any program   |
| `Network.allowCidrs(...)` | those ranges on ports 443 and 80, from any program  |
| `Network.open`            | fails with `SandboxUnsupported`                     |

Without an image policy or an administrator's settings, "nothing" also means
no access.

- **Wildcards** need three labels: `*.example.com` works, `*.com` does not.
  `*.example.com` does not cover `example.com` itself, and `*` stands for one
  label. Use `**.example.com` for any depth.
- **Bare names only.** `https://example.com` and `example.com:8443` are
  rejected with `SandboxInvalidRequest`. For other ports use
  [`policy`](#finer-rules-with-policy).
- **Private addresses** are reachable through an exact host or a CIDR, not
  through a wildcard host.
- **Loopback and link-local ranges** are always blocked. A CIDR that overlaps
  them, `0.0.0.0/0` included, is rejected with `SandboxInvalidRequest`.

A gateway administrator can apply a global policy. It replaces whatever you
pass here.

### File access

Passing `network` gives the sandbox OpenShell's default file access: read-only
system directories such as `/usr` and `/etc`, and read-write on the working
directory and `/tmp`. This replaces a policy that is built into the image. If
your image ships one, or you need other paths, pass `policy` instead.

### Finer rules with `policy`

`policy` takes OpenShell's own policy, so you can limit access per program,
port, or HTTP method:

```ts
openShell.create({
  policy: {
    version: 1,
    filesystem: {
      includeWorkdir: true,
      readOnly: ["/bin", "/usr", "/lib", "/etc", "/proc", "/dev/urandom"],
      readWrite: ["/tmp", "/dev/null"],
    },
    networkPolicies: {
      postgres: {
        endpoints: [{ host: "db.internal.example.com", ports: [5432], protocol: "tcp" }],
        binaries: [{ path: "/usr/bin/psql" }],
      },
    },
  },
})
```

It is the whole policy, so list the file paths your programs need. An empty
`binaries` list allows no program. `policy` and `network` are exclusive:
passing both fails with `SandboxInvalidRequest`. See the
[policy reference](https://docs.nvidia.com/openshell/latest/how-it-works/policies/schema)
for every field.

## Credentials

The gateway holds your credentials, and code in the sandbox sees placeholders.
Store one with the CLI, then attach it by name:

```sh
openshell provider create --name my-github --type github --from-existing
```

```ts
openShell.create({ providers: ["my-github"] })
```

An attached provider also opens the hosts in its profile, on top of your
`network`. Combining `providers` with `Network.blocked` is rejected for that
reason.

`secrets` on `Sandbox.create` fails with `SandboxUnsupported`.

## Running processes

Commands run without a login shell, so profile files never change their
output. A string `cmd` goes through `sh -c`.

- **Stopping.** `kill`, a closed scope, and an exec `timeout` send `SIGKILL`
  to the command and the children in its process group. A child that starts
  its own session with `setsid` survives until the sandbox is destroyed.
- **After `kill`**, `exit` and `events` fail with `SandboxExecFailed`, because
  the gateway reports no exit code for a cancelled command.
- **Read the events of chatty processes.** Unread output pauses the process
  once the buffers fill. Fork `Stream.runDrain(process.events)` if you do not
  need it.
- **stdin** is limited to 4 MiB for a string or bytes. A stream can be longer,
  but the command ends with exit code 74 if it falls more than 4 MiB behind.
- **`pid` is always `0`.**

## Files

`files` works with any path and any bytes, and `write` splits large contents
for you. A few details:

- The policy decides what is writable. Stay in the working directory or `/tmp`
  by default.
- `mkdir` creates missing parents. `write` does not.
- `remove` takes a file or an empty directory. For a tree, run
  `sb.exec({ cmd: ["rm", "-rf", "--", path] })`.
- A write above 2 MiB happens in steps, so other processes can see a partial
  file.

## Expose a port

```ts
yield * sb.spawn({ cmd: ["python", "-m", "http.server", "8080", "--bind", "127.0.0.1"] })
const { url } = yield * Sandbox.exposePort(sb, 8080)
```

The server must listen on loopback and speak HTTP. Use the URL as returned: a
local gateway answers only on your machine, and a gateway that requires client
certificates requires them here too. Otherwise anyone who can reach the gateway
can open the URL, so authenticate in your application.

## Capabilities

| Marker                     | Shipped | Notes                                               |
| -------------------------- | ------- | --------------------------------------------------- |
| `SandboxHostnameAllowlist` | ✓       | Hosts and CIDRs, on ports 443 and 80.               |
| `SandboxPortExposure`      | ✓       | HTTP, through the gateway.                          |
| `SandboxSecretInjection`   | no      | Attach [gateway credentials](#credentials) by name. |
| `SandboxSnapshots`         | no      |                                                     |
| `SandboxVolumes`           | no      |                                                     |
| `SandboxPauseResume`       | no      |                                                     |
| `SandboxCustomImage`       | no      | Push to a registry the gateway can pull from.       |
| `SandboxKernelSession`     | no      |                                                     |
| `SandboxPty`               | no      |                                                     |

## Errors

| What happened                                                       | Error                                |
| ------------------------------------------------------------------- | ------------------------------------ |
| Missing or refused credentials                                      | `SandboxAuthFailed`                  |
| Name already taken                                                  | `SandboxAlreadyExists`               |
| Sandbox does not exist                                              | `SandboxNotFound`                    |
| Not ready within `readyTimeout`                                     | `SandboxTimeout` (`create`/`attach`) |
| Exec `timeout` exceeded                                             | `SandboxTimeout` (`exec`)            |
| Request or policy the gateway rejects                               | `SandboxInvalidRequest`              |
| Gateway limit reached                                               | `SandboxQuotaExceeded`               |
| `timeout`, `secrets`, `volumes`, snapshot, Dockerfile, open network | `SandboxUnsupported`                 |
| A file operation failed                                             | `SandboxExecFailed`, with the reason |
| Gateway unreachable, image pull failed                              | `SandboxCreateFailed`                |

A sandbox that never becomes ready is deleted for you. The gateway refuses
that while it is still starting the sandbox, for example during a long image
pull. The adapter then logs a warning, and you remove it later with
`openshell sandbox delete`.

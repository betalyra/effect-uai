---
title: OpenShell
description: "Run agent code on your own NVIDIA OpenShell gateway, where a sandbox reaches only the hosts you allow."
---

[NVIDIA OpenShell](https://docs.nvidia.com/openshell/latest/) runs sandboxes on
a gateway you operate: your laptop, a server, or a Kubernetes cluster. A sandbox
can't reach anything you didn't allow, and your API keys stay on the gateway.

Good fit for: agents that handle private code or data, teams that share a
gateway, GPU workloads. Less good fit for: trying something out quickly, since
you run the gateway yourself.

## Install

```sh
pnpm add @effect-uai/core @effect-uai/openshell @ai-openshell/sdk effect
```

You also need [a running gateway](https://docs.nvidia.com/openshell/latest/about/installation)
and Node 20.3 or later. Keep the SDK and the gateway on the same OpenShell
release.

## Wire it up

A local gateway expects a client certificate. OpenShell keeps it in
`~/.config/openshell/gateways/<name>/mtls`:

```ts
import { readFileSync } from "node:fs"
import { Effect, Redacted } from "effect"
import * as Sandbox from "@effect-uai/core/Sandbox"
import * as Image from "@effect-uai/core/SandboxImage"
import * as Network from "@effect-uai/core/SandboxNetwork"
import { layer as openShellLayer } from "@effect-uai/openshell/OpenShellSandbox"

const provider = openShellLayer({
  gateway: "https://localhost:17670",
  caCert: readFileSync(`${mtls}/ca.crt`),
  clientCert: readFileSync(`${mtls}/tls.crt`),
  clientKey: Redacted.make(readFileSync(`${mtls}/tls.key`)),
})

const program = Effect.gen(function* () {
  const sb = yield* Sandbox.create({
    image: Image.registry("python:3.12"),
    network: Network.allowHosts("api.github.com"),
  })
  return yield* sb.exec({ cmd: ["python", "-c", "print(2 + 2)"] })
})

await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(provider)))
```

For a remote gateway, pass a token instead:

```ts
const provider = Layer.unwrap(
  Effect.gen(function* () {
    const oidcToken = yield* Config.Redacted("OPENSHELL_TOKEN")
    return openShellLayer({ gateway: "https://gateway.example.com", oidcToken })
  }),
)
```

The layer registers two tags: **`Sandbox`** for portable code, and
**`OpenShellSandbox`** for the [options below](#request-shape). It connects on
first use, so that's when a wrong address shows up.

## Config

| Field                     | Meaning                                                              |
| ------------------------- | -------------------------------------------------------------------- |
| `gateway`                 | Gateway URL. Required.                                               |
| `caCert`                  | CA certificate (PEM). Defaults to the system's.                      |
| `clientCert`, `clientKey` | Client certificate (PEM), always as a pair.                          |
| `oidcToken`               | A fixed token.                                                       |
| `oidcTokenProvider`       | One that renews, such as the SDK's `clientCredentials(...)`.         |
| `edgeToken`               | Cloudflare Access token.                                             |
| `workspace`               | OpenShell workspace. Defaults to `"default"`.                        |
| `defaultImage`            | Image for requests without one. Defaults to the gateway's.           |
| `readyTimeout`            | How long `create` waits, image pull included. Defaults to 5 minutes. |

`insecureSkipVerify` and `allowInsecureAuth` turn off transport security, for
development only. If you already have an `OpenShellClient`, use
`layerFromClient(client.sandbox)`.

## Request shape

```ts
import { OpenShellSandbox } from "@effect-uai/openshell/OpenShellSandbox"

const openShell = yield * OpenShellSandbox
const sb =
  yield *
  openShell.create({
    image: Image.registry("python:3.12"),
    name: "train-42",
    gpu: true,
    providers: ["my-github"],
    detached: true,
  })
```

| Field       | Meaning                                                                        |
| ----------- | ------------------------------------------------------------------------------ |
| `name`      | Also the sandbox's id. Keep it short: a gateway can limit it to 19 characters. |
| `gpu`       | Request a GPU.                                                                 |
| `providers` | [Credentials](#credentials) to attach.                                         |
| `policy`    | [Your own policy](#set-finer-rules), instead of `network`.                     |
| `detached`  | Keep the sandbox when the scope closes. Get it back with `Sandbox.attach(id)`. |
| `labels`    | For filtering with the `openshell` CLI.                                        |
| `workspace` | Overrides the layer's. The id is then `workspace/name`.                        |

Your image needs a shell and the basic Unix tools. On Docker and Podman
gateways, an image that runs as root is rejected unless your `policy` sets
`process.runAsUser`.

## Network

| You pass                  | The sandbox can reach                          |
| ------------------------- | ---------------------------------------------- |
| nothing                   | what the gateway or the image allows           |
| `Network.blocked`         | nothing                                        |
| `Network.allowHosts(...)` | those hosts, on ports 443 and 80               |
| `Network.allowCidrs(...)` | those address ranges, on ports 443 and 80      |
| `Network.open`            | not available, fails with `SandboxUnsupported` |

- **Pass plain host names**, without `https://` or a port. For other ports, use
  a [policy](#set-finer-rules).
- **`*.example.com`** covers one level of subdomains, and `**.example.com` any
  depth. Neither covers `example.com` itself.
- **For a private network**, name the exact host or use a CIDR. Wildcards only
  reach public addresses, and loopback is always blocked.

On a shared gateway, an administrator's global policy replaces what you pass
here.

### Set finer rules

With `policy` you decide which program may talk to which host, port or HTTP
method. Here only `psql` can reach the database:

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

This is the whole policy, so list every path your programs need. The
[policy reference](https://docs.nvidia.com/openshell/latest/how-it-works/policies/schema)
has every field. `network` and `policy` can't be combined.

`network` comes with OpenShell's default file access: system folders read-only,
the working directory and `/tmp` writable. If your image ships its own policy,
`network` replaces it, so use `policy` there.

## Credentials

Store a credential on the gateway once, then attach it by name. Code in the
sandbox only ever sees a placeholder:

```sh
openshell provider create --name my-github --type github --from-existing
```

```ts
openShell.create({ providers: ["my-github"] })
```

A credential also opens the hosts it's for, on top of your `network`. That's why
it can't be combined with `Network.blocked`. The portable `secrets` field fails
with `SandboxUnsupported`.

## Expose a port

```ts
yield * sb.spawn({ cmd: ["python", "-m", "http.server", "8080", "--bind", "127.0.0.1"] })
const { url } = yield * Sandbox.exposePort(sb, 8080)
```

Your server has to speak HTTP and listen on `127.0.0.1`. Unless the gateway asks
for client certificates, anyone who can reach it can open the URL, so add your
own authentication.

## Good to know

- **No lifetime limit.** `timeout` on `Sandbox.create` fails with
  `SandboxUnsupported`. Close the scope, or wrap your program in
  `Effect.timeout`.
- **After `kill`**, `exit` and `events` fail with `SandboxExecFailed`: OpenShell
  reports no exit code for a killed process.
- **Unread output pauses a process.** Read `events`, or fork
  `Stream.runDrain(process.events)`.
- **stdin** takes up to 4 MiB at once. Write a file for more.
- **Files.** `write` needs an existing parent folder, and `remove` takes a file
  or an empty one.
- **A failed start can leave a sandbox behind** while the gateway is still
  pulling a large image. You'll see a warning in the log; remove it with
  `openshell sandbox delete`.

## Capabilities

| Marker                     | Shipped | Notes                                     |
| -------------------------- | ------- | ----------------------------------------- |
| `SandboxHostnameAllowlist` | ✓       | CIDRs too, on ports 443 and 80.           |
| `SandboxPortExposure`      | ✓       | HTTP only.                                |
| `SandboxSecretInjection`   | no      | Attach [credentials](#credentials).       |
| `SandboxSnapshots`         | no      |                                           |
| `SandboxVolumes`           | no      |                                           |
| `SandboxCustomImage`       | no      | Push to a registry your gateway can pull. |

## See also

- [Sandboxes](/sandboxes/): running commands, files and lifetimes, for every
  provider.

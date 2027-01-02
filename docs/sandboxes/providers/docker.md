---
title: Docker Sandboxes
description: "Run agent code in microVMs on your machine or in Docker Cloud. Same program, different layer."
---

[Docker Sandboxes](https://docs.docker.com/sandboxes/) run on your own machine
through Docker's `sbx` tool, or in Docker Cloud. Develop against your laptop,
then run the same agent in the cloud by swapping the layer.

Good fit for: agents that work on a project folder on your machine, and cloud
sandboxes with preview URLs. Less good fit for: booting any OCI image, or
locking down the network per sandbox.

> **Experimental.** Docker may still change this API. Its SDK,
> `@docker/sandbox-sdk`, doesn't declare a licence yet, so check that before you
> ship.

## Install

```sh
pnpm add @effect-uai/core @effect-uai/docker @docker/sandbox-sdk effect
```

**On your machine** you need `sbx` 0.56 or later, signed in with `sbx login`.
Its API is off by default. Turn it on once; the restart interrupts running
sandboxes:

```sh
sbx settings set platform.allowExperimentalFeatures true
sbx settings set feature.runtime-backend true
sbx daemon restart
```

This also moves sandboxes you start with `sbx` yourself onto Docker's
experimental runtime. If creating a sandbox still fails, follow Docker's
[connection guide](https://docs.docker.com/sandboxes-api/connect/).

**In the cloud** you need a Docker account with Docker Sandboxes and a personal
access token.

## Wire it up

```ts
import { Effect } from "effect"
import * as Sandbox from "@effect-uai/core/Sandbox"
import { local } from "@effect-uai/docker/DockerSandbox"

const program = Effect.gen(function* () {
  const sb = yield* Sandbox.create({})
  const out = yield* sb.exec({ cmd: ["echo", "hello"] })
  yield* Effect.log(out.stdout)
})

await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(local())))
```

For Docker Cloud, provide this layer instead:

```ts
import { Config, Effect, Layer } from "effect"
import { cloud } from "@effect-uai/docker/DockerSandbox"

const provider = Layer.unwrap(
  Effect.gen(function* () {
    const username = yield* Config.String("DOCKER_API_USERNAME")
    const pat = yield* Config.Redacted("DOCKER_API_PAT")
    return cloud({ username, pat })
  }),
)
```

Both register two tags: **`Sandbox`** for portable code, and **`DockerSandbox`**
for everything below.

## Request shape

```ts
import { DockerSandbox } from "@effect-uai/docker/DockerSandbox"

const docker = yield * DockerSandbox
const sb =
  yield *
  docker.create({
    name: "review-agent",
    cpus: 2,
    memory: "4 GiB",
    storageMounts: [{ role: "workspace", hostPath: "/Users/me/project" }],
  })
```

| Field                  | Meaning                                                           |
| ---------------------- | ----------------------------------------------------------------- |
| `kits`                 | What to [boot](#pick-what-to-boot).                               |
| `name`                 | A label. Use `sb.id` for `attach` and `destroy`.                  |
| `cpus`, `memory`       | Size of the sandbox.                                              |
| `env`, `labels`        | Environment variables, and labels for your own bookkeeping.       |
| `storageMounts`        | [Folders of your machine](#share-a-project-folder). Local only.   |
| `credentials`          | [Credentials](#credentials) for your kits.                        |
| `volumes`              | Existing volumes, at paths your kits declare.                     |
| `policyIds`            | [Network policies](#network-access) to attach.                    |
| `timeout`, `onTimeout` | [Deadline](#keep-a-sandbox), and what happens then. Cloud only.   |
| `detached`             | [Keep the sandbox](#keep-a-sandbox) when the scope closes.        |
| `automaticBinding`     | Give the kits your default stored secrets. Off unless you set it. |

## Pick what to boot

Docker boots [kits](https://docs.docker.com/sandboxes/kits/), not images, so
`Image.registry`, `Image.snapshot` and `Image.dockerfile` fail with
`SandboxUnsupported`. Without `kits` you get Docker's default.

```ts
docker.create({
  kits: ["docker.io/acme/node-kit:1", { ref: "docker.io/acme/db-kit:2", args: { version: "17" } }],
})
```

To choose a kit for portable code, set it on the layer:
`local({ defaultKits: ["docker.io/acme/node-kit:1"] })`.

## Share a project folder

Let the agent work on files on your machine:

```ts
docker.create({
  storageMounts: [
    { role: "workspace", hostPath: "/Users/me/project" },
    { role: "attachment", hostPath: "/Users/me/fixtures", readOnly: true },
  ],
})
```

These are your real files: what the sandbox changes or deletes is changed or
deleted for you too. Docker picks where the folder appears inside.

## Keep a sandbox

A sandbox is deleted when its scope closes. Pass `detached: true` to keep it,
then pick it up again by id:

```ts
const { id } = yield * Effect.scoped(docker.create({ detached: true }))

const sb = yield * Sandbox.attach(id) // starts it if it was stopped
yield * Sandbox.destroy(id) // when you're done
```

A cloud sandbox can cost money while it runs. Give it a `timeout` in case your
process dies before it cleans up: `docker.create({ timeout: "30 minutes" })`.
By default the sandbox is deleted at that point; `onTimeout` takes `"stop"` or
`"restart"` instead. Local sandboxes have no timer and reject `timeout`.

## Credentials

Kits declare which services they need a credential for. Supply a stored secret,
or a token that is gone when the sandbox is:

```ts
docker.create({
  kits: ["docker.io/acme/node-kit:1"],
  credentials: [
    { service: "github", secretId: "your-secret-id" },
    { service: "npm", token: npmToken }, // Redacted<string>
  ],
})
```

Docker adds the credential to matching requests outside the sandbox, so the
code inside never sees it. The portable `secrets` field fails with
`SandboxUnsupported`, because Docker takes the hosts from the kit.

## Network access

`Network.blocked` and `Network.allowHosts` fail with `SandboxUnsupported`. Your
account, organization and kits can all open hosts on top of a request, so this
provider can't promise that a sandbox is locked down.

To run untrusted code, set up a restrictive policy in Docker, attach it, and
check what the sandbox can reach:

```ts
docker.create({ policyIds: ["your-policy-id"] })
```

## Expose a port

In the cloud you get a public URL. Anyone who has it may be able to open it:

```ts
yield * sb.spawn({ cmd: ["node", "server.js"] })
const { url } = yield * Sandbox.exposePort(sb, 3000)
```

On your machine the URL isn't public, so it's on the typed tag:

```ts
const { url } = yield * docker.ports.expose(sb, 3000)
```

## Good to know

- **Input.** `exec` and `execStream` close stdin when you pass none. `spawn`
  leaves it open.
- **Output.** `spawn` keeps unread output in memory. Read `events` for a process
  that prints a lot.
- **Files.** `write` needs an existing parent folder, and `remove` takes a file
  or an empty one. Both need a shell and the basic Unix tools in your kit.

## Capabilities

| Marker                     | Local | Cloud | Instead                                   |
| -------------------------- | ----- | ----- | ----------------------------------------- |
| `SandboxPortExposure`      | no    | ✓     | `docker.ports.expose` for local sandboxes |
| `SandboxHostnameAllowlist` | no    | no    | [`policyIds`](#network-access)            |
| `SandboxSecretInjection`   | no    | no    | [`credentials`](#credentials)             |
| `SandboxVolumes`           | no    | no    | Create them with Docker, pass `volumes`   |
| `SandboxSnapshots`         | no    | no    |                                           |
| `SandboxCustomImage`       | no    | no    | Build a kit                               |

## See also

- [Sandboxes](/sandboxes/): running commands, files and lifetimes, for every
  provider.

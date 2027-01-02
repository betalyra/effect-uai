---
title: Docker Sandboxes
description: "MicroVM sandboxes on your machine through the sbx daemon, or in Docker Cloud, with the same code: kits, host folders, volumes, and public preview URLs."
---

[Docker Sandboxes](https://docs.docker.com/sandboxes/) run on your own
machine through the `sbx` daemon, or in Docker Cloud. Pick one with a layer:
the code that uses the sandbox stays the same, so you can develop against your
laptop and run the same agent in the cloud.

> **Experimental.** Docker documents the Sandboxes API as experimental: features
> and behavior may change. This provider is built on `@docker/sandbox-sdk`
> 0.1.2, whose npm package declares no licence. Check that this works for you
> before you ship it.

Good fit for: agents that already live in a Docker setup, sharing a project
folder with a local sandbox, and preview URLs in the cloud. Less good fit for:
booting an arbitrary OCI image, or code that must run with a network
restriction you set per sandbox.

## Install

```sh
pnpm add @effect-uai/core @effect-uai/docker @docker/sandbox-sdk effect
```

Requirements: Node 20 or later. For local sandboxes, the `sbx` CLI 0.56.0 or
later with its daemon running and signed in. For the cloud, a Docker account
with Docker Sandboxes and a personal access token.

The daemon's API is off by default. Turn it on once, then restart the daemon,
which interrupts sandboxes that are running:

```sh
sbx settings set platform.allowExperimentalFeatures true
sbx settings set feature.runtime-backend true
sbx daemon restart
```

Some `sbx` builds also need `sbx settings set feature.public-api true`. Docker's
[connection guide](https://docs.docker.com/sandboxes-api/connect/) has the
current steps.

## Wire it up

On your machine:

```ts
import { Effect } from "effect"
import * as Sandbox from "@effect-uai/core/Sandbox"
import { local } from "@effect-uai/docker/DockerSandbox"

const program = Effect.gen(function* () {
  const sandbox = yield* Sandbox.create({})
  const out = yield* sandbox.exec({ cmd: ["echo", "hello world"] })
  yield* Effect.log(out.stdout)
})

await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(local())))
```

In Docker Cloud, swap the layer:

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

`cloud({ token })` takes an existing bearer token instead. It isn't refreshed,
so prefer the access token for anything long-running.

Both layers register two tags:

- **`Sandbox`**: the generic tag, for code that should work with any provider.
- **`DockerSandbox`**: the typed tag, for kits, sizing, volumes and the rest of
  the [request shape](#request-shape).

## Config

| Field                                            | Layer   | What it does                                               |
| ------------------------------------------------ | ------- | ---------------------------------------------------------- |
| `defaultKits`                                    | both    | Kits for requests that name none                           |
| `client`                                         | both    | The Docker SDK's retry, polling and `fetch` options        |
| `socketPath`, `baseUrl`                          | `local` | Where the daemon listens. Defaults to its standard address |
| `username` and `pat`, or `token`                 | `cloud` | Sign-in, as `Redacted` values                              |
| `apiBaseUrl`, `hubLoginUrl`, `allowInsecureHttp` | `cloud` | Point at another API address, such as a test server        |

## Request shape

```ts
import { DockerSandbox } from "@effect-uai/docker/DockerSandbox"

const docker = yield * DockerSandbox
const sandbox =
  yield *
  docker.create({
    name: "review-agent",
    cpus: 2,
    memory: "4 GiB",
    env: { CI: "true" },
    labels: { team: "platform" },
  })
```

| Field              | What it does                                                               |
| ------------------ | -------------------------------------------------------------------------- |
| `kits`             | What to boot, see [kits](#kits)                                            |
| `name`             | Display name. `attach` and `destroy` take the sandbox's `id`               |
| `cpus`, `memory`   | Size of the sandbox. Memory is rounded up to whole MiB                     |
| `env`, `labels`    | Environment variables, and labels for your own bookkeeping                 |
| `policyIds`        | Network policies to attach, see [network access](#network-access)          |
| `credentials`      | Credentials for your kits, see [credentials](#credentials)                 |
| `automaticBinding` | Use your default stored secrets for the kits. Off unless you set it        |
| `volumes`          | Volumes at paths your kits declare, see [volumes](#volumes)                |
| `storageMounts`    | Folders of your machine, local only, see [host folders](#host-folders)     |
| `timeout`          | Deadline counted from creation, cloud only                                 |
| `onTimeout`        | `"delete"` (the default), `"stop"` or `"restart"` when the deadline passes |
| `detached`         | Keep the sandbox when the scope closes                                     |

### Kits

Docker Sandboxes boot from [kits](https://docs.docker.com/sandboxes/kits/),
not from images. Name them by reference, with arguments where a kit takes them:

```ts
docker.create({
  kits: ["docker.io/acme/node-kit:1", { ref: "docker.io/acme/db-kit:2", args: { version: "17" } }],
})
```

Leave `kits` out and you get Docker's default. To choose a kit for code that
only uses the generic tag, set `defaultKits` on the layer. `Image.registry`,
`Image.snapshot` and `Image.dockerfile` fail with `SandboxUnsupported`.

### Lifetime

A sandbox is deleted when its scope closes. With `detached: true` it stays, and
you pick it up again by id:

```ts
const { id } = yield * Effect.scoped(docker.create({ detached: true }))

const sandbox = yield * Sandbox.attach(id) // starts it if it was stopped
yield * Sandbox.destroy(id) // when you are done
```

Detaching or attaching never deletes a sandbox, and a running cloud sandbox may
be billed. Give cloud sandboxes a `timeout` as a safety net for a process that
dies before its scope closes:

```ts
docker.create({ timeout: "30 minutes" })
```

Local sandboxes have no expiration timer, so `timeout` fails with
`SandboxUnsupported` there.

### Host folders

Share a folder of your machine with a local sandbox:

```ts
docker.create({
  storageMounts: [
    { role: "workspace", hostPath: "/Users/me/project" },
    { role: "attachment", hostPath: "/Users/me/fixtures", readOnly: true },
  ],
})
```

Code in the sandbox changes the real files unless you set `readOnly`. Docker
decides where the folder appears inside the sandbox.

### Volumes

A volume keeps files between sandboxes. Create it with the Docker SDK or CLI,
then mount it at a volume path that one of your kits declares:

```ts
import { VolumeId } from "@effect-uai/core/Sandbox"

docker.create({
  kits: ["docker.io/acme/node-kit:1"],
  volumes: [{ id: VolumeId("your-volume-id"), mountPath: "/var/cache/npm" }],
})
```

If Docker reports that it did not put your volume at that path, `create` fails
and the sandbox is deleted. Read-only mounts aren't available.

### Credentials

A kit declares the services it needs a credential for. You supply it from a
stored secret, or as a token that exists only as long as the sandbox:

```ts
docker.create({
  kits: ["docker.io/acme/node-kit:1"],
  credentials: [
    { service: "github", secretId: "your-secret-id" },
    { service: "npm", token: npmToken }, // Redacted<string>
  ],
})
```

A proxy outside the sandbox adds the credential to matching requests. Your
stored default secrets stay out of the sandbox unless you set
`automaticBinding: true`.

The generic `secrets` field names its own hosts, which Docker leaves to the
kit, so it fails with `SandboxUnsupported`.

### Network access

Your account, your organization and your kits all contribute rules to what a
sandbox may reach. Attach your own policies with `policyIds`:

```ts
docker.create({ policyIds: ["your-policy-id"] })
```

`Network.blocked` and `Network.allowHosts` promise that nothing else is
reachable. This provider can't guarantee that on top of those other rules, so
both fail with `SandboxUnsupported` instead of leaving you with a sandbox that
is more open than you asked for. Without a `network`, or with `Network.open`,
your existing Docker rules apply. To run untrusted code without network access,
set up a restrictive policy in Docker and check it there.

### Expose ports

In the cloud, `exposePort` gives you a public URL:

```ts
yield * sandbox.spawn({ cmd: ["node", "server.js"] })
const { url } = yield * Sandbox.exposePort(sandbox, 3000)
```

Anyone with the URL may be able to reach the service, so treat it as public.

A local sandbox publishes its port on your machine. That isn't a public URL, so
it is available on the typed tag only:

```ts
const { url } = yield * docker.ports.expose(sandbox, 3000)
```

The URL uses `http`. If Docker publishes the port without saying where, you get
`SandboxUnsupported`.

## Commands and files

- A string `cmd` runs through `sh -c`, an array runs directly.
- `exec` and `execStream` close stdin when you pass none, so a command that
  reads its input ends instead of waiting. `spawn` leaves it open.
- `timeout` counts from the start of the process. When it passes, the process
  is killed and you get `SandboxTimeout`.
- `spawn` buffers output until you read `events`, so read it for a process that
  prints a lot.
- `files` needs `sh`, `cat`, `wc`, `mkdir`, `rmdir` and `rm` in the sandbox.
  `files.write` needs an existing parent folder, and `files.remove` removes a
  file or an empty folder.

## Capabilities

| Marker                     | `local` | `cloud` | Notes                                     |
| -------------------------- | :-----: | :-----: | ----------------------------------------- |
| `SandboxPortExposure`      |   no    |    ✓    | Local ports: `DockerSandbox.ports.expose` |
| `SandboxHostnameAllowlist` |   no    |   no    | Attach policies with `policyIds`          |
| `SandboxSecretInjection`   |   no    |   no    | Supply `credentials` to kits              |
| `SandboxVolumes`           |   no    |   no    | Mount existing volumes with `volumes`     |
| `SandboxSnapshots`         |   no    |   no    |                                           |
| `SandboxPauseResume`       |   no    |   no    |                                           |
| `SandboxCustomImage`       |   no    |   no    | Build a kit instead                       |

## Errors

| What happened                                                   | Error                   |
| --------------------------------------------------------------- | ----------------------- |
| A feature that Docker or this deployment doesn't offer          | `SandboxUnsupported`    |
| Sign-in refused, or no permission                               | `SandboxAuthFailed`     |
| Rate limit or account limit                                     | `SandboxQuotaExceeded`  |
| The name is taken                                               | `SandboxAlreadyExists`  |
| An unknown kit, policy, secret or volume in a create request    | `SandboxInvalidRequest` |
| The sandbox id doesn't exist                                    | `SandboxNotFound`       |
| A command ran out of time                                       | `SandboxTimeout`        |
| A command couldn't run, or a file operation failed              | `SandboxExecFailed`     |
| The daemon isn't running, or anything else on create and attach | `SandboxCreateFailed`   |

A command that exits with a nonzero code is a normal `ExecResult`.

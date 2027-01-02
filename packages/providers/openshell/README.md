# @effect-uai/openshell

[NVIDIA OpenShell](https://docs.nvidia.com/openshell/latest/) sandbox provider for
[`@effect-uai/core`](https://github.com/betalyra/effect-uai/tree/main/packages/core).
Runs agent code on your own OpenShell gateway, where every outbound
connection is denied unless a policy allows it.

## Install

```sh
pnpm add @effect-uai/core @effect-uai/openshell @ai-openshell/sdk effect
```

Needs Node.js 20.3 or later and a running OpenShell gateway.

## Use it

```ts
import { Effect, type Redacted } from "effect"
import * as Sandbox from "@effect-uai/core/Sandbox"
import * as Image from "@effect-uai/core/SandboxImage"
import * as Network from "@effect-uai/core/SandboxNetwork"
import { layer as openShellLayer } from "@effect-uai/openshell/OpenShellSandbox"

const program = Effect.gen(function* () {
  const sb = yield* Sandbox.create({
    image: Image.registry("python:3.12"),
    network: Network.allowHosts("api.openai.com"),
  })
  const out = yield* sb.exec({ cmd: ["python", "-c", "print(2 + 2)"] })
  return out.stdout
}).pipe(Effect.scoped)

const run = (oidcToken: Redacted.Redacted<string>) =>
  program.pipe(
    Effect.provide(openShellLayer({ gateway: "https://gateway.example.com", oidcToken })),
  )
```

## See also

- [OpenShell usage page](https://effect-uai.com/sandboxes/providers/openshell/):
  authentication, network policy, credentials, and limits
- [Sandboxes](https://effect-uai.com/sandboxes/)

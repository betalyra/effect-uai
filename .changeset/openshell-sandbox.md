---
"@effect-uai/openshell": minor
---

New package: run agent code in [NVIDIA OpenShell](https://docs.nvidia.com/openshell/latest/) sandboxes, on your own gateway.

```ts
import { layer as openShellLayer } from "@effect-uai/openshell/OpenShellSandbox"

const provider = openShellLayer({
  gateway: "https://gateway.example.com",
  oidcToken,
})

const program = Effect.gen(function* () {
  const sb = yield* Sandbox.create({
    image: Image.registry("python:3.12"),
    network: Network.allowHosts("api.openai.com"),
  })
  return yield* sb.exec({ cmd: ["python", "script.py"] })
})
```

`exec`, `execStream`, `spawn`, `files`, host and CIDR allowlists, and `Sandbox.exposePort` work through the generic `Sandbox` tag. Yield `OpenShellSandbox` for `name`, `workspace`, `labels`, `gpu`, `detached`, gateway-held credentials by name (`providers`), and OpenShell's own per-program `policy`.

---
"@effect-uai/docker": minor
---

New package `@effect-uai/docker`: run sandboxes with Docker Sandboxes, on your machine or in Docker Cloud, by swapping the layer:

```ts
import { cloud, local } from "@effect-uai/docker/DockerSandbox"

program.pipe(Effect.scoped, Effect.provide(local()))
program.pipe(Effect.scoped, Effect.provide(cloud({ username, pat })))
```

The typed `DockerSandbox` tag takes kits, CPU and memory, credentials for your kits, network policy ids, volumes, and folders of your machine. Cloud sandboxes support `Sandbox.exposePort`. Docker documents the Sandboxes API as experimental.

# @effect-uai/docker

Docker Sandboxes provider for [`@effect-uai/core`](https://www.npmjs.com/package/@effect-uai/core).

Implements the `Sandbox` contract on Docker Sandboxes, either through the `sbx`
daemon on your machine or in Docker Cloud. Same code, different layer.

Docker documents the Sandboxes API as experimental, so behavior may change.

## Install

```sh
pnpm add @effect-uai/docker @effect-uai/core @docker/sandbox-sdk effect
```

ESM-only. Requires `effect@>=4.1.0`, `@effect-uai/core` and
`@docker/sandbox-sdk` as peers. The Docker package declares no licence on npm.

## Usage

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

`cloud({ username, pat })` runs the same program in Docker Cloud. Both layers
register the generic `Sandbox` tag and the typed `DockerSandbox` tag, which
adds kits, sizing, credentials, volumes, policies and host folders.

## Docs

<https://effect-uai.com/sandboxes/providers/docker/>

## License

MIT

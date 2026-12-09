# @effect-uai/fal

Fal provider for [`@effect-uai/core`](https://www.npmjs.com/package/@effect-uai/core).

One key reaches the open-weights field and Fal's hosted video models:

- **`@effect-uai/fal/FalImageGenerator`**: the `ImageGenerator` contract
  over Fal's synchronous endpoints: FLUX, Seedream, Qwen Image and more.
- **`@effect-uai/fal/FalVideoGenerator`**: the `VideoGenerator` contract
  over Fal's queue: MiniMax H3, FLUX 3, Seedance, Veo, Kling, LTX and any
  other Fal video endpoint by path.

## Install

```sh
pnpm add @effect-uai/fal @effect-uai/core effect
```

ESM-only. Requires `effect@>=4.1.0` and `@effect-uai/core` as peers.

## Usage

```ts
import { Config, Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { layer as falLayer } from "@effect-uai/fal/FalImageGenerator"

const provider = Layer.unwrap(
  Effect.gen(function* () {
    const apiKey = yield* Config.Redacted("FAL_API_KEY")
    return falLayer({ apiKey })
  }),
)

const layer = Layer.provide(provider, FetchHttpClient.layer)
```

The layer registers both the provider-typed `FalImageGenerator` tag and
the generic `ImageGenerator` tag.

## The model id is an endpoint

On Fal the model selects the URL, and generating and editing are
separate endpoints of the same family:

```ts
generate({ model: "bytedance/seedream/v5/pro/text-to-image", prompt })
edit({ model: "fal-ai/nano-banana-2/edit", prompt, images })
```

Copy the id off the model's page on fal.ai and pass it as `model`. Video
works the same way (`minimax/h3-max/image-to-video`), with
`FalVideoGenerator.layer` registering `FalVideoGenerator` and
`VideoGenerator`.

## Docs

- Images: <https://effect-uai.com/image-generation/providers/fal/>
- Video: <https://effect-uai.com/video-generation/providers/fal/>

## License

MIT

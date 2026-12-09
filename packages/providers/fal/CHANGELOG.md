# @effect-uai/fal

## 0.20.0

### Minor Changes

- fd63ddc: Video generation: a `VideoGenerator` capability with fal and Gemini Omni providers.

  - **`@effect-uai/core/VideoGenerator`**: generation as an explicit background job. The service is four wire calls: `submit` returns a `VideoJobRef` (plain data, persist it and collect from another process), `status` is one poll, `cancel` stops the job, `read` streams a produced video. The loops are opt-in accessors over the tag: `watch` (every polled state), `collect` (poll until settled), `generate` (submit then collect, cancelling the provider's job if interrupted). `toStream` / `toBytes` read a video through the provider that produced it. `VideoJobRef` is also a schema for decoding a persisted ref.
  - **`@effect-uai/core/Video`**: `VideoSource` (`url`, `base64`, `bytes`, and `ref` for a file only its provider can read), `VideoInput` (`FirstFrame`, `LastFrame`, `ReferenceImage`, `ReferenceVideo`), `GeneratedVideo`, `VideoResolution`. `MediaRef` joins `Media`.
  - **`@effect-uai/core/VideoDownload`**: `read(source, { provider, headers? })`, the building block adapters use for public URLs and inline data.
  - **`@effect-uai/core/Job`**: `JobState` is a `Data.TaggedEnum` (constructors and matchers; still a structural union) with an optional `queuePosition` on `Pending`; `watch` streams every polled state; `result` turns a state stream into its outcome; `own(provider)` rejects a foreign ref; `JobRef` and `refSchema<A>()` decode persisted refs.
  - **Breaking, for adapter authors:** `JobState.Failed` carries `{ error }` (the classified `AiError`, typed by a second parameter `E`) instead of `{ reason, raw }`, and `collect` / `run` fail with it as is. `run` now cancels the provider's job on any exit but success, its own timeout included. See the 0.20 migration.
  - **Deep research** (`@effect-uai/google`, `@effect-uai/responses`, `@effect-uai/perplexity`): adapters build the new `Failed` (Google's reads the interaction's `errors` list, where it previously read an `error` field background interactions never set), reject another provider's ref, and map an unreadable submit response to `GenerationFailed` so `Retry` no longer resubmits an accepted job.
  - **`@effect-uai/fal/FalVideoGenerator`**: fal's queue API (MiniMax H3, Seedance, Veo, Kling, LTX and any other fal video endpoint by path). Frame fields, duration and resolution are encoded per endpoint family; anything else goes through `wire`.
  - **`@effect-uai/google/GeminiOmniVideoGenerator`**: Gemini Omni (`gemini-omni-1.2-flash`) over the Interactions API in background mode. Clips are delivered as Files API references by default and read with the API key through `read`; first and last frames map to `image_to_video`, references to `reference_to_video`. A safety block (Google's generation-blocked codes, on the request or in a failed interaction's `errors`) is `ContentFiltered`.

### Patch Changes

- 708fe45: `FalVideoGenerator` encodes Black Forest Labs' FLUX 3 endpoints (`blackforestlabs/flux-3-max/text-to-video`, `.../image-to-video`): first and last frames, whole-second duration (5 to 20), resolution (`720p`, `1080p`, `4k`), aspect ratio and seed. Both FLUX 3 Max ids join `FalVideoModel`.

## 0.19.1

## 0.19.0

## 0.18.0

## 0.17.0

## 0.16.0

## 0.15.0

## 0.14.0

### Minor Changes

- a7e3bc6: New package: `@effect-uai/fal`, an `ImageGenerator` provider for fal.

  One key reaches FLUX, Seedream, Qwen Image and the rest of the open-weights
  field. `layer({ apiKey })` registers the provider-typed `FalImageGenerator` tag
  and the generic `ImageGenerator` tag, so a recipe written against the generic
  one runs here by swapping the Layer.

  - On fal the model id **is** the endpoint, and generating and editing are
    separate endpoints of the same family. Copy the id off the model's page and
    pass it as `model`.
  - `aspectRatio` and `resolution` become the endpoint's own size input, whether
    that is a named preset or exact pixels.
  - Reference images for `edit` are attached under whichever field the chosen
    endpoint reads, so the same `edit` call works across endpoints that disagree
    on the spelling.
  - Per-image and response-level extras (resolved seed, timings, dimensions) are
    on `providerData`; `imageDataOf` and `responseDataOf` decode them.

  Partial-image streaming is not offered, so the package does not register
  `ImageStreaming` and `streamGeneration` against this Layer is a compile-time
  error.

  See [fal](https://effect-uai.betalyra.com/image-generation/providers/fal/).

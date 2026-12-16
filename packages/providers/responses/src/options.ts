import { Schema } from "effect"
import * as ProviderOptions from "@effect-uai/core/ProviderOptions"

/** Per-block options read by the Responses codec, under the `responses` key. */
export const options = ProviderOptions.key(
  "responses",
  Schema.Struct({ promptCacheBreakpoint: Schema.optionalKey(Schema.Boolean) }),
)

/**
 * End the cached prefix after this block. Input blocks only (`input_text`,
 * `input_image`); the cache TTL is set per request.
 */
export const promptCacheBreakpoint = options.make({ promptCacheBreakpoint: true })

import { Schema } from "effect"
import * as ProviderOptions from "@effect-uai/core/ProviderOptions"

/** Per-block options read by the Anthropic codec, under the `anthropic` key. */
export const options = ProviderOptions.key(
  "anthropic",
  Schema.Struct({
    cacheControl: Schema.optionalKey(
      Schema.Struct({ ttl: Schema.optionalKey(Schema.Literals(["5m", "1h"])) }),
    ),
  }),
)

/**
 * End a cached prefix after this block. Longer TTLs must come before shorter
 * ones, and a block TTL must match the layer's `promptCaching` TTL when that
 * is on.
 */
export const cacheControl = (cc: { readonly ttl?: "5m" | "1h" } = {}) =>
  options.make({ cacheControl: cc })

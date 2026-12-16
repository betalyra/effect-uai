---
title: Anthropic
description: The Anthropic Messages API provider - typed options, layer wiring, and supported models.
---

The Anthropic provider wraps `POST /v1/messages` with SSE streaming and
maps Claude's content-block model onto the core `LanguageModelService`
shape. Tool use, extended thinking, and prompt-caching token accounting
are all surfaced via the typed `AnthropicRequestOptions`.

## Install

```sh
pnpm add @effect-uai/core @effect-uai/anthropic effect
```

## Wire it up

```ts
import { Config, Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { Anthropic, layer as anthropicLayer } from "@effect-uai/anthropic"

const provider = Layer.unwrap(
  Effect.gen(function* () {
    const apiKey = yield* Config.Redacted("ANTHROPIC_API_KEY")
    return anthropicLayer({ apiKey, defaultMaxTokens: 1024 })
  }),
)

const mainLayer = provider.pipe(Layer.provide(FetchHttpClient.layer))
```

`anthropicLayer` registers two service tags from one underlying
implementation:

- **`Anthropic`** - the typed tag. Yield this when you want
  Anthropic-specific options (`topK`, `stopSequences`, `thinking`, the
  `metadata.user_id`).
- **`LanguageModel`** - the generic tag. Yield this in
  provider-portable code; only `CommonRequestOptions` is accepted at
  the call site.

## Config

```ts
interface Config {
  readonly apiKey: Redacted.Redacted
  readonly baseUrl?: string // defaults to https://api.anthropic.com
  readonly defaultMaxTokens?: number // falls back to 4096
  readonly promptCaching?: boolean | { readonly ttl?: "5m" | "1h" } // off by default
}
```

The layer carries connection details only. `model` is per call (see
below). `apiKey` is always `Redacted.Redacted` - never raw `string`.
Read it with `Config.Redacted("ANTHROPIC_API_KEY")` or wrap manually
with `Redacted.make`.

`defaultMaxTokens` is needed because Anthropic requires `max_tokens` on
every request; we default to 4096 if neither the layer nor the per-call
`maxOutputTokens` overrides it. Bump it for long-form generations.

`baseUrl` exists for proxies, AWS Bedrock, and Vertex gateways that
speak the Messages protocol. Most apps leave it unset.

## Prompt caching

A long system prompt and a big toolkit get re-sent on every turn. Set
`promptCaching` to pay for them once instead:

```ts
anthropicLayer({ apiKey, promptCaching: true })
anthropicLayer({ apiKey, promptCaching: { ttl: "1h" } }) // default is 5m
```

There is nothing to mark up per message; the cache point follows the
conversation as it grows. It is off by default because it changes how you are billed.

To cache a fixed prefix yourself, such as a long system prompt shared by
calls with different user content, mark the block it ends on:

```ts
import { Anthropic } from "@effect-uai/anthropic"

const history = [
  Items.systemText({
    text: longSharedPrompt,
    providerOptions: Anthropic.cacheControl({ ttl: "1h" }),
  }),
  Items.userText(question),
]
```

`cacheControl()` works on text and image blocks of any role, with or
without `promptCaching`. Anthropic's rules apply: longer TTLs come before
shorter ones, and with `promptCaching` on, a marked block's TTL must match
it. Breaking either comes back as `AiError.InvalidRequest`.

See Anthropic's [prompt caching guide][caching] for pricing, TTLs and
per-model minimums.

[caching]: https://platform.claude.com/docs/en/build-with-claude/prompt-caching

## Request shape

```ts
interface AnthropicRequest extends Omit<CommonRequest, "model"> {
  readonly model: AnthropicModel // narrows CommonRequest.model: string
  readonly topK?: number
  readonly stopSequences?: ReadonlyArray<string>
  readonly thinking?: { readonly type: "enabled"; readonly budget_tokens: number }
  readonly user?: string // becomes metadata.user_id on the wire
}
```

On top of the core `CommonRequest` (`history`, `model`, `tools`,
`toolChoice`, `temperature`, `topP`, `maxOutputTokens`):

- **`model`** - typed against `AnthropicModel` for autocomplete at the
  call site.
- **`topK`** - top-K sampling. Anthropic-specific; not on the common
  surface.
- **`stopSequences`** - early-termination strings. The model stops as
  soon as one matches.
- **`thinking`** - extended thinking configuration. Set
  `{ type: "enabled", budget_tokens: N }` to let the model reason for
  up to `N` tokens before answering. **Note:** Claude Opus 4.7 does
  _not_ support extended thinking (it uses adaptive thinking
  automatically); the option works on Sonnet 4.6 and Haiku 4.5.
- **`user`** - end-user identifier, sent as `metadata.user_id`. Useful
  for abuse routing and per-user telemetry.

## Calling it

```ts
import { Effect, Stream } from "effect"
import { Anthropic } from "@effect-uai/anthropic"

const turn = Effect.gen(function* () {
  const claude = yield* Anthropic
  return claude.streamTurn({
    history,
    model: "claude-sonnet-4-6",
    tools,
    thinking: { type: "enabled", budget_tokens: 4096 },
  })
})
```

`streamTurn` returns `Stream<TurnDelta, AiError>`. Pipe it through
`Loop.onTurnComplete` inside a `loop` body, or consume the deltas
directly for one-shot calls.

## How history maps onto Anthropic's wire shape

Anthropic's Messages API expects strictly alternating `user` /
`assistant` turns, with content blocks (`text`, `tool_use`,
`tool_result`, `thinking`, `redacted_thinking`) inside each turn. The
codec handles the translation:

- `Items.userText(...)` and any `function_call_output` → user message
  with `text` and `tool_result` content blocks.
- Assistant `message`s, `function_call` items, and `reasoning` items
  → assistant message with `text`, `tool_use`, and `thinking` content
  blocks (in original order).
- `Items.systemText(...)` messages → request-level `system` field, not
  inserted into `messages`. It is one string unless a system block carries
  `cacheControl`, then one text block per system block.
- Each assistant `output_text` block is its own `text` block.
- Consecutive same-role items are folded into one message's content,
  matching Anthropic's alternation requirement.
- `function_call.arguments` is contractually a JSON string; the codec
  parses it into the `tool_use.input` object. Malformed JSON propagates
  as `AiError.InvalidRequest`.

## Models

`AnthropicModel` is a literal union with a `(string & {})` tail - you
get autocomplete on known IDs but can pass any string for models the
SDK hasn't been updated for yet.

**Latest tier (December 2026):**

- `claude-fable-5-2`: most capable; long-horizon reasoning and agentic
  work.
- `claude-opus-5-5`: the current Opus; most work at a lower price.
- `claude-sonnet-5-5`: speed and capability for everyday work.
- `claude-haiku-5-5`: fastest and cheapest.

**Earlier, still available:** `claude-fable-5-1`, `claude-fable-5`,
`claude-opus-5`, `claude-opus-4-8`, `claude-opus-4-7`, `claude-opus-4-6`,
`claude-sonnet-5`, `claude-sonnet-4-6`, `claude-haiku-4-5`.

**Deprecated, retiring 2027-01-22:** `claude-opus-4-5`.

The 5.x and Fable models think adaptively by default and reject a
`thinking` budget: leave `thinking` unset for them. The budget form above
is for `claude-sonnet-4-6`, `claude-opus-4-6` and `claude-haiku-4-5`.

Reference: [Anthropic models](https://platform.claude.com/docs/en/docs/about-claude/models).

## Errors

HTTP failures map to typed `AiError` variants:

| Status      | Error                                      |
| ----------- | ------------------------------------------ |
| `429`       | `AiError.RateLimited`                      |
| `408`/`504` | `AiError.Timeout`                          |
| `401`       | `AiError.AuthFailed` (`auth`)              |
| `403`       | `AiError.AuthFailed` (`permission`)        |
| `402`       | `AiError.AuthFailed` (`billing`)           |
| `413`       | `AiError.ContextLengthExceeded`            |
| `529`       | `AiError.Unavailable` (`overloaded_error`) |
| `>= 500`    | `AiError.Unavailable`                      |
| other 4xx   | `AiError.InvalidRequest`                   |

Recover per-tag with `Stream.catchTag("RateLimited", handler)`. See
[multi-model fallback](/recipes/multi-model-fallback/) for cross-provider
recovery and [multi-model compare](/recipes/multi-model-compare/) for
fan-out across all three providers.

## Token accounting

Anthropic exposes prompt-cache reads via
`usage.cache_read_input_tokens`. The codec maps this onto the common
`Usage.input_tokens_details.cached_tokens`, so cached-token visibility
works the same way it does for OpenAI Responses and Gemini.

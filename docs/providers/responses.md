---
title: Responses
description: The Responses API provider - typed options, layer wiring, and supported models.
---

Responses is OpenAI's modern API and an
[open standard](https://www.openresponses.org/) backed by more than just
OpenAI. The provider wraps the `/v1/responses` SSE endpoint onto the core
`LanguageModelService` shape; reasoning models, tool calls, and response
storage are all first-class via the typed `ResponsesRequestOptions`. Point
`baseUrl` at any conforming endpoint, including [gateways](/providers/gateways/).

## Install

```sh
pnpm add @effect-uai/core @effect-uai/responses effect
```

`@effect-uai/openai` re-exports this provider if you want the whole OpenAI stack
(language, embeddings, speech) under one install.

## Wire it up

```ts
import { Config, Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { Responses, layer as responsesLayer } from "@effect-uai/responses"

const provider = Layer.unwrap(
  Effect.gen(function* () {
    const apiKey = yield* Config.Redacted("OPENAI_API_KEY")
    return responsesLayer({ apiKey })
  }),
)

const mainLayer = provider.pipe(Layer.provide(FetchHttpClient.layer))
```

`responsesLayer` registers two service tags from one underlying
implementation:

- **`Responses`** - the typed tag. Yield this when you want
  Responses-specific options (`reasoning.effort`, `store`,
  `previousResponseId`).
- **`LanguageModel`** - the generic tag. Yield this in
  provider-portable code; only `CommonRequestOptions` is accepted at
  the call site.

## Config

```ts
interface Config {
  readonly apiKey: Redacted.Redacted
  readonly baseUrl?: string // defaults to https://api.openai.com/v1
}
```

The layer carries connection details only. `model` is per call (see
below). `apiKey` is always `Redacted.Redacted` - never raw `string`.
Read it with `Config.Redacted("OPENAI_API_KEY")` or wrap manually with
`Redacted.make`.

`baseUrl` exists for proxies / Azure / local LLM gateways that speak
the Responses protocol. Most apps leave it unset.

## Request shape

```ts
interface ResponsesRequest extends Omit<CommonRequest, "model"> {
  readonly model: OpenAIModel // narrows CommonRequest.model: string
  readonly reasoning?: { readonly effort: ReasoningEffort }
  readonly store?: boolean
  readonly previousResponseId?: string
}

type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh"
```

On top of the core `CommonRequest` (`history`, `model`, `tools`,
`toolChoice`, `temperature`, `maxOutputTokens`):

- **`model`** - typed against `OpenAIModel` for autocomplete at the
  call site.
- **`reasoning.effort`** - reasoning depth for `gpt-5.x` models. With
  `effort` set, the model produces reasoning tokens before any output
  tokens, so streaming text deltas don't start immediately. Drop it for
  latency-sensitive flows. Which values a model accepts varies: `low` /
  `medium` / `high` everywhere, `none` / `minimal` / `xhigh` on newer models.
  With `store: false`, ask for the encrypted reasoning so the next turn can
  send it back: `extraBody: { include: ["reasoning.encrypted_content"] }`.
  It isn't added for you, because models without reasoning reject it.
- **`store`** - persist the response on OpenAI's side so it can be
  referenced via `previousResponseId` on a later turn.
- **`previousResponseId`** - resume from a stored response without
  re-sending the full history. See the
  [pause and resume recipe](/recipes/pause-resume/).

## Calling it

```ts
import { Effect, Stream } from "effect"
import { Responses } from "@effect-uai/responses"

const turn = Effect.gen(function* () {
  const oai = yield* Responses
  return oai.streamTurn({
    history,
    model: "gpt-5.4-mini",
    tools,
    reasoning: { effort: "low" },
  })
})
```

`streamTurn` returns `Stream<TurnDelta, AiError>`. Pipe it through
`Loop.onTurnComplete` inside a `loop` body, or consume the deltas
directly for one-shot calls.

## Prompt cache breakpoints

To cache a long shared prefix, such as a system prompt reused across calls
with different user content, mark the block the cached prefix ends on:

```ts
import { Responses } from "@effect-uai/responses"

const history = [
  Items.systemText({ text: longSharedPrompt, providerOptions: Responses.promptCacheBreakpoint }),
  Items.userText(question),
]
```

It applies to input blocks (`input_text`, `input_image`). On an assistant
`output_text` block it fails with `AiError.InvalidRequest`.

## Models

`OpenAIModel` is a literal union with a `(string & {})` tail - you get
autocomplete on known IDs but can pass any string for models the SDK
hasn't been updated for yet.

Known IDs (as of April 2026): `gpt-5.5`, `gpt-5.5-pro`, `gpt-5.4`,
`gpt-5.4-pro`, `gpt-5.4-mini`, `gpt-5.4-nano`, `gpt-5`, `gpt-5-mini`,
`gpt-5-nano`, `gpt-5.3-codex`, `gpt-4.1`, `gpt-4.1-mini`,
`gpt-4o-mini`. Reference: [OpenAI models](https://developers.openai.com/api/docs/models/all).

## Errors

HTTP failures map to typed `AiError` variants:

| Status      | Error                               |
| ----------- | ----------------------------------- |
| `429`       | `AiError.RateLimited`               |
| `408`/`504` | `AiError.Timeout`                   |
| `401`       | `AiError.AuthFailed` (`auth`)       |
| `403`       | `AiError.AuthFailed` (`permission`) |
| `402`       | `AiError.AuthFailed` (`billing`)    |
| `413`       | `AiError.ContextLengthExceeded`     |
| `>= 500`    | `AiError.Unavailable`               |
| other 4xx   | `AiError.InvalidRequest`            |

Recover per-tag with `Stream.catchTag("RateLimited", handler)`. See
[multi-model fallback](/recipes/multi-model-fallback/) for cross-provider
recovery.

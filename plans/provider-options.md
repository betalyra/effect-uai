# Provider options on content blocks

Status: proposed (2026-12-16). Nothing implemented yet. Addresses issue #217
and replaces the common `Message.cacheBreakpoint` field from #218 and the
`providerState` rename plan from #219.

## Problem

Callers need to mark a prompt cache breakpoint on an individual input block
(a long shared system prompt, cached across calls with different user
content). Only Anthropic and OpenAI Responses support this, and they differ:

- **Anthropic**: `cache_control` on any block. TTL per breakpoint (5m or 1h);
  longer TTLs must come first, and a block TTL must match the layer-level
  `promptCaching` TTL.
- **OpenAI Responses**: `prompt_cache_breakpoint` on input blocks only. TTL is
  set once per request.

Gemini, DeepSeek, xAI and Mistral have no equivalent. A common field would
promise behavior most providers silently ignore.

## Principles

| Principle                      | Consequence                                                                                                           |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| Don't unify what isn't unified | Breakpoints differ in placement and TTL, so no common field                                                           |
| One field per direction        | `providerData` stays codec-written; new `providerOptions` is caller-written. No rename, no break                      |
| Encode where the wire encodes  | Both APIs put breakpoints on content blocks, so options live on blocks, not on `Message`                              |
| One schema per provider        | The same Schema types the builder and decodes in the codec. No module augmentation, no generics                       |
| No silent drops                | A bad value under a provider's own key, or an option on a block that provider can't take, fails with `InvalidRequest` |

## Usage

```ts
import { Items } from "@effect-uai/core"
import { Anthropic } from "@effect-uai/anthropic"
import { Responses } from "@effect-uai/responses"

const history = [
  Items.systemText({
    text: longSharedPrompt,
    providerOptions: {
      ...Anthropic.cacheControl({ ttl: "1h" }),
      ...Responses.promptCacheBreakpoint,
    },
  }),
  Items.userText(question),
]
```

Each codec reads only its own key, so the same history works on either
provider and across a fallback between them. On the wire:

```jsonc
// Responses
{ "role": "system", "content": [
  { "type": "input_text", "text": "...", "prompt_cache_breakpoint": { "mode": "explicit" } } ] }

// Anthropic
{ "system": [
  { "type": "text", "text": "...", "cache_control": { "type": "ephemeral", "ttl": "1h" } } ] }
```

## Core

### The field ([Items.ts](../packages/core/src/domain/Items.ts))

```ts
/**
 * Caller-written request hints, keyed by provider name. A codec reads only its
 * own key and never writes this field (codec output goes in `providerData`).
 */
export const ProviderOptions = Schema.Record(Schema.String, Schema.Json)
export type ProviderOptions = typeof ProviderOptions.Type

export const InputText = Schema.Struct({
  type: Schema.Literal("input_text"),
  text: Schema.String,
  providerOptions: Schema.optionalKey(ProviderOptions),
})
// Same field on InputImage and OutputText. Not on OutputImage / Refusal until needed.
```

`Schema.Json`, not `Unknown`, so options survive persisting and reloading
history.

### The typed key (`domain/ProviderOptions.ts`)

The one generic piece. A provider declares its Schema once and gets a builder
and a reader from the same source.

```ts
export interface Key<A> {
  readonly provider: string
  /** `{ [provider]: encoded }`, ready to attach to a block. */
  readonly make: (value: A) => ProviderOptions
  /** Codec side. None when the block has no entry under this provider's key. */
  readonly read: (block: {
    readonly providerOptions?: ProviderOptions
  }) => Result.Result<Option.Option<A>, InvalidRequest>
}

export const key = <A>(provider: string, schema: Schema.Codec<A, Schema.Json>): Key<A> => {
  const encode = Schema.encodeSync(schema)
  const decode = Schema.decodeUnknownResult(schema)
  return {
    provider,
    make: (value) => ({ [provider]: encode(value) }),
    read: (block) =>
      Option.match(Option.fromUndefinedOr(block.providerOptions?.[provider]), {
        onNone: () => Result.succeed(Option.none()),
        onSome: (raw) =>
          pipe(
            decode(raw),
            Result.map(Option.some),
            Result.mapError(
              (issue) => new InvalidRequest({ provider, param: "providerOptions", raw: issue }),
            ),
          ),
      }),
  }
}
```

### Helpers

Constructors take a plain value or a record carrying options (effect
`Prompt` style). One parameter, so point-free `.map(Items.userText)` still
works. `withOptions` is dual and merges shallowly by provider key.

```ts
export type TextInput =
  string | { readonly text: string; readonly providerOptions?: ProviderOptions }

export type ImageInput =
  | ImageSource // tagged, so told apart from the record by `_tag`
  | { readonly source: ImageSource; readonly providerOptions?: ProviderOptions }

const textFields = (input: TextInput) =>
  Match.value(input).pipe(
    Match.when(Predicate.isString, (text) => ({ text })),
    Match.orElse((fields) => fields),
  )

export const text = (input: TextInput): InputText => ({ type: "input_text", ...textFields(input) })
export const systemText = (input: TextInput): Message => ({
  type: "message",
  role: "system",
  content: [text(input)],
})
// Same for userText; assistantText builds an output_text block; image takes ImageInput.

export const withOptions: {
  (options: ProviderOptions): <B extends OptionsBlock>(block: B) => B
  <B extends OptionsBlock>(block: B, options: ProviderOptions): B
} = Function.dual(2, (block, options) => ({
  ...block,
  providerOptions: { ...block.providerOptions, ...options },
}))
```

## Responses

```ts
// Responses.ts (public)
export const options = ProviderOptions.key(
  "responses",
  Schema.Struct({ promptCacheBreakpoint: Schema.optionalKey(Schema.Boolean) }),
)
export const promptCacheBreakpoint = options.make({ promptCacheBreakpoint: true })
```

```ts
// codec.ts
const breakpoint = (b: InputText | InputImage) =>
  Result.map(options.read(b), (o) =>
    Option.exists(o, (v) => v.promptCacheBreakpoint === true)
      ? { prompt_cache_breakpoint: { mode: "explicit" } }
      : {},
  )

const contentBlockToInput = Match.type<ContentBlock>().pipe(
  Match.discriminatorsExhaustive("type")({
    input_text: (b) =>
      Result.map(breakpoint(b), (bp) => ({ type: "input_text", text: b.text, ...bp })),
    input_image: (b) =>
      Result.map(breakpoint(b), (bp) => ({
        type: "input_image",
        image_url: imageSourceToUrl(b.source),
        ...bp,
      })),
    // Breakpoints are input-only on this API. Fail rather than drop.
    output_text: (b) =>
      Option.isSome(Option.fromUndefinedOr(b.providerOptions?.responses))
        ? Result.fail(
            new InvalidRequest({ provider: "responses", param: "providerOptions", raw: b }),
          )
        : Result.succeed({ type: "output_text", text: b.text }),
    // ...
  }),
)
```

- `itemToInput` returns a `Result`.
- The verbatim `passthrough` only applies to items this codec decoded, which
  carry output blocks only. Run the output-block check before passthrough so
  caller options on a decoded item can't vanish.
- Request-level TTL (`prompt_cache_options`) is a separate change, as typed
  Responses request config, since the TTL is per request on this API.

## Anthropic

```ts
// Anthropic.ts (public)
export const options = ProviderOptions.key(
  "anthropic",
  Schema.Struct({
    cacheControl: Schema.optionalKey(
      Schema.Struct({ ttl: Schema.optionalKey(Schema.Literals(["5m", "1h"])) }),
    ),
  }),
)
export const cacheControl = (cc: { readonly ttl?: CacheTtl } = {}) =>
  options.make({ cacheControl: cc })
```

```ts
// codec.ts
const cacheControlOf = (b: Items.InputText | Items.InputImage | Items.OutputText) =>
  Result.map(options.read(b), (o) =>
    pipe(
      o,
      Option.flatMap((v) => Option.fromUndefinedOr(v.cacheControl)),
      Option.match({
        onNone: () => ({}),
        onSome: (cc) => ({ cache_control: { type: "ephemeral" as const, ...cc } }),
      }),
    ),
  )
```

- **User blocks**: `userContentBlock` spreads `cacheControlOf(b)`.
- **System**: sent as text blocks only when some system block carries an
  option. Otherwise it stays the joined string, so the request is unchanged.
- **Assistant**: one wire block per `output_text` instead of joining with
  `messageText`, so a marker lands where it was placed. This changes the
  cached prefix of existing histories once; call it out in the changeset.
- **TTL rules**: the codec doesn't reorder or guess. Ordering, and matching the
  layer-level `promptCaching` TTL, are documented in `anthropic.md`; violations
  surface as the API's 400 mapped to `InvalidRequest`.
- `buildRequestBody`'s error type widens to `JsonParseError | InvalidRequest`.

## Steps

1. **Core**: `ProviderOptions` schema and field on `InputText`, `InputImage`,
   `OutputText`; `domain/ProviderOptions.ts` with `key`; dual `withOptions`; string-or-record
   input on `systemText`, `userText`, `assistantText`, `text`, `image`.
   Export the new module from the package root and as a subpath.
2. **Responses**: `options`, `promptCacheBreakpoint`, codec encoding and the
   output-block check.
3. **Anthropic**: `options`, `cacheControl`, codec encoding for user, system
   and assistant blocks.
4. **Docs**: `items-and-turns.md` (who writes `providerData` vs
   `providerOptions`), caching sections in `providers/anthropic.md` and
   `providers/responses.md`. Recommend the builders over hand-written literals.
5. **Changeset**: minor for core, responses, anthropic. Not breaking.

## Tests

Only our own wire logic:

- **Responses**: an option on `input_text` / `input_image` emits
  `prompt_cache_breakpoint` on that block; a Responses option on
  `output_text` fails with `InvalidRequest`; an Anthropic-only option leaves
  the Responses wire unchanged.
- **Anthropic**: a tagged system block switches `system` to array form with
  `cache_control` on that block only; a tagged user block keeps its tag after
  merging with the next user message; a malformed value (`ttl: "2h"`) fails
  with `InvalidRequest`.

## Typing alternatives considered

| Option                                                    | Why not                                                                                                                                                                                                                                    |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Common `Message.cacheBreakpoint` (#218)                   | Promises behavior most providers ignore; hides per-block placement and per-provider TTL semantics                                                                                                                                          |
| Module augmentation of per-block option interfaces (#219) | `dist/domain/Items.d.mts` re-exports from a hashed tsdown chunk, and augmentations don't merge through re-exports. Item types are derived from Schemas (`typeof X.Type`), so an augmented interface never reaches them anyway. Also global |
| Generic items (`Message<O>`)                              | `O` spreads through Items, Turn, Loop, toolkits and every history helper; fallbacks need intersections                                                                                                                                     |
| Options under `providerData`                              | Mixes caller input with codec round-trip state in one slot; a helper could overwrite stored wire items                                                                                                                                     |

Remaining hole with the chosen design: a misspelled provider key in a
hand-written literal (`anthropc`) is read by no codec. The builders avoid it.

## Open questions

- `InputText` is also part of `ToolOutputContent`, so tool outputs get the
  field for free. Anthropic accepts `cache_control` on `tool_result`; Responses
  reportedly ignores breakpoints there. Proposal: Anthropic encodes it,
  Responses fails when set, consistent with "no silent drops".
- Chat Completions (`prompt_cache_breakpoint`) and OpenRouter (`cache_control`)
  follow the same pattern later: one `key` plus a few codec lines each, no
  core change.

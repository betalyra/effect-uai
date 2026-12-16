---
title: Items and turns
description: The flat conversation history, the assembled turn, and the event stream that ties them together.
---

One turn is a stream, but a conversation still needs durable data.

Three primitives carry that data: **`HistoryItem`** (one entry in history),
**`Turn`** (the assembled result of one model call), and **`TurnEvent`**
(the typed stream you consume while the turn is in flight). The same shapes
are used for every provider. Anything provider-specific lives in that
provider's wire layer, not in your agent harness.

## `HistoryItem` - the conversation as a flat list

History is a `ReadonlyArray<HistoryItem>`. There is no nested message tree, no
implicit "current turn", no provider-specific role enum. A `HistoryItem` is
one of:

```ts
type HistoryItem = Message | ToolCall | ToolCallOutput | Reasoning
```

- **`Message`** - a `role` (`user` / `assistant` / `system`) plus
  `content: ContentBlock[]`. Content blocks are `input_text`,
  `input_image`, `output_text`, `output_image`, or `refusal`.
- **`ToolCall`** - the assistant asking for a tool, with `call_id`,
  `name`, and a JSON `arguments` string.
- **`ToolCallOutput`** - the result you feed back, keyed by
  `call_id`: an `output` array of parts (`input_text`, `input_json`,
  `input_image`, `input_file`) plus `isError` for a failed call.
- **`Reasoning`** - extended-thinking blocks (Anthropic, OpenAI o-series).
  Surfaced by providers that emit them; a no-op for those that don't.

Build them with the constructors in [`Items`](https://github.com/betalyra/effect-uai/blob/main/packages/core/src/domain/Items.ts):

```ts
import * as Items from "@effect-uai/core/Items"

const history = [
  Items.systemText("You are a helpful assistant."),
  Items.userText("What time is it in Lisbon?"),
]
```

System messages live in the same flat array as user and assistant
turns. Providers split them out at the wire layer (Anthropic's
top-level `system` parameter, Gemini's `systemInstruction`) so you
don't have to. Pass them in the order you want the model to see them.

### Provider options on a block

Some hints only make sense to one provider, like where a prompt cache
breakpoint goes. Pass the constructor a record instead of a plain string
and spread the providers' builders into `providerOptions`:

```ts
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

`Items.text` and `Items.image` take the same form (`{ source, providerOptions }`
for images), and `Items.withOptions(block, options)` adds options to any
input or output block.

The options are keyed by provider. Each
provider reads only its own key, so the same history works on either one
and across a fallback. A value a provider can't use fails the request with
`AiError.InvalidRequest` instead of being dropped. Prefer the builders to
hand-written objects: a misspelled provider key is read by nobody.

`providerOptions` is yours to write. `providerData` on items is the
provider's own round-trip state; leave it alone.

Discriminated unions get type guards: `Items.isMessage`,
`Items.isToolCall`, `Items.isToolCallOutput`, `Items.isReasoning`.
Use them with `array.filter` for narrowed slices.

## `Turn` - what one model call returns

A `Turn` is the assembled result of one round-trip:

```ts
type Turn = {
  readonly items: ReadonlyArray<HistoryItem> // assistant's outputs (Messages, ToolCalls, Reasoning)
  readonly usage: Usage // token counts, cache stats
  readonly stop_reason: StopReason // "stop" | "tool_calls" | "max_tokens" | "refusal" | "content_filter" | "max_tool_calls"
  readonly providerData?: unknown // response-level extras, keyed by provider
}
```

`providerData` on a turn is output only: it describes this response and is
never sent back with the history. Each provider reads its own key with a
typed helper (Gemini's `continuationOf`, for example).

Helpers project specific item kinds:

```ts
Turn.getToolCalls(turn) // ToolCall[] - the tool requests
Turn.assistantMessages(turn) // Message[] with role: "assistant"
Turn.assistantTexts(turn) // string[] - one per assistant output_text block
Turn.assistantText(turn) // string - joined assistant text, for logging / display
Turn.assistantImages(turn) // ImageSource[] - pictures the model drew
Turn.reasonings(turn) // Reasoning[]
```

`assistantText` covers the common case ("just give me what the model
said as a string"); reach for `assistantTexts` only when you need to
keep block boundaries. `assistantImages` is the same idea for models
that draw: see [images in a turn](/language-models/images-in-turns/).

`Turn.decodeStructured(turn, format)` decodes the assembled assistant text
against an Effect Schema and surfaces `RefusalRejected`,
`JsonParseError`, or `StructuredDecodeError` in the failure channel.

## `Turn.appendToHistory` - append a completed turn

After a turn, you need the new `history` for the next iteration.
`Turn.appendToHistory` appends the model's turn items plus any follow-up items:

```ts
const next = Turn.appendToHistory(state, turn, toolOutputs)
// { ...state, history: [...state.history, ...turn.items, ...toolOutputs] }
```

The third argument is usually the tool outputs. `Toolkit.next` collects the
outcomes of `Toolkit.run`, encodes each with the tool's schemas, and calls
`appendToHistory` for you:

```ts
return Toolkit.run(toolkit, calls).pipe(Toolkit.next(toolkit, state, turn))
```

To build outputs yourself, `Items.toolCallOutput(call_id, text)` makes a
one-text-part output, and `Items.text`, `Items.json`, `Items.image`,
`Items.file` make single parts.

## `TurnEvent` - the stream

A turn-in-flight is a `Stream.Stream<TurnEvent, AiError, R>`:

```ts
type TurnEvent = Data.TaggedEnum<{
  TextDelta: { text: string }
  ReasoningDelta: { text: string; kind: "trace" | "summary" }
  RefusalDelta: { text: string }
  ToolCallStart: { call_id: string; name: string }
  ToolCallArgsDelta: { call_id: string; delta: string }
  UsageUpdate: { usage: Usage }
  ImageOutput: { image: ImageSource; partialIndex?: number }
  TurnComplete: { turn: Turn }
}>
```

Constructors and matchers ship as `TurnEvent.TextDelta({...})`,
`TurnEvent.$is("TurnComplete")`, `TurnEvent.$match({...})` etc.

The terminal event is always `TurnComplete`, carrying the assembled
`Turn`. Providers normalize their wire formats onto this union, so a
`TextDelta` from OpenAI Responses, Anthropic, and Gemini all has the
same shape.

Two operators turn a `TurnEvent` stream into something more useful:

```ts
Turn.textDeltas(stream) // Stream<string> - just the text fragments
Lines.lines(stream) // accumulate into newline-delimited lines
```

`textDeltas → lines → decodeJsonLines` is the prompted-JSONL streaming
pattern; see the [streaming structured output recipe](/recipes/streaming-structured-output/).

## What a loop body emits

A loop body's outer stream emits a union of `TurnEvent` (provider
deltas) and `ToolEvent` (executor signals). The `ToolEvent` variants:

```ts
type ToolEvent =
  | { _tag: "Partial"; call_id; tool; value } // a Stream tool's intermediate value
  | { _tag: "Output"; call_id; tool; result } // terminal per-call Result (Success | Failure)
```

A consumer pattern-matches on `_tag` to drive UI / persistence /
observability. See [Tools and toolkits](/language-models/tools/#outcomes)
for `ToolEvent` and outcome details.

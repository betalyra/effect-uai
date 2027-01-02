import { Array as Arr, Match, Option, Result, Schema, pipe } from "effect"
import { Base64 } from "effect/encoding"
import { InvalidRequest } from "@effect-uai/core/AiError"
import type {
  ContentBlock,
  HistoryItem,
  InputFile,
  InputImage,
  InputText,
  OutputText,
  ToolOutputContent,
} from "@effect-uai/core/Items"
import * as ToolOutput from "@effect-uai/core/ToolOutput"
import type { Turn } from "@effect-uai/core/Turn"
import { options } from "./options.js"

// ---------------------------------------------------------------------------
// Wire schemas - minimal subset of the Responses API output we consume.
// Reference: https://www.openresponses.org/specification
// ---------------------------------------------------------------------------

const WireUrlCitation = Schema.Struct({
  type: Schema.Literal("url_citation"),
  url: Schema.String,
  start_index: Schema.Number,
  end_index: Schema.Number,
  title: Schema.String,
})

const WireFileCitation = Schema.Struct({
  type: Schema.Literal("file_citation"),
  file_id: Schema.String,
  index: Schema.Number,
})

const WireContainerFileCitation = Schema.Struct({
  type: Schema.Literal("container_file_citation"),
  container_id: Schema.String,
  file_id: Schema.String,
  start_index: Schema.Number,
  end_index: Schema.Number,
})

const WireFilePath = Schema.Struct({
  type: Schema.Literal("file_path"),
  file_id: Schema.String,
  index: Schema.Number,
})

export const WireAnnotation = Schema.Union([
  WireUrlCitation,
  WireFileCitation,
  WireContainerFileCitation,
  WireFilePath,
])

const WireOutputTextContent = Schema.Struct({
  type: Schema.Literal("output_text"),
  text: Schema.String,
  annotations: Schema.optional(Schema.NullOr(Schema.Array(WireAnnotation))),
})

const WireRefusalContent = Schema.Struct({
  type: Schema.Literal("refusal"),
  refusal: Schema.String,
})

const WireMessageContent = Schema.Union([WireOutputTextContent, WireRefusalContent])

const WireSummaryText = Schema.Struct({
  type: Schema.Literal("summary_text"),
  text: Schema.String,
})

const WireMessage = Schema.Struct({
  type: Schema.Literal("message"),
  id: Schema.optional(Schema.String),
  role: Schema.Literal("assistant"),
  content: Schema.Array(WireMessageContent),
})

const WireFunctionCall = Schema.Struct({
  type: Schema.Literal("function_call"),
  id: Schema.optional(Schema.String),
  call_id: Schema.String,
  name: Schema.String,
  arguments: Schema.String,
})

const WireReasoning = Schema.Struct({
  type: Schema.Literal("reasoning"),
  id: Schema.optional(Schema.String),
  summary: Schema.optional(Schema.Array(WireSummaryText)),
  encrypted_content: Schema.optional(Schema.String),
})

// Provider-hosted tool call items (web search, code interpreter, file search).
// The provider executes them, not us — we model them only so a grounded
// `response.completed` still decodes and assembles a Turn; they are dropped
// from the turn's items in Phase 1. Surfacing them is a follow-up.
const WireWebSearchCall = Schema.Struct({
  type: Schema.Literal("web_search_call"),
  id: Schema.optional(Schema.String),
})

const WireCodeInterpreterCall = Schema.Struct({
  type: Schema.Literal("code_interpreter_call"),
  id: Schema.optional(Schema.String),
})

const WireFileSearchCall = Schema.Struct({
  type: Schema.Literal("file_search_call"),
  id: Schema.optional(Schema.String),
})

export const WireOutputItem = Schema.Union([
  WireMessage,
  WireFunctionCall,
  WireReasoning,
  WireWebSearchCall,
  WireCodeInterpreterCall,
  WireFileSearchCall,
])
export type WireOutputItem = typeof WireOutputItem.Type

const WireInputTokensDetails = Schema.Struct({
  cached_tokens: Schema.optional(Schema.NullOr(Schema.Number)),
  cache_write_tokens: Schema.optional(Schema.NullOr(Schema.Number)),
})

const WireOutputTokensDetails = Schema.Struct({
  reasoning_tokens: Schema.optional(Schema.NullOr(Schema.Number)),
})

const WireUsage = Schema.Struct({
  input_tokens: Schema.optional(Schema.Number),
  output_tokens: Schema.optional(Schema.Number),
  total_tokens: Schema.optional(Schema.Number),
  input_tokens_details: Schema.optional(Schema.NullOr(WireInputTokensDetails)),
  output_tokens_details: Schema.optional(Schema.NullOr(WireOutputTokensDetails)),
})

const WireResponseError = Schema.Struct({
  code: Schema.optional(Schema.NullOr(Schema.String)),
  message: Schema.optional(Schema.NullOr(Schema.String)),
})

// Many Responses-API fields are emitted as explicit `null` rather than
// missing - `Schema.optional` alone (T | undefined) doesn't cover that, so
// we lift each through `NullOr` first. Used by `response.completed`,
// `response.incomplete`, and `response.failed` events; not every field is
// populated on every event (e.g. `error` only on failed, `incomplete_details`
// only on incomplete).
export const WireResponseCompleted = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  output: Schema.optional(Schema.NullOr(Schema.Array(WireOutputItem))),
  usage: Schema.optional(Schema.NullOr(WireUsage)),
  incomplete_details: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        reason: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  error: Schema.optional(Schema.NullOr(WireResponseError)),
})
export type WireResponseCompleted = typeof WireResponseCompleted.Type

// ---------------------------------------------------------------------------
// History → request body input
// ---------------------------------------------------------------------------

/**
 * The item shapes we stash for round-tripping. Narrower than
 * `WireOutputItem`: the provider-hosted call variants are dropped from the
 * turn, so they are never stored. Composed from the internal `Wire*` structs,
 * which keeps the wire model out of the package's public surface.
 */
const StoredItem = Schema.Union([WireMessage, WireFunctionCall, WireReasoning])
type StoredItem = typeof StoredItem.Type

const ProviderDataResponses = Schema.Struct({ responses: StoredItem })
const decodeResponsesData = Schema.decodeUnknownResult(ProviderDataResponses)

/**
 * If an item carries `providerData.responses` from a prior turn on this API,
 * re-emit it verbatim - preserves `encrypted_content` and item ids, which a
 * fresh encode from our `HistoryItem` shape cannot reconstruct.
 *
 * Namespaced because `providerData` is a shared slot: an item routed through
 * another provider first (dynamic fallback) carries that provider's key, and
 * re-emitting the whole object would send that provider's data as the wire
 * item and drop the real content. Anything that fails to decode is not ours,
 * so we fall back to encoding the item normally.
 */
const passthrough = (item: HistoryItem): StoredItem | undefined =>
  pipe(
    decodeResponsesData(item.providerData),
    Result.match({
      onSuccess: (data) => data.responses,
      onFailure: (): StoredItem | undefined => undefined,
    }),
  )

/**
 * OpenAI's `input_image` content block carries a single `image_url` field;
 * inline bytes get encoded as a `data:` URI. Either form (URL or data URI)
 * is fine - the model just dereferences `image_url`.
 */
const imageSourceToUrl = Match.type<InputImage["source"]>().pipe(
  Match.tag("url", (s) => s.url),
  Match.tag("base64", (s) => `data:${s.mimeType};base64,${s.base64}`),
  Match.tag("bytes", (s) => `data:${s.mimeType};base64,${Base64.encode(s.bytes)}`),
  Match.exhaustive,
)

const fileSourceToInput = Match.type<InputFile["source"]>().pipe(
  Match.tag("url", (s) => ({ file_url: s.url })),
  Match.tag("base64", (s) => ({ file_data: `data:${s.mimeType};base64,${s.base64}` })),
  Match.tag("bytes", (s) => ({
    file_data: `data:${s.mimeType};base64,${Base64.encode(s.bytes)}`,
  })),
  Match.exhaustive,
)

const toolOutputPart = Match.type<ToolOutputContent>().pipe(
  Match.discriminatorsExhaustive("type")({
    input_text: (p) => ({ type: "input_text", text: ToolOutput.partText(p) }),
    input_json: (p) => ({ type: "input_text", text: ToolOutput.partText(p) }),
    input_image: (p) => ({ type: "input_image", image_url: imageSourceToUrl(p.source) }),
    input_file: (p) => ({
      type: "input_file",
      ...fileSourceToInput(p.source),
      ...(p.filename !== undefined && { filename: p.filename }),
    }),
  }),
)

// Text and JSON only: one string (the widest supported form). With media: native parts.
// No error flag on this wire: a failure is told by its content.
const toolOutput = (parts: ReadonlyArray<ToolOutputContent>): string | ReadonlyArray<object> =>
  Option.getOrElse(ToolOutput.text(parts), () => parts.map(toolOutputPart))

type EncodedBlock = Result.Result<Option.Option<Record<string, unknown>>, InvalidRequest>

const breakpoint = (b: InputText | InputImage) =>
  Result.map(options.read(b), (o) =>
    Option.exists(o, (v) => v.promptCacheBreakpoint === true)
      ? { prompt_cache_breakpoint: { mode: "explicit" } }
      : {},
  )

// Breakpoints are input-only on this API: fail rather than drop.
const rejectOutputOptions = (b: OutputText): Result.Result<void, InvalidRequest> =>
  b.providerOptions?.[options.provider] === undefined
    ? Result.void
    : Result.fail(
        new InvalidRequest({
          provider: options.provider,
          param: "providerOptions",
          raw: "Responses options apply to input blocks only (input_text, input_image).",
        }),
      )

const contentBlockToInput = Match.type<ContentBlock>().pipe(
  Match.discriminatorsExhaustive("type")({
    input_text: (b): EncodedBlock =>
      Result.map(breakpoint(b), (bp) => Option.some({ type: "input_text", text: b.text, ...bp })),
    input_image: (b): EncodedBlock =>
      Result.map(breakpoint(b), (bp) =>
        Option.some({ type: "input_image", image_url: imageSourceToUrl(b.source), ...bp }),
      ),
    output_text: (b): EncodedBlock =>
      Result.map(rejectOutputOptions(b), () => Option.some({ type: "output_text", text: b.text })),
    // No assistant-image content type here. Dropped rather than relocated
    // onto a user message, which is the caller's call: `Turn.imagesAsInput`.
    output_image: (): EncodedBlock => Result.succeed(Option.none()),
    refusal: (b): EncodedBlock => Result.succeed(Option.some({ type: "refusal", refusal: b.text })),
  }),
)

type EncodedItem = Result.Result<Record<string, unknown>, InvalidRequest>

const encodeItem = Match.type<HistoryItem>().pipe(
  Match.discriminatorsExhaustive("type")({
    message: (m): EncodedItem =>
      Result.map(Result.all(m.content.map(contentBlockToInput)), (blocks) => ({
        type: "message",
        role: m.role,
        content: Arr.getSomes(blocks),
      })),
    function_call: (f): EncodedItem =>
      Result.succeed({
        type: "function_call",
        call_id: f.call_id,
        name: f.name,
        arguments: f.arguments,
      }),
    function_call_output: (o): EncodedItem =>
      Result.succeed({
        type: "function_call_output",
        call_id: o.call_id,
        output: toolOutput(o.output),
      }),
    reasoning: (r): EncodedItem =>
      Result.succeed({
        type: "reasoning",
        ...(r.id !== undefined && { id: r.id }),
        ...(r.summary !== undefined && {
          summary: [{ type: "summary_text", text: r.summary }],
        }),
        ...(r.signature !== undefined && { encrypted_content: r.signature }),
      }),
  }),
)

const isOutputText = (b: ContentBlock): b is OutputText => b.type === "output_text"

// Checked before the verbatim passthrough, so caller options on a decoded item can't vanish.
const checkOutputOptions = (item: HistoryItem): Result.Result<unknown, InvalidRequest> =>
  item.type === "message"
    ? Result.all(item.content.filter(isOutputText).map(rejectOutputOptions))
    : Result.void

const itemToInput = (item: HistoryItem): EncodedItem =>
  Result.flatMap(checkOutputOptions(item), () =>
    Option.match(Option.fromUndefinedOr(passthrough(item)), {
      onSome: (stored): EncodedItem => Result.succeed(stored),
      onNone: () => encodeItem(item),
    }),
  )

/**
 * Convert our `HistoryItem[]` history into the Responses API `input` array.
 * Fails when a block carries Responses options that don't decode or don't
 * apply to that block.
 */
export const itemsToInput = (
  items: ReadonlyArray<HistoryItem>,
): Result.Result<ReadonlyArray<Record<string, unknown>>, InvalidRequest> =>
  Result.all(items.map(itemToInput))

// ---------------------------------------------------------------------------
// Wire output items → our Items
// ---------------------------------------------------------------------------

const wireMessageContentToBlock = Match.type<typeof WireMessageContent.Type>().pipe(
  Match.discriminatorsExhaustive("type")({
    output_text: (c): ContentBlock => ({
      type: "output_text",
      text: c.text,
      ...(c.annotations !== undefined && c.annotations !== null && { annotations: c.annotations }),
    }),
    refusal: (c): ContentBlock => ({ type: "refusal", text: c.refusal }),
  }),
)

export const wireItemToItem = (wire: WireOutputItem): ReadonlyArray<HistoryItem> =>
  Match.value(wire).pipe(
    Match.discriminatorsExhaustive("type")({
      message: (m): ReadonlyArray<HistoryItem> => [
        {
          type: "message" as const,
          role: m.role,
          content: m.content.map(wireMessageContentToBlock),
          providerData: { responses: m },
        },
      ],
      function_call: (f): ReadonlyArray<HistoryItem> => [
        {
          type: "function_call" as const,
          call_id: f.call_id,
          name: f.name,
          arguments: f.arguments,
          providerData: { responses: f },
        },
      ],
      reasoning: (r): ReadonlyArray<HistoryItem> => [
        {
          type: "reasoning" as const,
          ...(r.id !== undefined && { id: r.id }),
          ...(r.summary !== undefined && {
            summary: r.summary.map((s) => s.text).join("\n"),
          }),
          ...(r.encrypted_content !== undefined && { signature: r.encrypted_content }),
          providerData: { responses: r },
        },
      ],
      // Hosted-tool calls are provider-executed; drop from the turn (Phase 1).
      web_search_call: (): ReadonlyArray<HistoryItem> => [],
      code_interpreter_call: (): ReadonlyArray<HistoryItem> => [],
      file_search_call: (): ReadonlyArray<HistoryItem> => [],
    }),
  )

// ---------------------------------------------------------------------------
// response.completed → Turn
// ---------------------------------------------------------------------------

const reasonToStop = Match.type<string>().pipe(
  Match.when("max_output_tokens", () => "max_tokens" as const),
  Match.when("refusal", () => "refusal" as const),
  Match.when("content_filter", () => "content_filter" as const),
  Match.when("max_tool_calls", () => "max_tool_calls" as const),
  Match.option,
)

const hasRefusalContent = (payload: WireResponseCompleted): boolean =>
  (payload.output ?? []).some(
    (i) => i.type === "message" && i.content.some((c) => c.type === "refusal"),
  )

const stopReasonFromCompleted = (payload: WireResponseCompleted): Turn["stop_reason"] =>
  Option.match(reasonToStop(payload.incomplete_details?.reason ?? ""), {
    onSome: (s) => s,
    onNone: () =>
      hasRefusalContent(payload)
        ? ("refusal" as const)
        : (payload.output ?? []).some((i) => i.type === "function_call")
          ? ("tool_calls" as const)
          : ("stop" as const),
  })

const cachedTokens = (payload: WireResponseCompleted): number | undefined =>
  payload.usage?.input_tokens_details?.cached_tokens ?? undefined

const cacheWriteTokens = (payload: WireResponseCompleted): number | undefined =>
  payload.usage?.input_tokens_details?.cache_write_tokens ?? undefined

const reasoningTokens = (payload: WireResponseCompleted): number | undefined =>
  payload.usage?.output_tokens_details?.reasoning_tokens ?? undefined

export const turnFromCompleted = (payload: WireResponseCompleted): Turn => {
  const cached = cachedTokens(payload)
  const cacheWrite = cacheWriteTokens(payload)
  const reasoning = reasoningTokens(payload)
  return {
    items: (payload.output ?? []).flatMap(wireItemToItem),
    usage: {
      ...(payload.usage?.input_tokens !== undefined && {
        input_tokens: payload.usage.input_tokens,
      }),
      ...(payload.usage?.output_tokens !== undefined && {
        output_tokens: payload.usage.output_tokens,
      }),
      ...(payload.usage?.total_tokens !== undefined && {
        total_tokens: payload.usage.total_tokens,
      }),
      ...((cached !== undefined || cacheWrite !== undefined) && {
        input_tokens_details: {
          ...(cached !== undefined && { cached_tokens: cached }),
          ...(cacheWrite !== undefined && { cache_write_tokens: cacheWrite }),
        },
      }),
      ...(reasoning !== undefined && {
        output_tokens_details: { reasoning_tokens: reasoning },
      }),
    },
    stop_reason: stopReasonFromCompleted(payload),
  }
}

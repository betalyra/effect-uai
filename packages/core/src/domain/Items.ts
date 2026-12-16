import { Function, Match, Predicate, Schema } from "effect"
import { FileSource } from "./File.js"
import { ImageSource } from "./Image.js"
import { ProviderOptions } from "./ProviderOptions.js"

// ---------------------------------------------------------------------------
// Content blocks (inside Message.content)
// ---------------------------------------------------------------------------

export const InputText = Schema.Struct({
  type: Schema.Literal("input_text"),
  text: Schema.String,
  providerOptions: Schema.optionalKey(ProviderOptions),
})
export type InputText = typeof InputText.Type

/**
 * User-provided image content block. Pair with `InputText` inside a
 * `Message.content` array to ask "what's in this image?" style questions.
 *
 * `source` is the cross-modality `ImageSource` from `domain/Image.ts` -
 * url, base64, or raw bytes. Provider codecs encode bytes to whatever
 * wire format the provider wants.
 */
export const InputImage = Schema.Struct({
  type: Schema.Literal("input_image"),
  source: ImageSource,
  providerOptions: Schema.optionalKey(ProviderOptions),
})
export type InputImage = typeof InputImage.Type

/**
 * User-provided file: a document (PDF, text, docx), audio or video. The
 * `source` MIME type says which; provider codecs map it to their own file
 * part, and a provider that cannot read a type rejects the request.
 *
 * Not in `ContentBlock` yet: it joins once every provider codec encodes it.
 */
export const InputFile = Schema.Struct({
  type: Schema.Literal("input_file"),
  source: FileSource,
  filename: Schema.optionalKey(Schema.String),
})
export type InputFile = typeof InputFile.Type

// ---------------------------------------------------------------------------
// Annotations - source / citation pointers attached to `output_text` blocks.
// Provider-agnostic: each provider populates the fields it has (character
// span, quote, or positional marker) and omits the rest.
// ---------------------------------------------------------------------------

/**
 * A cited source. `url` + `title` are the only near-universal fields; the
 * link from a source to the answer text varies by provider, so it is optional
 * and expressed three ways: `start_index`/`end_index` (a character span into
 * the answer), `cited_text` (an exact quote of the source, when no offsets are
 * given), or `marker` (a positional `[n]` reference into an ordered list). A
 * provider populates whichever it has; a bare source list sets none.
 */
export const UrlCitation = Schema.Struct({
  type: Schema.Literal("url_citation"),
  url: Schema.String,
  title: Schema.String,
  start_index: Schema.optional(Schema.Number),
  end_index: Schema.optional(Schema.Number),
  cited_text: Schema.optional(Schema.String),
  marker: Schema.optional(Schema.Number),
})
export type UrlCitation = typeof UrlCitation.Type

export const FileCitation = Schema.Struct({
  type: Schema.Literal("file_citation"),
  file_id: Schema.String,
  index: Schema.Number,
})
export type FileCitation = typeof FileCitation.Type

export const ContainerFileCitation = Schema.Struct({
  type: Schema.Literal("container_file_citation"),
  container_id: Schema.String,
  file_id: Schema.String,
  start_index: Schema.Number,
  end_index: Schema.Number,
})
export type ContainerFileCitation = typeof ContainerFileCitation.Type

export const FilePath = Schema.Struct({
  type: Schema.Literal("file_path"),
  file_id: Schema.String,
  index: Schema.Number,
})
export type FilePath = typeof FilePath.Type

export const Annotation = Schema.Union([UrlCitation, FileCitation, ContainerFileCitation, FilePath])
export type Annotation = typeof Annotation.Type

export const isUrlCitation = Schema.is(UrlCitation)
export const isFileCitation = Schema.is(FileCitation)
export const isContainerFileCitation = Schema.is(ContainerFileCitation)
export const isFilePath = Schema.is(FilePath)

export const OutputText = Schema.Struct({
  type: Schema.Literal("output_text"),
  text: Schema.String,
  annotations: Schema.optional(Schema.Array(Annotation)),
  providerOptions: Schema.optionalKey(ProviderOptions),
})
export type OutputText = typeof OutputText.Type

/**
 * Model-emitted image. The counterpart to {@link InputImage}: same
 * `ImageSource`, so an image the model drew goes straight back into the
 * next turn with no conversion.
 *
 * How the pixels were produced is not modelled here. A provider may draw
 * them itself, as an image part of the turn, or reach a hosted tool that
 * draws them; either way the fact is the same, and enabling it is
 * provider-specific.
 */
export const OutputImage = Schema.Struct({
  type: Schema.Literal("output_image"),
  source: ImageSource,
})
export type OutputImage = typeof OutputImage.Type

/**
 * Model-emitted refusal. Distinct from `output_text`: the model declined
 * to answer rather than producing normal output. Pair with
 * `stop_reason: "refusal"` on the surrounding `Turn`. Streamed via the
 * `RefusalDelta` `TurnEvent`.
 */
export const Refusal = Schema.Struct({
  type: Schema.Literal("refusal"),
  text: Schema.String,
})
export type Refusal = typeof Refusal.Type

export const ContentBlock = Schema.Union([InputText, InputImage, OutputText, OutputImage, Refusal])
export type ContentBlock = typeof ContentBlock.Type

export const Role = Schema.Literals(["user", "assistant", "system"])
export type Role = typeof Role.Type

// ---------------------------------------------------------------------------
// Provider passthrough - every Item type carries this opaque slot.
// The framework never reads or interprets it; provider modules decode
// their own data via their own typed readers (see e.g.
// the `@effect-uai/responses` package).
//
// The slot is shared, so a provider keys its data under its own name
// (`{ responses: ... }`, `{ gemini: ... }`) and reads only that key. One item
// can pass through several providers - falling back from one to another
// leaves both keys on it - and a provider that finds no key of its own must
// encode the item normally rather than assume the slot is its own.
// ---------------------------------------------------------------------------

const ProviderData = Schema.optional(Schema.Unknown)

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

export const Message = Schema.Struct({
  type: Schema.Literal("message"),
  role: Role,
  content: Schema.Array(ContentBlock),
  providerData: ProviderData,
})
export type Message = typeof Message.Type

export const ToolCall = Schema.Struct({
  type: Schema.Literal("function_call"),
  call_id: Schema.String,
  name: Schema.String,
  // JSON-encoded arguments string, mirroring OpenAI Responses API
  arguments: Schema.String,
  providerData: ProviderData,
})
export type ToolCall = typeof ToolCall.Type

/** A JSON value in a tool output. Kept as a value; provider codecs serialize it. */
export const InputJson = Schema.Struct({
  type: Schema.Literal("input_json"),
  value: Schema.Json,
})
export type InputJson = typeof InputJson.Type

export const ToolOutputContent = Schema.Union([InputText, InputJson, InputImage, InputFile])
export type ToolOutputContent = typeof ToolOutputContent.Type

export const ToolCallOutput = Schema.Struct({
  type: Schema.Literal("function_call_output"),
  call_id: Schema.String,
  output: Schema.Array(ToolOutputContent),
  /** The call failed. Native on some providers; others only see the content. */
  isError: Schema.optionalKey(Schema.Boolean),
  providerData: ProviderData,
})
export type ToolCallOutput = typeof ToolCallOutput.Type

/**
 * Reasoning item - top-level, mirrors OpenAI Responses API. Common shape
 * across providers covers `summary` (human-readable text) and `signature`
 * (opaque round-trip blob - Anthropic's signed thinking, OpenAI's
 * encrypted_content, etc.). Provider-specific fields go in `providerData`.
 */
export const Reasoning = Schema.Struct({
  type: Schema.Literal("reasoning"),
  id: Schema.optional(Schema.String),
  summary: Schema.optional(Schema.String),
  signature: Schema.optional(Schema.String),
  providerData: ProviderData,
})
export type Reasoning = typeof Reasoning.Type

export const HistoryItem = Schema.Union([Message, ToolCall, ToolCallOutput, Reasoning])
export type HistoryItem = typeof HistoryItem.Type

// ---------------------------------------------------------------------------
// Type guards
// ---------------------------------------------------------------------------

export const isInputText = Schema.is(InputText)
export const isInputImage = Schema.is(InputImage)
export const isInputFile = Schema.is(InputFile)
export const isInputJson = Schema.is(InputJson)
export const isOutputText = Schema.is(OutputText)
export const isOutputImage = Schema.is(OutputImage)
export const isRefusal = Schema.is(Refusal)

export const isMessage = Schema.is(Message)
export const isToolCall = Schema.is(ToolCall)
export const isToolCallOutput = Schema.is(ToolCallOutput)
export const isReasoning = Schema.is(Reasoning)

// ---------------------------------------------------------------------------
// Usage and stop reason
// ---------------------------------------------------------------------------

/**
 * Prompt-cache token breakdown. `cached_tokens` is cache reads;
 * `cache_write_tokens` is tokens written to the cache this turn (billed at a
 * premium). Field names mirror the OpenAI Responses usage shape.
 *
 * Whether these are a subset of `input_tokens` or a separate bucket is
 * provider-specific: OpenAI counts cache reads inside `input_tokens`, while
 * Anthropic reports `input_tokens` as post-breakpoint tokens only, with reads
 * and writes as separate additive buckets. Read a provider's usage in its own
 * terms; do not assume one relationship holds everywhere.
 */
export const InputTokensDetails = Schema.Struct({
  cached_tokens: Schema.optional(Schema.Number),
  cache_write_tokens: Schema.optional(Schema.Number),
})
export type InputTokensDetails = typeof InputTokensDetails.Type

export const OutputTokensDetails = Schema.Struct({
  reasoning_tokens: Schema.optional(Schema.Number),
})
export type OutputTokensDetails = typeof OutputTokensDetails.Type

export const Usage = Schema.Struct({
  input_tokens: Schema.optional(Schema.Number),
  output_tokens: Schema.optional(Schema.Number),
  total_tokens: Schema.optional(Schema.Number),
  input_tokens_details: Schema.optional(InputTokensDetails),
  output_tokens_details: Schema.optional(OutputTokensDetails),
})
export type Usage = typeof Usage.Type

export const StopReason = Schema.Literals([
  "stop",
  "tool_calls",
  "max_tokens",
  "refusal",
  /** Provider-side safety classifier flagged the output. */
  "content_filter",
  /** Server-enforced cap on tool calls per turn was hit. */
  "max_tool_calls",
])
export type StopReason = typeof StopReason.Type

// ---------------------------------------------------------------------------
// Helper constructors
// ---------------------------------------------------------------------------

type OptionsBlock = InputText | InputImage | OutputText

/**
 * Attach provider options to a block. Merges shallowly by provider key over
 * what the block already carries; the new entry wins.
 */
export const withOptions: {
  (options: ProviderOptions): <B extends OptionsBlock>(block: B) => B
  <B extends OptionsBlock>(block: B, options: ProviderOptions): B
} = Function.dual(2, <B extends OptionsBlock>(block: B, options: ProviderOptions): B => ({
  ...block,
  providerOptions: { ...block.providerOptions, ...options },
}))

/** Text, or text with provider options: `{ text, providerOptions: { ...Anthropic.cacheControl() } }`. */
export type TextInput =
  | string
  | { readonly text: string; readonly providerOptions?: ProviderOptions }

/** An image, or an image with provider options. */
export type ImageInput =
  | ImageSource
  | { readonly source: ImageSource; readonly providerOptions?: ProviderOptions }

const textFields = (input: TextInput) =>
  Match.value(input).pipe(
    Match.when(Predicate.isString, (text) => ({ text })),
    Match.orElse((fields) => fields),
  )

// Every ImageSource is tagged; the options record has `source` instead.
const isImageSource = (input: ImageInput): input is ImageSource => "_tag" in input

const imageFields = (input: ImageInput) =>
  Match.value(input).pipe(
    Match.when(isImageSource, (source) => ({ source })),
    Match.orElse((fields) => fields),
  )

export const userText = (input: TextInput): Message => ({
  type: "message",
  role: "user",
  content: [text(input)],
})

export const systemText = (input: TextInput): Message => ({
  type: "message",
  role: "system",
  content: [text(input)],
})

export const assistantText = (input: TextInput): Message => ({
  type: "message",
  role: "assistant",
  content: [{ type: "output_text", ...textFields(input) }],
})

/** A tool output with one text part. */
export const toolCallOutput = (call_id: string, text: string): ToolCallOutput => ({
  type: "function_call_output",
  call_id,
  output: [{ type: "input_text", text }],
})

export const text = (input: TextInput): InputText => ({
  type: "input_text",
  ...textFields(input),
})
export const json = (value: Schema.Json): InputJson => ({ type: "input_json", value })
export const image = (input: ImageInput): InputImage => ({
  type: "input_image",
  ...imageFields(input),
})
export const file = (source: FileSource, filename?: string): InputFile =>
  filename === undefined ? { type: "input_file", source } : { type: "input_file", source, filename }

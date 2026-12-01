/**
 * A chat in Effect UI over `@effect-uai/ui`. The chat is `Thread` state inside
 * the Model and the `Thread` fold runs inside `update`. An answer is a Stream
 * Command: sending starts it, Stop interrupts it (which aborts the request,
 * and the server stops the model). No atoms: Effect UI owns the state,
 * `@effect-uai/ui` supplies the fold and the transport.
 *
 * Envelopes are decoded with the shared `ChatUi` contract on arrival, so the
 * thread is typed: a tool block narrowed by name has its tool's output.
 */
import * as ToolDecision from "@effect-uai/core/ToolDecision"
import * as Input from "@effect-uai/ui/Input"
import { StreamId } from "@effect-uai/ui/RunEvent"
import * as RunView from "@effect-uai/ui/RunView"
import * as Thread from "@effect-uai/ui/Thread"
import * as Transport from "@effect-uai/ui/Transport"
import { Command, Component, Head, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Array as Arr, Effect, Match, Option, Schema, Stream } from "effect"
import { SecureRandom } from "effect/crypto"
import { HttpClient, HttpClientRequest } from "effect/http"
import { type ChatPayloads, ChatUi, type FindRestaurants } from "./chat-ui.ts"

// TRANSPORT: one request per input (server.ts)

// A message (`Input.submit`) or a verdict on a waiting call (`Input.resolve`).
const ChatBody = Schema.Struct({
  chatId: Schema.optionalKey(StreamId),
  input: Input.InputJson,
})

const transport = Transport.direct({
  // No chat id yet: the server starts a chat and names it on its first answer.
  request: (input: Input.Input, chatId: StreamId | null) =>
    HttpClientRequest.post("/api/chat").pipe(
      HttpClientRequest.schemaBodyJson(ChatBody)(chatId === null ? { input } : { chatId, input }),
    ),
})

// The `Thread` fold, typed by the contract.
const fold = Thread.presetFor<ChatPayloads>()

// MODEL

export const ChatModel = Schema.Struct({
  prompt: Schema.String,
  thread: ChatUi.Thread,
  /** An answer is streaming; the next input waits for it. */
  answering: Schema.Boolean,
})
export type ChatModel = typeof ChatModel.Type

// MESSAGE

export const ChatMessage = UiSchema.TaggedEnum({
  ChangedPrompt: { prompt: Schema.String },
  SubmittedPrompt: {},
  /** Approve or Deny on a call that waits for the user. */
  ClickedVerdict: { callId: Schema.String, decision: ToolDecision.Default.schema },
  CreatedInput: { input: Input.Input },
  ClickedStop: {},
  ReceivedEnvelope: { envelope: ChatUi.Envelope },
  EndedAnswer: {},
})

// COMMANDS

// Input ids are random, so they come from Commands; `update` stays pure.
const withId = (draft: Input.Draft<Input.Input>) =>
  Input.withId(draft).pipe(
    Effect.map((input) => ChatMessage.CreatedInput({ input })),
    Effect.provide(SecureRandom.layerWebCrypto),
  )

const CreateMessage = Command.make("CreateMessage", { args: { text: Schema.String } }, ({ text }) =>
  withId(Input.submit(text)),
)

// The page only votes; the server checks the call is waiting, and decides.
const CreateVerdict = Command.make(
  "CreateVerdict",
  { args: { callId: Schema.String, decision: ToolDecision.Default.schema } },
  ({ callId, decision }) => withId(Input.resolve([{ callId, decision }])),
)

/**
 * The answer to one input, envelope by envelope. Interrupting it closes the
 * request. It ends with `EndedAnswer` either way: without its terminal (a
 * failed request), the run settles as disconnected.
 */
export class Answer extends Command.Service<Answer>()("chat/Answer", {
  args: { input: Input.Input, chatId: Schema.NullOr(StreamId) },
  success: ChatMessage,
  stream: true,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      return ({ input, chatId }) =>
        transport.start(input, chatId).pipe(
          Stream.mapEffect(ChatUi.decode),
          Stream.map((envelope) => ChatMessage.ReceivedEnvelope({ envelope })),
          Stream.catchCause((cause) =>
            Stream.fromEffect(Effect.logError(cause)).pipe(Stream.drain),
          ),
          Stream.concat(Stream.make(ChatMessage.EndedAnswer())),
          Stream.provideService(HttpClient.HttpClient, client),
        )
    }),
  )
}

// VIEW

type Run = RunView.RunView<ChatPayloads>
type ToolBlock = Extract<RunView.Block<ChatPayloads>, { type: "tool" }>
type Failure = ChatPayloads["tool"]["failure"]

const ChatDef = Html.component({ name: "Chat", model: ChatModel, message: ChatMessage })

// The answer, or the refusal when the model declined.
const answer = (run: Run) => RunView.text(run) || (RunView.refusal(run) ?? "")

const runNote = (run: Run): Option.Option<string> =>
  Match.value(run).pipe(
    Match.when({ status: "stopped" }, () => Option.some("stopped")),
    Match.when({ status: "failed" }, (r) => Option.some(`failed: ${r.error?.reason}`)),
    Match.orElse(() => Option.none()),
  )

// A failed call carries a typed error: the tool's own, core's, or the app's closing.
const failure = (error: Failure): string =>
  Match.value(error).pipe(
    Match.tag("Denied", () => "you declined"),
    Match.tag("Superseded", () => "skipped: you asked something else"),
    Match.tag("CityNotFound", (e) => `no city called ${e.city}`),
    Match.tag("UnknownTimezone", (e) => `unknown timezone ${e.timezone}`),
    Match.orElse((e) => `failed: ${e.message}`),
  )

const restaurants = (found: typeof FindRestaurants.outputSchema.Type, note = "") =>
  `restaurants in ${found.city}${note}: ${found.restaurants.map((r) => `${r.name} (${r.area}, ${r.rating}★)`).join(", ")}`

// Each pattern narrows the block: by `name` to its tool's types (`observedAt`,
// `now`, `sentAt` are Dates), by `outcome` to a value or an error, and
// `input: Match.defined` once the model has sent the arguments.
const toolSummary = Match.type<ToolBlock>().pipe(
  Match.when({ outcome: { _tag: "Failure" } }, (b) => `${b.name}: ${failure(b.outcome.error)}`),
  Match.when(
    { name: "get_weather", outcome: { _tag: "Success" } },
    ({ outcome: { value: w } }) =>
      `${w.city}, ${w.country}: ${w.temperatureC}°C, wind ${w.windSpeedKmh} km/h (${w.observedAt.toLocaleTimeString()})`,
  ),
  Match.when(
    { name: "get_date", outcome: { _tag: "Success" } },
    ({ outcome: { value: d } }) =>
      `${d.now.toLocaleString(undefined, { timeZone: d.timezone })} (${d.timezone})`,
  ),
  // While it streams, `partial` is the list so far; then the outcome.
  Match.when({ name: "find_restaurants", outcome: { _tag: "Success" } }, ({ outcome }) =>
    restaurants(outcome.value),
  ),
  Match.when({ name: "find_restaurants", partial: Match.defined }, ({ partial }) =>
    restaurants(partial, " (searching…)"),
  ),
  Match.when(
    { name: "send_email", input: Match.defined, outcome: { _tag: "Success" } },
    ({ input, outcome }) =>
      `email sent to ${input.to} at ${outcome.value.sentAt.toLocaleTimeString()}`,
  ),
  Match.when(
    { name: "send_email", input: Match.defined },
    ({ input }) => `email to ${input.to}: "${input.subject}"`,
  ),
  Match.when(
    { name: "book_table", input: Match.defined, outcome: { _tag: "Success" } },
    ({ input }) => `${input.restaurant}, ${input.time}, ${input.guests} guests: booked`,
  ),
  Match.when(
    { name: "book_table", input: Match.defined },
    ({ input }) => `${input.restaurant}, ${input.time}, ${input.guests} guests`,
  ),
  Match.orElse((b) => `${b.name}: ${b.status}`),
)

const verdict = (callId: string, decision: typeof ToolDecision.Default.schema.Type) =>
  ChatMessage.ClickedVerdict({ callId, decision })

const ToolCard = ChatDef.fragment((h, block: ToolBlock) =>
  h.div
    .key(block.id)
    .class("tool")
    .children(
      h.span.children(toolSummary(block)),
      block.status === "awaiting-approval" && [
        h.button
          .attr("type", "button")
          .on("click", verdict(block.id, ToolDecision.Default.Approve()))
          .children("Approve"),
        h.button
          .attr("type", "button")
          .on("click", verdict(block.id, ToolDecision.Default.Deny()))
          .children("Deny"),
      ],
    ),
)

const liveNote = (text: string) => (text === "" ? "thinking" : "streaming")

// Live metrics (the contract's `live` values) while it streams; token usage once known.
const stats = (run: Run): ReadonlyArray<Option.Option<string>> => [
  Option.map(Option.fromNullishOr(run.live.ttftMs), (ms) => `TTFT ${ms} ms`),
  Option.map(Option.fromNullishOr(run.live.tokensPerSecond), (rate) => `${rate} tok/s`),
  Option.map(
    Option.fromNullishOr(run.usage?.output_tokens),
    (out) => `${run.usage?.input_tokens ?? "?"} in / ${out} out tokens`,
  ),
]

const Assistant = ChatDef.fragment((h, key: string, run: Run, live: boolean) => {
  const text = answer(run)
  const note = live ? Option.some(liveNote(text)) : runNote(run)
  const line = Arr.getSomes([note, ...stats(run)]).join(" · ")
  return h.div
    .key(key)
    .class("assistant")
    .children(
      text === "" && live ? "…" : text,
      run.blocks.flatMap((b) => (b.type === "tool" ? [ToolCard(h, b)] : [])),
      line !== "" && h.small.children(line),
    )
})

// A verdict has no text; only messages show as bubbles.
const UserBubble = ChatDef.fragment((h, key: string, value: Thread.UserContent) =>
  Input.text(value) === "" ? null : h.div.key(key).class("user").children(Input.text(value)),
)

// COMPONENT

export const ChatNoDeps = ChatDef.make({
  init: () => ({ prompt: "", thread: fold.initial, answering: false }),
  update: {
    ChangedPrompt: ($, { prompt }) => $.evolve({ prompt }),
    SubmittedPrompt: ($) => {
      const text = $.model.prompt.trim()
      // One run at a time: the next message waits for this answer.
      if (text === "" || $.model.answering) return $.model
      return $.evolve({ prompt: "" }).run(CreateMessage.make({ text }))
    },
    ClickedVerdict: ($, { callId, decision }) =>
      $.model.answering ? $.model : $.run(CreateVerdict.make({ callId, decision })),
    // Optimistic: a message shows before the server answers.
    CreatedInput: ($, { input }) =>
      $.evolve({ thread: (thread) => fold.submitted(thread, input), answering: true }).run(
        Answer.make({ input, chatId: $.model.thread.streamId }),
      ),
    ClickedStop: ($) =>
      $.evolve({ thread: (thread) => fold.ended(thread, "stopped"), answering: false }).run(
        Command.interrupt(Answer),
      ),
    ReceivedEnvelope: ($, { envelope }) =>
      $.evolve({ thread: (thread) => fold.step(thread, envelope) }),
    EndedAnswer: ($) =>
      $.evolve({ thread: (thread) => fold.ended(thread, "disconnected"), answering: false }),
  },
  head: () => [Head.title("effect-uai · Effect UI chat")],
  view: (h, model) => {
    const { thread } = model
    return h.main.children(
      h.h1.children("Effect UI chat"),
      h.div.id("log").children(
        h.div.children(
          thread.messages.map((m) =>
            m.role === "user" ? UserBubble(h, m.id, m.value) : Assistant(h, m.id, m.value, false),
          ),
          thread.active !== null && Assistant(h, "active", thread.active, true),
        ),
      ),
      h.form.on("submit", ChatMessage.SubmittedPrompt()).children(
        h.input
          .value(model.prompt)
          .attr("placeholder", "Ask about the weather, or to send an email or book a table")
          .attr("autofocus", "")
          .on("input", ({ value }) => ChatMessage.ChangedPrompt({ prompt: value })),
        h.button.attr("type", "submit").disabled(model.answering).children("Send"),
        h.button
          .attr("type", "button")
          .disabled(!model.answering)
          .on("click", ChatMessage.ClickedStop())
          .children("Stop"),
      ),
    )
  },
})

export const Chat = ChatNoDeps.pipe(Component.provide(Answer.layer))

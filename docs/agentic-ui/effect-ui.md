---
title: Effect UI
description: "Effect on both ends: an Effect server, an Effect UI page, one set of Schemas between them. The chat is a fold in your Model, an answer is a Command, and Stop interrupts it."
source: examples/effect-ui-chat
icon: PiChatCircleDots
---

Use this when you want the page in Effect too, not only the server.
[Effect UI](https://ui.effect.website) (`effect/ui`) is Effect's own
frontend library: the Elm architecture on Effect, with a Model Schema,
messages, a pure `update`, Commands and Subscriptions. With effect-uai on
the server, the whole app is one language: the same Schemas define the tools
on the server and type the state in your Model.

It also fits by shape. `@effect-uai/ui` gives you a chat as a fold
(`initial` + `step`), and a fold is exactly what `update` runs. No atoms, no
adapter.

Effect UI ships with `effect` itself since 4.2: import it from `effect/ui`
and `effect/ui/html`, nothing else to install.

## The contract

Tools as Schemas only, imported by server and page:

```ts
// src/chat-ui.ts
export const GetWeather = {
  name: "get_weather",
  description: "The weather right now in a city.",
  inputSchema: Schema.Struct({ city: Schema.String }),
  outputSchema: Schema.Struct({
    city: Schema.String,
    temperatureC: Schema.Number,
    observedAt: Schema.DateFromString,
  }),
} as const

export const ChatUi = UiContract.make({ tools: [GetWeather, GetDate] })
```

The server builds its tools with `Tool.make({ ...GetWeather, run })` and
serves the run over an Effect `HttpRouter` route (`server.ts`). A tool whose
`run` returns a Stream (the example's `find_restaurants`) sends each element
as a typed `partial`, so its card fills in as results arrive.

## The Model holds the thread

```ts
const fold = Thread.presetFor<ChatPayloads>()

export const ChatModel = Schema.Struct({
  prompt: Schema.String,
  thread: ChatUi.Thread,
  answering: Schema.Boolean,
})
```

`ChatUi.Thread` is a Schema of the thread typed by the contract, so the
Model stays a Schema, as Effect UI wants. `update` folds every envelope:

```ts
ReceivedEnvelope: ($, { envelope }) =>
  $.evolve({ thread: (thread) => fold.step(thread, envelope) }),
```

## An answer is a Command

Effect UI's rule of thumb: a lifetime that is an event (one request) is a
Command. The answer is a Stream Command whose elements come back as messages:

```ts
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
          Stream.catchCause(() => Stream.empty),
          Stream.concat(Stream.make(ChatMessage.EndedAnswer())),
          Stream.provideService(HttpClient.HttpClient, client),
        )
    }),
  )
}
```

Sending runs it; Stop interrupts it, which closes the request, and the
server stops the model:

```ts
CreatedInput: ($, { input }) =>
  $.evolve({ thread: (thread) => fold.submitted(thread, input), answering: true })
    .run(Answer.make({ input, chatId: $.model.thread.streamId })),
ClickedStop: ($) =>
  $.evolve({ thread: (thread) => fold.ended(thread, "stopped"), answering: false })
    .run(Command.interrupt(Answer)),
```

The input id is random, so a Command creates it (`Input.withId`) and
`update` stays pure. The component provides `Answer.layer`; the entry module
provides only the HTTP client:

```ts
const Main = BrowserHost.mount(Chat, {}, document.getElementById("root")!).pipe(
  Layer.provide(FetchHttpClient.layer),
)
```

## In the view

Narrowing a tool block by name types its `partial` and `outcome` (a decoded
`Success` or a typed `Failure`):

```ts
if (block.name === "get_weather" && block.outcome?._tag === "Success") {
  const { city, temperatureC, observedAt } = block.outcome.value // observedAt: Date
}
```

## Coming from FoldKit

Effect UI continues FoldKit 0.x, and the [FoldKit example](/agentic-ui/foldkit/)
is the same chat. The effect-uai side doesn't change: the contract, the
transport and the `Thread` fold are identical. What moves is Effect UI's:
messages become `UiSchema.TaggedEnum`, `update` handlers use `$.evolve` and
`$.run`, and the request in flight is a Stream Command instead of a
Subscription keyed on the Model.

## Run it

```sh
cd examples/effect-ui-chat
pnpm install
OPENAI_API_KEY=sk-... pnpm dev
```

Open http://localhost:4340; the server runs on :4345 and Vite proxies `/api` to it.

# effect-uai + Effect UI

A chat in [Effect UI](https://ui.effect.website) (`@effect/ui`, the Elm
architecture on Effect) over `@effect-uai/ui`. No atoms and no framework
adapter: Effect UI owns the state, `@effect-uai/ui` supplies the fold and the
transport. Effect on both ends, one set of Schemas between them.

- The chat is a `Thread` inside the Model, and the `Thread` fold runs inside
  `update` for every envelope. The Model's schema is `ChatUi.Thread` from the
  shared contract ([`src/chat-ui.ts`](src/chat-ui.ts)), so tool results are
  typed and decoded: Effect from the server's Schemas to the view.
- An answer is a Stream Command (`Answer`): each envelope comes back as a
  message. Stop is `Command.interrupt(Answer)`, which closes the request, and
  the server stops the model.
- The input id is random, so a Command creates it; `update` stays pure.

[`server.ts`](server.ts) is the backend: one Effect `HttpServer` route,
`POST /api/chat`, that answers each message with the run as Server-Sent
Events and keeps the history. The chat id is the envelopes' `streamId`, so the
page learns it from the first answer and sends it back.

## Tools and approvals

The same five tools as the other chat examples, from one shared contract:
`get_weather` (a REST call to Open-Meteo), `get_date`, `find_restaurants`
(returns a Stream, so its results arrive typed, one by one, in the card), and
two stubs that need your yes, `send_email` and `book_table`. A call that needs
approval ends the run as interrupted; its card shows Approve / Deny, which are
plain messages (`ClickedVerdict`) whose Command sends `Input.resolve`.

Try: "Email bob@example.com that I'm late", then "What will the email say?",
then Approve.

## Run it

Effect UI is in public preview and not on npm yet: `@effect/ui` installs from
a pinned pkg.pr.new snapshot. Build the linked packages once from the repo root
(`pnpm build`), then:

```sh
cd examples/effect-ui-chat
pnpm install
OPENAI_API_KEY=sk-... pnpm dev
```

`pnpm dev` starts the server on :4345 and Vite on :4340, which proxies `/api`
to the server. Open http://localhost:4340.

The packages come from the monorepo via `link:`, and `effect` is linked to the
monorepo's copy so everything shares one instance. A copy using published
`@effect-uai/*` packages drops both.

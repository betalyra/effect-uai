# @effect-uai/ui

## 0.20.0

### Minor Changes

- 9b61bb5: Browser media and speech projections for live sessions.

  - **`@effect-uai/ui/Media`** (browser only, not in the index): `mic`, `camera`, `level` and `pcmPlayer` as Effect streams and scoped resources. Their AudioWorklets ship as files (`@effect-uai/ui/worklets/mic`, `…/player`); the app gives each a URL the way its build does (Vite `?url`, webpack `new URL(…, import.meta.url)`, or a route it serves) and passes it as `worklet`. For a custom audio graph, the parts are exported: `loadWorklet`, `micNode` / `framesFrom`, `playerNode` / `playerFrom`. Fixes the worklets the recipes used to copy: the mic averages each output sample's window instead of picking samples, the player warms up again after an underrun, starts a reply shorter than its warmup, and carries an odd byte across chunks.
  - **`Projection.fromTranscript` / `transcriptStep`**: a live transcript as one `data` entry per utterance (`Projection.Utterance`).
  - **`Projection.fromRealtime` / `realtimeStep`**: a realtime session as frames; each response a run with its own audio channel, a barge-in `run-stopped { reason: "barge-in" }`, abandoned tool calls closed as cancelled.
  - **`Input.Playback`**: the upstream message for how much of a channel's audio was heard.
  - **`@effect-uai/core/Pcm`**: `s16leToF32`, `f32ToS16le`, `f32leToS16le` (any byte offset) and `wholeSamples`, a stream operator that cuts on sample boundaries (its step, `splitSamples`, is exported for callers outside a stream).
  - **Recipes**: voice-loop, realtime-voice-agent and camera-assistant run on live sessions; their config routes, tag bytes and worklet copies are gone.

- b9dfc1d: Live sessions: one WebSocket carrying envelopes and binary media both ways.

  - **`@effect-uai/ui/Frame`**: a text message is JSON (an envelope down, the app's message up), a binary message is media (a u16 channel, then the bytes). `Frame.sequence(streamId)` numbers events and passes media through.
  - **Channels**: `channel-opened { channel, direction, mimeType, sampleRate?, channels? }` and `channel-closed` declare media formats on the stream, both what the server sends and what it expects from the client. `StreamView.channels` holds the open ones; a run's channels close with it.
  - **`@effect-uai/ui/LiveSocket`**: `handle({ up, handler })` upgrades a route and runs `handler: (up) => Stream<Frame>` for the socket's lifetime; `run(socket, options)` does the same over any socket.
  - **Client**: `Transport.socket(url)`, `Transport.live({ connect, up })` and `Atoms.live` (`state`, `connected`, `connect`, `send`, `disconnect`; media goes to a callback, never through atoms).
  - **`run-stopped.reason`**: an optional short code, set by `Run.stopWhen(signal, { reason })`.
  - **Recipes**: streaming transcription and streaming synthesis run on live sessions; their config routes and hand-written socket handlers are gone.

- 6e034ec: Program streams: what a station, a generation queue or a dashboard needs from the ui package.

  - **`@effect-uai/ui/StreamView`**: a fold over a whole session stream. Every run by id in start order, stream-scoped `data` entries by name and id, `media`, and `live`. Pure, idempotent on `seq`, typed by a contract, and a drop-in fold for `Atoms.session`.
  - **`media` event**: audio, video or a file (core `FileSource`: url, base64 or bytes), replaced in place by `id`. `RunView` gains a `media` block. A provider's file `ref` does not fit, so a key-gated file cannot reach the browser by accident.
  - **Several runs on one stream**: `Run.within(runId)` tags a run's events, `Run.streamScoped` tags events outside any run, and `Run.sequenceOwned(streamId)` numbers the merged stream once. `Run.sequence` is unchanged for a single run.
  - **`PROTOCOL_VERSION` is 3**: older clients fail on the new event type. Client and server release together.
  - **`@effect-uai/core/Job`**: `JobStateSchema(result, error)` puts a job's state on a wire; the app chooses how a failure is encoded.
  - **Recipes**: the radio station runs on the server (a reload resumes at your track; generation stays one track ahead of the listener), and the TV station (`recipes-extras/tv-station`) is back on the ui package.

- 67a8b64: Durable transports: `Transport.reconnect`, early ends as errors, hydrated sessions, SSE heartbeats.

  - **Breaking:** `reconnect` moves from `sessionHttp` / `durableHttp` options to `Transport.reconnect(transport, options?)` (also `pipe(transport, Transport.reconnect(options))`). It takes any `Transport.session` / `Transport.durable`, WebSocket and RPC sources included, and resumes from the last `seq`. It retries only transient errors: a drop (`Client.Disconnected`), a timeout, a transport error, 408 / 429 / 5xx and an SSE `retry:` line, waiting at least the server's `Retry-After` / `retry:`. A 404, 401 or malformed frame ends the stream with that error instead of reconnecting forever. `while` adds the app's own transient errors, typed by the transport; `schedule` and `times` as in `HttpClient.retryTransient`. Default backoff: exponential from 500 ms, capped at 10 s, jittered. A durable `submit` is never retried.
  - **Breaking:** a session stream that completes, or a durable run's stream that completes before its terminal, now fails with `Client.Disconnected` instead of completing quietly. The `open` / `resume` atom shows the failure and `ended(…, "disconnected")` runs.
  - **Breaking:** `Transport.Durable` carries `submit`; `start` is `submit`, then `resume(streamId, 0)`.
  - `Atoms.session` / `sessionThread`: `open({ streamId, after })` follows a stream from a position (a bare id still means from the start). `sessionThread({ initial })` starts from a thread loaded elsewhere; it sets the state only.
  - `SseEncoding.heartbeat(interval)` interleaves SSE comments so proxies don't close an idle stream.
  - `Client.resumable`'s `schedule` is optional: without one, an early end fails with `Disconnected` and nothing is retried.
  - The `effect` peer range is `>=4.1.0 <5.0.0` (`HttpClient.isTransientError`).

## 0.19.1

### Patch Changes

- 7831603: Export the schema values behind `UserLocation`, `WebSearchFilters`, `WireUsage`, `WebReadToolArgs`, `WebSearchToolArgs`, the `RunView` blocks and the ai-sdk message parts. The published `.d.mts` already declared them, but the `.mjs` did not export them, so imports type-checked and then failed at runtime (#232).

## 0.19.0

### Minor Changes

- 13dc342: Tool output redesign: tools return typed values, including images and files.

  - A tool's `run` returns an `Effect` or a `Stream` (no `emit`): each stream element is a typed `ToolEvent.Partial` as soon as it is produced, and the last is also the result. `Tool.make` requires `run` and `outputSchema`, whose encoded side must be JSON; `Content.Value` is the explicit "anything" (text, JSON, `Content.Image` / `Content.File`, or an array of JSON and media). `Tool.declare` builds a tool without `run`, model-visible and handled by the loop (a signal, or a call answered elsewhere); `Tool.withRun` turns it into a `Tool`. `Toolkit.split(toolkit, turn)` sorts a turn's calls into `run`, `declared` (decoded, typed per tool for an exhaustive `Match`) and `invalid`; `Toolkit.complete` answers a call with a value typed by `outputSchema`.
  - Errors listed in a tool's `failureSchema` reach the model as typed values; any other error fails `Toolkit.run`'s stream. Calls that never ran fail with `InputInvalid`, `OutputInvalid` or `UnknownTool`. `Toolkit.describeFailures` maps undeclared errors to `ToolFailed`, or keeps them fatal when `describe` returns `undefined`.
  - History holds typed parts: `ToolCallOutput.output` is `input_text | input_json | input_image | input_file` plus `isError`. `Toolkit.output` encodes an outcome with the tool's schemas, `Toolkit.decode` reads it back. Each provider serializes once: native media parts on Responses and Anthropic (`is_error` on Anthropic), an object in Gemini's `functionResponse` with media in `parts`, and `AiError.Unsupported` for media on text-only tool messages (Chat Completions, Mistral, OpenAI Realtime). MCP images, audio and resources arrive as media.
  - `Toolkit.next(toolkit, state, turn)` replaces `continueWithResults(appendToolResults(...))`; `continueWith` and `appendResults` remain as its halves. `Tool.declare` replaces `Tool.signal` / `Tool.interaction`. Removed: `ToolResult`, `Tool.execute`, `Toolkit.collectResults`, `ToolEvent.Progress` / `ApprovalRequested`.
  - `Approval` is renamed `ToolDecision` (`Approval.decisions` is `ToolDecision.make`): answers are any decision about a waiting tool call, not only approval. `ToolDecision.make` defines the possible answers and groups waiting calls (`resolve`: `answered` for an exhaustive `Match`, groups per tag, and `invalid` for answers it doesn't take or conflicting ones); `ToolDecision.closesWith` marks an answer that ends the call with its error; `ToolDecision.byTool` gives each tool its own answers. `ToolDecision.Default` and `ToolDecision.Denied` cover the common case. Decisions stay app code: a gated tool only declares its closings in `failureSchema` (or `Tool.withFailures`), and `Toolkit.close(toolkit, "tool", call, error)` builds the outcome. `fromMap` and the decision helpers are removed. `HistoryCheck.cancelAllPending` returns `Cancelled` outputs ready to append.
  - `@effect-uai/ui` protocol v2: `tool-partial` and `tool-result { result: Success | Failure }`, typed per tool by the contract (failures from each tool's `failureSchema` and core's errors). `Projection.toRunEvents({ contract })` encodes (contract required), `Content.Value` travels as typed parts so JSON can't pass for media, `Input` answers carry typed decisions.
  - `Loop.loop` and `onTurnComplete` infer a body's outer Effect error separately from its stream's.

  See the 0.19 migration page.

- 20b58b6: New package `@effect-uai/ui`: stream an agent's runs to a browser and turn them into state any framework can render.

  - `RunEvent`: the wire protocol. Every event a run produces (lifecycle with exactly one terminal, steps, text, refusal and reasoning deltas, citations, images, structured objects, tool calls and results, usage, persisted `data`, transient `live`, and the `input-accepted` echo of a queueing server), wrapped in `Envelope { streamId, seq, runId?, event }`. Branded `StreamId`, `RunId`, `InputId`. `EnvelopeJson` carries image bytes over JSON.
  - `Input`: what a client sends, with a client-generated id for optimistic UI. Preset: `submit` (core user messages) and `resolve` (approvals); `Input.make(DataSchema)` adds typed app `data`.
  - `UiContract`: types shared by server and client, from Schemas only (`make({ tools, objects, data, live, metadata })`). The wire stays JSON; the client decodes each envelope once, so a tool block narrowed by name has its tool's input and output types. `Envelope`, `RunView` and `Thread` schemas encode typed state back; `data`, `live`, `metadata` are typed server constructors.
  - `Projection`: an effect-uai loop as `RunEvent`s (`toRunEvents`). `providerData` never leaves the server.
  - `Run`: server operators, one job each: `start`, `complete` (one terminal last), `stopWhen`, `failed`, `sequence` (per-stream `seq`), `coalesce` (merge deltas).
  - `SseEncoding`: envelopes as SSE on Effect's `Sse` (`id` = seq, `event` = type), `responseHeaders`, and `lastEventId` for reconnects.
  - `RunView`: one run as plain data, folded with `initial` + `step`: ordered blocks in core's shapes, tool calls with status, a typed `partial` while they stream and a typed `outcome` (`Success | Failure`) once they settle, objects (`partial` while streaming, `value` once done), `live` values, summed usage. Idempotent on `seq`, so replays are safe.
  - `Thread`: an optional chat fold over `RunView` (`Thread.make({ toUser, settle, decodeInput })`, or the preset). Inputs sent during a run wait in `pending` until a `run-started` lists them. A call approved after its run was interrupted updates the card it was asked from (`RunView.applyToolUpdate`; `updateTool` in a custom fold).
  - `Client`: `sse`, `ndjson`, and `resumable` (reconnect from the last `seq` on a `Schedule`).
  - `Transport`: per run `direct`, `durable`, `local`; per session `session`. `durableHttp` / `sessionHttp` read SSE and reconnect. Any source is a transport: `{ start: (input, state) => stream }`.
  - `Atoms`: state on `effect/reactivity`. `make` / `thread` for per-run transports, `session` / `sessionThread` for sessions; `contract` types the state. The runtime provides `SecureRandom` for input ids.

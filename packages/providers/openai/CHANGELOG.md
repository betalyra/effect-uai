# @effect-uai/openai

## 0.20.0

### Patch Changes

- Updated dependencies [67a8b64]
- Updated dependencies [fd63ddc]
  - @effect-uai/responses@0.20.0

## 0.19.1

### Patch Changes

- Updated dependencies [7831603]
  - @effect-uai/responses@0.19.1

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

### Patch Changes

- Updated dependencies [13dc342]
  - @effect-uai/responses@0.19.0

## 0.18.0

### Minor Changes

- cea6f3d: Realtime transcription and synthesis streams now fail when they should, instead of ending as if they had finished.

  - A dropped connection (any close other than 1000, 1001 or 1005) fails the stream with `AiError`. Before, the transcript or audio simply ended, so a caller could not tell a finished stream from a broken one, and retry or fallback never ran.
  - An error in the input stream (the audio for transcription, the text for synthesis) fails the output stream with that error. Before, it was swallowed and the session ran on until the server closed it.

  Both match the declared `AiError | E` error type. A clean server close still ends the stream normally.

  `MistralRealtimeTranscriber`'s config gains an optional `webSocket` to build the socket yourself, for a proxy or an in-memory transport. The default still attaches the bearer token through the `ws` package.

### Patch Changes

- @effect-uai/responses@0.18.0

## 0.17.0

### Patch Changes

- @effect-uai/responses@0.17.0

## 0.16.0

### Minor Changes

- c3fbf04: Add `@effect-uai/openai/OpenAIRealtimeSession`, the first `RealtimeSession` provider.

  `layer({ apiKey, baseUrl?, region?, headers?, webSocket? })` registers the typed `OpenAIRealtimeSession` tag and the generic `RealtimeSession` tag over one WebSocket on `wss://api.openai.com/v1/realtime?model=`. No `RealtimeVideoInput` marker: OpenAI Realtime takes still images as conversation items but has no video input, so `sendVideoFrame` against this layer alone is a compile error rather than a runtime failure.

  - `open` connects, waits for `session.created`, sends `session.update` and waits for `session.updated` before it succeeds, so a session that the server rejects fails at wiring time rather than as a stream that dies a moment later. Closing the scope closes the socket, and `send` afterwards fails `Unavailable`.
  - A close never synthesizes a `ResponseDone`. A close while a response is generating ends the stream with `IncompleteTurn`; a close at or past the expiry the server announced at connect ends it with `SessionExpired`, so a caller can tell "open a new session" from "we are done here"; any other clean close simply ends it.
  - Barge-in surfaces as `SpeechStarted` then `Interrupted`, before the cancelled `ResponseDone`, and unanswered calls of that response arrive as `ToolCallCancelled`. `PlaybackPosition` truncates the assistant item at what the listener actually heard. That item outlives its response on purpose: the model generates far faster than real time, so a position usually arrives for an answer the server already finished, and forgetting the item at `response.done` would drop the truncate that matters most.
  - Answering a tool resumes generation, but only one response may be active at a time, so a result that lands while the model is already speaking waits for that response to finish before its turn is asked for. A slow tool routinely answers after the user has spoken again, and without the wait the result would sit unread in the conversation. A typed `Text` sent mid response waits the same way, instead of drawing a server error.
  - A tool call is named from the item that announced it, since the arguments frame carries no name. Answering with a `ToolResult` writes the `function_call_output` and asks for the follow-up turn, so the caller never sends `response.create`. A result for a call this session never made fails `InvalidRequest`.
  - `OpenAIRealtimeRequest` narrows `model` to `gpt-realtime-2.1` and friends and adds the provider-shaped knobs: `turnDetectionConfig` (server or semantic VAD), `noiseReduction`, `truncation`, `reasoningEffort`, `maxOutputTokens`, `speed`, `outputModalities` (`"audio"` or `"text"`, one of the two) and `transcriptionModel`. `resume` is a Gemini handle and this wire has none, so a request carrying one fails `Unsupported` instead of opening a session the caller thinks it resumed. `baseUrl`, `headers` and `webSocket` are what make a compatible gateway or a proxied socket reachable, and a query already on `baseUrl` survives onto the socket URL, which is what a gateway pinning an API version there needs.

  In `@effect-uai/core`, two supporting pieces: `@effect-uai/core/WebSocketSession` is one JSON-over-WebSocket session (connect, decoded frames off a queue, write frames back) with `SocketError` mapped to `AiError`, and `@effect-uai/core/testing/FakeWebSocket` is an in-memory socket for testing adapters without a server, where the scripted server is a forked fiber and `reply` is a real Effect. The seven older stream-shaped adapters still carry their own copies of the connect logic.

  The mapped error carries a redacted description rather than the socket error itself. A wire that authenticates with a key in the query string, plus a runtime that names the socket URL in its open failure (Bun does), would otherwise print that key wherever a cause is printed. Reading the failure text off the event rather than off an `Error` also means a rejected upgrade is recognised as `AuthFailed` on the runtimes that report the status at all.

### Patch Changes

- c3fbf04: Fix `OpenAIRealtimeTranscriber` for the GA Realtime wire and move off the deprecated transcription models.

  The adapter still sent the `OpenAI-Beta: realtime=v1` upgrade header, which OpenAI shut down on 2026-05-12, and the beta `transcription_session.update` frame. The upgrade now carries only `Authorization`, the session is configured with `session.update { type: "transcription", audio.input.{format, transcription, turn_detection} }`, and the server acks are read under their GA names (`session.created` / `session.updated`). Transcript, VAD and error events are unchanged.

  `vadEvents` now maps to the GA `audio.input.turn_detection` field and stays on unless you pass `false`. Server VAD is what commits a turn, and only a committed turn yields a `final` transcript, so a session without it emits partials forever. Models that transcribe continuously rather than segmenting reject the field and need `vadEvents: false`.

  `OpenAITranscribeModel` gains `gpt-transcribe`, `gpt-live-transcribe` and `gpt-realtime-whisper`. `gpt-4o-transcribe`, `gpt-4o-mini-transcribe` and `whisper-1` stay in the union but are deprecated by OpenAI (shutdown 2027-02-26).

  **Migration.** No code changes are required for the wire fix. Swap model ids before the shutdown date: `gpt-4o-transcribe` / `gpt-4o-mini-transcribe` become `gpt-transcribe` for `transcribe` and `gpt-live-transcribe` for `streamTranscriptionFrom`. `whisper-1` remains the only model that returns `wordTimestamps`; there is no replacement for that path yet. The recipes `basic-transcription` and `streaming-transcription` default to the new ids.

- @effect-uai/responses@0.16.0

## 0.15.0

### Patch Changes

- @effect-uai/responses@0.15.0

## 0.14.0

### Minor Changes

- dd5d61a: New `ImageGenerator` capability (additive). A prompt goes in, images come out,
  and the same call runs on any provider whose Layer you swap in.

  - **`@effect-uai/core/ImageGenerator`**: the generic `ImageGenerator` tag plus
    `generate`, `edit`, and `streamGeneration` helpers. A request is
    `{ prompt, model, aspectRatio?, resolution?, n? }`; `edit` adds the reference
    `images` it conditions on. A response is
    `{ images: [{ image, watermark? }], usage }`, where `image` is the same
    `ImageSource` you pass into a multimodal language model, so a generated image
    feeds the next turn with no conversion.
  - Size is a shape plus a tier (`aspectRatio` + `resolution`), not pixels:
    pixel pairs do not port between providers. Adapters whose wire wants exact
    dimensions derive them; exact pixels stay available on the provider-typed
    request.
  - **`ImageStreaming`**: capability marker gating `streamGeneration`. A provider
    without a partial-image wire does not register it, so previewing against that
    Layer is a compile-time error.
  - **`AspectRatio`** joins `@effect-uai/core/Media` alongside `Watermark`, which
    moved there from `Music` (re-exported unchanged) now that image results carry
    one too. `ImageResolution` and `GeneratedImage` are in
    `@effect-uai/core/Image`.

  - **`@effect-uai/openai/OpenAIImageGenerator`**: the first provider, on the
    Images API with `gpt-image-2`. Registers the typed tag, the generic one, and
    `ImageStreaming`. The typed request adds exact `size`, `quality`,
    `background`, `outputFormat`, `outputCompression`, `moderation`, and a `mask`
    for inpainting. `baseUrl` and `region` work as on the other OpenAI adapters,
    so the same Layer reaches an OpenAI-compatible gateway.
  - Ratio and tier become `"WxH"` in the adapter. A ratio the arithmetic cannot
    consume fails `InvalidRequest`; setting `size` alongside `aspectRatio` or
    `resolution` warns rather than dropping the shape silently. Range and
    per-model limits are not checked client-side: the request goes out and the
    endpoint's error is translated. Moderation blocks become `ContentFiltered`,
    an empty response `GenerationFailed`.

  See [image generation](https://effect-uai.betalyra.com/image-generation/).

### Patch Changes

- c49ff25: Fix multipart uploads hanging forever under `NodeHttpClient.layerUndici`.

  `HttpClientRequest.bodyFormData` keeps the `FormData` object, and the Undici
  client passes it straight to `dispatcher.request`, which cannot serialise it:
  the request is never sent, and the effect waits with no error and no timeout.
  The `node:http` and fetch clients encode first, so only Undici was affected,
  which made JSON endpoints work while every multipart one on the same provider
  hung. This hit OpenAI image edits and transcription, ElevenLabs
  speech-to-text, and Mistral transcription.

  New `@effect-uai/core/Multipart` exports `bodyMultipart`, which encodes the
  form to bytes and sets the boundary content-type, so the request works on
  every client. All four call sites use it.

- Updated dependencies [a7e3bc6]
  - @effect-uai/responses@0.14.0

## 0.13.0

### Patch Changes

- @effect-uai/responses@0.13.0

## 0.12.1

### Patch Changes

- @effect-uai/responses@0.12.1

## 0.12.0

### Minor Changes

- a739370: `@effect-uai/openai` now re-exports the OpenAI surfaces of
  `@effect-uai/responses`, so one install covers the whole OpenAI stack:
  Responses language models, embeddings, deep research, and speech.

  New subpaths (and matching namespaces on the package root):
  `@effect-uai/openai/Responses`, `@effect-uai/openai/OpenAIEmbedding`,
  `@effect-uai/openai/OpenAIDeepResearch`, `@effect-uai/openai/ResponsesTools`.
  `@effect-uai/responses` is now a dependency of `@effect-uai/openai`.

  `@effect-uai/responses` stays a standalone install for protocol-only use (any
  endpoint speaking the Responses API, including gateways), and gains a
  `./ResponsesTools` subpath export for its built-in tool helpers.

### Patch Changes

- Updated dependencies [a739370]
- Updated dependencies [bd55235]
  - @effect-uai/responses@0.12.0

## 0.11.0

## 0.10.0

## 0.9.0

## 0.8.0

### Minor Changes

- 842d92b: 0.8 adds web search. A new `WebSearch` capability lands in core: a generic
  service for "search the live web" that providers register against, a free
  `search` helper, and a `webSearchTool` you hand to the agent loop so the
  model can ground its answers in current results. Three search providers
  debut behind it (`@effect-uai/perplexity`, `@effect-uai/exa`,
  `@effect-uai/tavily`), and two recipes show the patterns end to end:
  [grounded answer](https://effect-uai.betalyra.com/recipes/grounded-answer/)
  (search, read, cite) and
  [deep research](https://effect-uai.betalyra.com/recipes/deep-research/)
  (plan, fan out parallel sub-agents, synthesize a cited report).

  Like the request shape on every other capability, `CommonSearchRequest`
  is the cross-provider intersection (`query`, `maxResults`, `recency`,
  date range, `includeDomains` / `excludeDomains`, `country`, `language`);
  each provider maps what it supports and `warnDropped`s the rest instead
  of silently changing your query. Cost reporting is deliberately left off
  `SearchResponse` for now, deferred to a unified usage-tracking pass.

  **Purely additive. No migration needed.** Bump dependencies, run
  typecheck, done. The new surface is in
  [Migrating to 0.8](https://effect-uai.betalyra.com/migrations/v0-8/).

  Every package outside core and the three new search providers
  (`@effect-uai/responses`, `@effect-uai/anthropic`, `@effect-uai/google`,
  `@effect-uai/jina`, `@effect-uai/openai`, `@effect-uai/elevenlabs`,
  `@effect-uai/inworld`, `@effect-uai/microsandbox`, `@effect-uai/deno`)
  has no functional changes this release; they bump for lockstep versioning
  only.

## 0.7.0

### Minor Changes

- 602bfa9: 0.7 is a capability-honesty pass across every audio and embedding
  surface. The unifying rule: where a provider cannot honor a request, the
  call now fails with `AiError.Unsupported` (load-bearing gaps) or emits a
  structured `warnDropped` (best-effort hints), instead of silently
  substituting a different result. Alongside that, `Duration` replaces raw
  `durationSeconds` everywhere audio carries a length, the `MusicGenerator`
  surface is reshaped, an ElevenLabs music provider lands, and Gemini
  `toolChoice` is now mapped.

  Most of it is mechanical (find-and-replace renames plus a
  `Duration.seconds(n)` wrap). The parts that need judgement are the
  removed `GeminiTranscriber` (use OpenAI / ElevenLabs / Inworld instead)
  and the requests that now error where they previously degraded silently.
  The full before/after diffs and the recommended order live in
  [Migrating to 0.7](https://effect-uai.betalyra.com/migrations/v0-7/).

  `@effect-uai/anthropic`, `@effect-uai/microsandbox`, and
  `@effect-uai/deno` have no functional changes this release; they bump for
  lockstep versioning only.

- 602bfa9: - **`OpenAITranscriber`**: `diarization` is narrowed off
  `OpenAITranscribeRequest` (OpenAI has no diarization). The proactive
  per-model `wordTimestamps` guard is removed: a non-`whisper-1` model now
  surfaces the provider's wire 400 rather than a pre-send `Unsupported`.
  `prompt` maps to the OpenAI prompt field; `biasingTerms` `warnDropped`.
  - **`OpenAISynthesizer`**: `pronunciations` now fail `AiError.Unsupported`
    (OpenAI has no phoneme field); `languageCode` now `warnDropped` (OpenAI
    auto-detects).
  - **Embeddings (generic path)**: a non-`float32` `encoding` now fails
    `Unsupported` instead of returning a mislabeled float32 vector; image
    input now fails `Unsupported` (was `InvalidRequest`); `task` now
    `warnDropped`.

  See [Migrating to 0.7](https://effect-uai.betalyra.com/migrations/v0-7/).

## 0.6.0

### Minor Changes

- a332f0a: 0.6 bundles one large-but-mechanical naming sweep with a set of
  additive features. The breaking part is source-level only — **the wire
  format is unchanged** (`function_call` / `function_call_output` still
  go out on the wire, so no provider payloads change). Almost every
  rewrite is find-and-replace; the full before/after diffs and the
  recommended order live in [Migrating to 0.6](https://effect-uai.betalyra.com/migrations/v0-6/).

  ### Breaking: "function call" → "tool call" terminology

  Every public name that said "function call" now says "tool call":
  - `Item` → `HistoryItem`; `FunctionCall` → `ToolCall`;
    `FunctionCallOutput` → `ToolCallOutput`.
  - `Items.functionCallOutput` → `Items.toolCallOutput`;
    `Items.isFunctionCall` → `Items.isToolCall`;
    `Items.isFunctionCallOutput` → `Items.isToolCallOutput`.
  - `Turn.functionCalls` → `Turn.getToolCalls`.

  ### Breaking: module renames
  - `@effect-uai/core/Outcome` → `@effect-uai/core/ToolResult`. Also
    `ToolResult.Value` → `ToolResult.Ok`, `isValue` → `isOk`,
    `rejected(...)` → `failed(...)`, `toFunctionCallOutput` →
    `toToolCallOutput`.
  - `@effect-uai/core/Resolvers` → `@effect-uai/core/Approval`. Also
    `fromApprovalMap` → `fromMap`, `fromVerdictQueue` → `fromQueue`,
    `ToolCallDecision` → `ApprovalDecision`, and the queue helper's
    `announce` field → `approvalRequests`.

  ### Breaking: Turn / Toolkit / Tool / ToolEvent renames
  - `Turn.appendTurn` → `Turn.appendToHistory`.
  - `Turn.toStructured` → `Turn.decodeStructured`.
  - `Toolkit.executeAll` → `Toolkit.run`.
  - `Toolkit.continueWith` → `Toolkit.continueWithResults`.
  - `Toolkit.make(...)` + `Toolkit.toDescriptors(kit)` → just
    `Tool.toDescriptors([...])`. The homogeneous-toolkit wrapper is gone.
  - `Tool.AnyKindTool` → `Tool.AnyTool`.
  - `ToolEvent.Intermediate` → `ToolEvent.Progress`;
    `isIntermediate` → `isProgress`.

  ### Breaking: Loop helper trim
  - `Loop.loopFrom(...)` → `Loop.loopOver(...)`.
  - `Loop.Event<A, S>` → `Loop.Step<A, S>`.
  - `return stop` → `return stop()`.
  - `Loop.stopWith(state)` → `Loop.stop(state)`.
  - `nextAfter` / `stopAfter` / `stopWithAfter` / `stopEvent` /
    `nextAfterFold` are removed — compose with `Stream.concat` instead.
    See the migration doc for one-line replacements.

  ### Additive: new Toolkit / Loop helpers
  - `Toolkit.appendToolResults(state, turn)` — shorthand for the canonical
    `continueWithResults` body that folds tool results into history.
  - `Toolkit.collectResults` — lower-level drain of a `Stream<ToolEvent>`
    to its `ToolResult`s without advancing the loop.

  ### Additive: sandboxes

  A new `Sandbox` capability in `@effect-uai/core/sandbox` for running
  untrusted code, commands, or LLM-generated scripts inside an isolated
  microVM. Two new provider packages ship behind the same
  `SandboxService`:
  - **`@effect-uai/microsandbox`** — local Firecracker microVMs via
    [microsandbox](https://github.com/microsandbox/microsandbox).
  - **`@effect-uai/deno`** — hosted Firecracker microVMs on
    [Deno Deploy](https://docs.deno.com/deploy/).

  Both cover `create` / `exec` / `execStream` / volumes / snapshots /
  network policies / bound secrets / OCI image references. The
  `recipes-extras/sandbox-code-interpreter` recipe shows the "run, fix,
  repeat" pattern.

  ### Additive: new recipes
  - `sleeper-agent` — long-lived background agent waking on scheduled
    triggers.
  - `sandbox-code-interpreter` (in `recipes-extras/`) — agent writes
    Python, sandbox runs it, stderr feeds back into the next turn.

- a332f0a: - `OpenAISynthesizer` implements the new `SpeechSynthesizerService`
  dialogue methods (`synthesizeDialogue`, `streamSynthesizeDialogue`) —
  both fail with `AiError.Unsupported`. The Layer does NOT ship the
  `MultiSpeakerTts` marker; multi-speaker calls fail at compile time.
  - `pronunciations` on `CommonSynthesizeRequest` is silently ignored —
    OpenAI TTS has no phoneme override surface.
  - Add optional `region` field to every `Config` (`OpenAISynthesizer`,
    `OpenAITranscriber`, `realtimeStt`). Typed union `OpenAiRegion = "default" |
"eu" | (string & {})`; resolves to `eu.api.openai.com` for EU-residency
    projects. `baseUrl` continues to win when set; unknown region strings pass
    through as host prefixes (`{region}.api.openai.com/v1`) for forward compat.
    Each package exports a `resolveHost(cfg)` helper. Non-breaking.

## 0.5.2

### Patch Changes

- 1509883: Two related refactors. Both are breaking but mechanical — a one-line
  rewrite per affected call site.

  ### `Retry` is its own module

  `LanguageModel.retry` and `LanguageModel.Retryable` were not
  LanguageModel-specific — the implementation was a generic `AiError`
  combinator. Hoisted out into `@effect-uai/core/Retry`, with two
  carriers so it covers every model surface:
  - `Retry.stream(schedule)` — for `Stream<A, AiError, R>` (`streamTurn`,
    `streamSynthesis`, `streamTranscriptionFrom`).
  - `Retry.effect(schedule)` — for `Effect<A, AiError, R>` (`turn`,
    `embed`, `embedMany`, `synthesize`, `transcribe`).

  Both gate on the `RateLimited | Unavailable | Timeout` subset; other
  `AiError`s propagate unchanged. The namespace deliberately doesn't
  shadow Effect's own `Stream.retry` / `Effect.retry`.

  ```ts
  // Before
  import { retry } from "@effect-uai/core/LanguageModel"
  streamTurn(req).pipe(retry(schedule))

  // After
  import * as Retry from "@effect-uai/core/Retry"
  streamTurn(req).pipe(Retry.stream(schedule))
  embed(req).pipe(Retry.effect(schedule))
  ```

  `Retryable` and `isRetryable` move to the same module.

  ### `turn` is now on `LanguageModelService`

  `turn(request): Effect<Turn, AiError>` is now a method on the service
  alongside `streamTurn`. Providers without a native non-streaming
  endpoint derive it from `streamTurn` via the new
  `LanguageModel.turnFromStream(streamTurn)` helper; providers with a
  native complete endpoint can override.

  The top-level `LanguageModel.turn(request)` helper is unchanged at
  call sites — it now delegates to the service method instead of
  draining `streamTurn` inline.

  Hand-rolled `LanguageModelService` values (most commonly in tests)
  must now supply a `turn` field. Use `turnFromStream`:

  ```ts
  // Before
  const service: LanguageModelService = {
    streamTurn: () => Stream.fromIterable([...]),
  }

  // After
  import { turnFromStream } from "@effect-uai/core/LanguageModel"
  const streamTurn: LanguageModelService["streamTurn"] = () => Stream.fromIterable([...])
  const service: LanguageModelService = { streamTurn, turn: turnFromStream(streamTurn) }
  ```

## 0.5.1

### Patch Changes

- 4d83b13: The bare `effect-uai` name-squat package now ships in lockstep with
  every `@effect-uai/*` scoped package via changesets' `fixed` group —
  no more drift between the placeholder and the real packages. No
  functional changes in this release; the package remains a name
  reservation, install [`@effect-uai/core`](https://www.npmjs.com/package/@effect-uai/core)
  and the provider packages.

## 0.5.0

### Patch Changes

- Updated dependencies for `@effect-uai/core@0.5.0` — see core changelog.
  No source changes; speech-only package.

## 0.4.0

### Minor Changes

- 70c8522: Add STT and TTS

## 0.4.0

### Minor Changes

- Initial release. OpenAI speech provider package, separate from the
  Responses API package (`@effect-uai/responses`).
- `@effect-uai/openai/OpenAISynthesizer` — TTS layer for the generic
  `SpeechSynthesizer` service. Sync `synthesize` only; OpenAI does not
  accept incremental text input.
- `@effect-uai/openai/OpenAITranscriber` — STT layer for the generic
  `Transcriber` service. Supports `gpt-4o-transcribe` (fast, text-only)
  and `whisper-1` (word timestamps via `wordTimestamps: true`).
- `@effect-uai/openai/OpenAIRealtimeTranscriber` — live STT over the
  OpenAI Realtime WebSocket. Registers the `SttStreaming` marker and
  exposes `streamTranscriptionFrom` for mic-to-transcript pipelines
  (24 kHz pcm16 input, partial + final transcript events).

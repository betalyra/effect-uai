<p align="center">
  <img src="webpage/src/assets/effect-uai-logo-bg.png" alt="effect-uai" width="500" />
</p>

[![npm](https://img.shields.io/npm/v/@effect-uai/core?label=%40effect-uai%2Fcore)](https://www.npmjs.com/package/@effect-uai/core)
[![CI](https://github.com/betalyra/effect-uai/actions/workflows/ci.yml/badge.svg)](https://github.com/betalyra/effect-uai/actions/workflows/ci.yml)
[![License](https://img.shields.io/npm/l/@effect-uai/core)](./LICENSE)
[![types](https://img.shields.io/npm/types/@effect-uai/core)](https://www.npmjs.com/package/@effect-uai/core)
[![status](https://img.shields.io/badge/status-experimental-orange)](#status)
[![Discord](https://img.shields.io/badge/Discord-join-5865F2?logo=discord&logoColor=white)](https://discord.gg/ebtwHGcyXR)

> **_Uai_** \\ wai \\. Mineiro Portuguese, all-purpose interjection.

**Low-level primitives for building AI agents with [Effect](https://effect.website).**

effect-uai is not a framework. There's no runtime to learn, no
orchestrator to override, no graph to fight. You get typed streaming
primitives (one turn, one tool call) and compose the loop yourself.

OpenAI Responses, Anthropic, Gemini, Mistral, and any OpenAI-compatible
gateway normalize to one `TurnEvent` union. State is yours. The loop is yours.

<p align="center">
  <a href="https://effect-uai.com/intro/?play=1&ref=readme">
    <img src="https://effect-uai.com/media/intro/poster.webp" alt="Intro to effect-uai (video, 47 min)" width="640" />
  </a>
  <br />
  <a href="https://effect-uai.com/intro/?play=1&ref=readme">&#9654; Watch the 47 minute intro</a>
</p>

## Status

While we're in `0.x`, minor releases may include breaking changes.
Each one ships with a [migration guide](https://effect-uai.com/migrations/)
written in operator form ("if you see X, write Y"), so pointing Claude
Code at the page makes upgrades mechanical.

## Why effect-uai

Most agent libraries decide how your loop works: state shape, retry
policy, tool dispatch, cancellation. When you need something they
didn't plan for (approval gates, mid-stream cancel, fallback,
auto-compaction), you fight the framework.

effect-uai owns the wire (HTTP, SSE, event normalization, validation).
You own the policy. They meet at a `Stream<TurnEvent>` and a plain
state record.

## Features

- **Explicit control.** No black-box magic. You stay in full control of your agent loop.
- **Built on Effect.** Retries, streams, concurrency, errors: handled by Effect, not reinvented.
- **Composable primitives.** Small building blocks you assemble into your own agentic loops.
- **Recipes for the hard parts.** Copy-paste solutions for model council, auto-compaction, pause and resume, and more.
- **Streaming first.** Everything's a stream you can transform, filter, and collect when ready.
- **Typed errors.** Match `RateLimited`, `Unavailable`, or `Timeout` directly. No string parsing.
- **Carry your own state.** History, budget, scratchpad. Track whatever your agent needs. It's just a value.

## Quick taste

The canonical agent loop: stream a turn, run any tools the model
asks for, append the outputs, continue until it stops.

```ts
export const conversation = loop(initial, (state) =>
  Effect.gen(function* () {
    const oai = yield* Responses // swap for Anthropic / Gemini any turn
    return oai
      .streamTurn({ history: state.history, model, tools: toolkit }) // stream text, reasoning, tool events
      .pipe(
        onTurnComplete((turn) => {
          const calls = Turn.getToolCalls(turn) // approve, deny, audit, batch (it's your code)
          if (calls.length === 0) return stop() // stop on a final answer, a budget, your call
          return Toolkit.run(toolkit, calls).pipe(
            // run typed Effect tools
            Toolkit.next(toolkit, state, turn), // fold results back into your state
          )
        }),
      )
  }),
)
```

For tools, approvals, multi-turn loops, sandboxes, and cross-provider
fallback, see the [docs](#docs--learn) or the
[recipes](#repo-layout).

## Packages

| Package                                                                 | What it is                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@effect-uai/core`](./packages/core)                                   | The primitives: `Loop`, `LanguageModel`, `Tool`, `Toolkit`, `Items`, `Turn`, `Transcriber`, `SpeechSynthesizer`, `RealtimeSession`, `EmbeddingModel`, `Reranker`, `DecisionModel`, `Chunker`, `Tokenizer`, `MusicGenerator`, `ImageGenerator`, `VideoGenerator`, `WebSearch`, `WebRead`, `Browser`, `Sandbox`, `DeepResearch`, `Messenger`. No provider deps. |
| [`@effect-uai/retrieval`](./packages/retrieval)                         | Retrieval-pipeline utilities: text chunking with provenance offsets, reciprocal rank fusion, and a Hugging Face tokenizer layer.                                                                                                                                                                                                                              |
| [`@effect-uai/responses`](./packages/providers/responses)               | OpenAI Responses provider. Implements `LanguageModel` over OpenAI's `/v1/responses` endpoint.                                                                                                                                                                                                                                                                 |
| [`@effect-uai/chat-completions`](./packages/providers/chat-completions) | Reusable `/chat/completions` `LanguageModel` base. Point it at any compatible gateway: OpenRouter, Requesty, Groq, Together, self-hosted.                                                                                                                                                                                                                     |
| [`@effect-uai/anthropic`](./packages/providers/anthropic)               | Anthropic Messages provider, including extended thinking.                                                                                                                                                                                                                                                                                                     |
| [`@effect-uai/google`](./packages/providers/google)                     | Google Gemini: language model, embeddings, speech (sync STT + TTS), Gemini Live realtime sessions (voice and camera), Nano Banana image generation, Gemini Omni video generation, Lyria music generation, and decisions.                                                                                                                                      |
| [`@effect-uai/mistral`](./packages/providers/mistral)                   | Mistral: `LanguageModel` (chat) plus Voxtral speech: realtime + batch STT and TTS. One brand for a full STT to LLM to TTS pipeline.                                                                                                                                                                                                                           |
| [`@effect-uai/openai`](./packages/providers/openai)                     | OpenAI brand package: Responses language models, embeddings, deep research, image generation (`gpt-image-2`, with partial-image streaming), speech (`Transcriber` sync + realtime WS, `Synthesizer` sync + chunked HTTP), and OpenAI Realtime speech-to-speech sessions.                                                                                      |
| [`@effect-uai/fal`](./packages/providers/fal)                           | Fal image and video generation: FLUX, Seedream, Qwen Image, Muse, MiniMax H3, Seedance, Veo, Kling and the open-weights field behind one key. The model id is an endpoint path.                                                                                                                                                                               |
| [`@effect-uai/elevenlabs`](./packages/providers/elevenlabs)             | ElevenLabs: Scribe v2 Realtime STT, Flash v2.5 TTS with incremental-text-in WS, and music generation.                                                                                                                                                                                                                                                         |
| [`@effect-uai/inworld`](./packages/providers/inworld)                   | Inworld speech: first-party STT/TTS plus router-style passthroughs (AssemblyAI / Soniox / Groq Whisper).                                                                                                                                                                                                                                                      |
| [`@effect-uai/jina`](./packages/providers/jina)                         | Jina embeddings (dense, sparse ELSER, multivector ColBERT-style), reranking (text + image), and web read.                                                                                                                                                                                                                                                     |
| [`@effect-uai/typesafe-ai`](./packages/providers/typesafe-ai)           | TypeSafe AI Jev `DecisionModel`: typed classify, rate and probability questions about one input, answered with probabilities in one call.                                                                                                                                                                                                                     |
| [`@effect-uai/perplexity`](./packages/providers/perplexity)             | Perplexity web search: fast, current-events snippets for grounding an LLM.                                                                                                                                                                                                                                                                                    |
| [`@effect-uai/exa`](./packages/providers/exa)                           | Exa: neural / semantic web search ranked by relevance score, plus web read.                                                                                                                                                                                                                                                                                   |
| [`@effect-uai/tavily`](./packages/providers/tavily)                     | Tavily: web search with search-depth control, plus web read.                                                                                                                                                                                                                                                                                                  |
| [`@effect-uai/firecrawl`](./packages/providers/firecrawl)               | Firecrawl web read: fetch a URL and get back clean, LLM-ready markdown.                                                                                                                                                                                                                                                                                       |
| [`@effect-uai/browser`](./packages/providers/browser)                   | Generic Chrome DevTools Protocol browser provider. Drive a real page as a tool.                                                                                                                                                                                                                                                                               |
| [`@effect-uai/mcp`](./packages/providers/mcp)                           | Model Context Protocol client. Any MCP server's tools become an ordinary `Toolkit`.                                                                                                                                                                                                                                                                           |
| [`@effect-uai/microsandbox`](./packages/providers/microsandbox)         | Local Firecracker microVM sandboxes via [microsandbox](https://github.com/microsandbox/microsandbox). Run untrusted code in isolation.                                                                                                                                                                                                                        |
| [`@effect-uai/openshell`](./packages/providers/openshell)               | Policy-enforced sandboxes on your own [NVIDIA OpenShell](https://docs.nvidia.com/openshell/latest/) gateway. Deny-by-default network, gateway-held credentials, GPUs.                                                                                                                                                                                         |
| [`@effect-uai/docker`](./packages/providers/docker)                     | [Docker Sandboxes](https://docs.docker.com/sandboxes/) on your machine (`sbx`) or in Docker Cloud, behind the same code. Experimental, like the Docker API it uses.                                                                                                                                                                                           |
| [`@effect-uai/telegram`](./packages/providers/telegram)                 | Telegram `Messenger`: your agent as a bot over the Bot API. DMs, group mentions and commands in, streamed HTML replies, media and reactions out. Long-polling, no SDK.                                                                                                                                                                                        |
| [`@effect-uai/discord`](./packages/providers/discord)                   | Discord `Messenger`: one gateway websocket plus the v10 REST API. DMs, mentions, threads and buttons in, streamed markdown replies, media and reactions out. No discord.js.                                                                                                                                                                                   |
| [`@effect-uai/slack`](./packages/providers/slack)                       | Slack `Messenger`: Socket Mode plus the Web API. Mentions, DMs, slash commands and buttons in, streamed markdown replies in a thread, files and reactions out. No Bolt.                                                                                                                                                                                       |
| [`@effect-uai/ui`](./packages/ui)                                       | Agentic UI: a resumable run-event protocol, projection from your loop, and client folds and Effect atoms that turn it into typed state for any framework (React, Effect UI, FoldKit, plain DOM).                                                                                                                                                              |
| [`@effect-uai/ai-sdk`](./packages/compat/ai-sdk)                        | Vercel AI SDK compatibility: render a `TurnEvent` stream as a `useChat` UI Message Stream.                                                                                                                                                                                                                                                                    |

Each provider is its own package - edge / browser builds only pull in
what you actually use.

## Repo layout

```
.
├── packages/
│   ├── core/                  # @effect-uai/core - primitives, no provider deps
│   ├── ui/                    # @effect-uai/ui - agentic UI protocol, folds, atoms
│   ├── retrieval/             # @effect-uai/retrieval - chunking, rank fusion, tokenizer
│   ├── compat/
│   │   └── ai-sdk/            # @effect-uai/ai-sdk - Vercel AI SDK UI Message Stream
│   └── providers/
│       ├── responses/         # @effect-uai/responses - OpenAI Responses
│       ├── chat-completions/  # @effect-uai/chat-completions - gateway base
│       ├── anthropic/         # @effect-uai/anthropic
│       ├── google/            # @effect-uai/google - Gemini + speech + Live + images + video + Lyria
│       ├── mistral/           # @effect-uai/mistral - LLM + Voxtral speech (STT/TTS)
│       ├── openai/            # @effect-uai/openai - Responses + embeddings + speech + realtime + images
│       ├── fal/               # @effect-uai/fal - image + video generation
│       ├── elevenlabs/        # @effect-uai/elevenlabs - speech + music
│       ├── inworld/           # @effect-uai/inworld - speech
│       ├── jina/              # @effect-uai/jina - embeddings + rerank + web read
│       ├── typesafe-ai/       # @effect-uai/typesafe-ai - Jev decision model
│       ├── perplexity/        # @effect-uai/perplexity - web search
│       ├── exa/               # @effect-uai/exa - web search + web read
│       ├── tavily/            # @effect-uai/tavily - web search + web read
│       ├── firecrawl/         # @effect-uai/firecrawl - web read
│       ├── browser/           # @effect-uai/browser - CDP browser control
│       ├── mcp/               # @effect-uai/mcp - MCP client
│       ├── microsandbox/      # @effect-uai/microsandbox - local sandboxes
│       ├── openshell/         # @effect-uai/openshell - sandboxes on your OpenShell gateway
│       ├── docker/            # @effect-uai/docker - Docker Sandboxes, local + cloud
│       ├── telegram/          # @effect-uai/telegram - Messenger over the Bot API
│       ├── discord/           # @effect-uai/discord - Messenger over gateway + REST
│       └── slack/             # @effect-uai/slack - Messenger over Socket Mode + Web API
├── recipes/                   # 40+ worked recipes (type-checked, tested) covering
│                              # tools, approvals, fallback, voice, realtime, retrieval, MCP, chat bots, …
├── recipes-extras/            # 3 recipes needing extra infra (agentic-search,
│                              # contextual-retrieval, sandbox-code-interpreter)
├── docs/                      # Source for the docs site (concepts, recipes, providers)
├── webpage/                   # Astro/Starlight site that renders docs/
├── skills/                    # Agent skills that teach a coding agent this library
├── examples/                  # Standalone apps (Next.js, TanStack Start, Effect UI, FoldKit); installed on their own
└── integration-tests/         # Live-system smoke tests; run manually, not part of CI
```

A recipe folder typically contains:

- `recipe.ts` - the building blocks (tools, state, body), reusable in tests
- `app.ts` - provider wiring and rendering, runtime-agnostic
- `run.ts` - the entry point; attaches the platform `HttpClient` for whichever runtime starts it
- `recipe.test.ts` - vitest tests against `MockProvider`
- `README.md` - the page that's mirrored in the docs site

## Docs / learn

Full docs: <https://effect-uai.com>

Prefer video? [Watch the 47 minute intro](https://effect-uai.com/intro/?play=1&ref=readme) first.

Recommended reading order:

1. [One turn is a stream](https://effect-uai.com/start/getting-started/) - the smallest provider-agnostic primitive.
2. [Basic usage](https://effect-uai.com/recipes/basic-usage/) - the core agent harness: state, stream, tools, continuation.
3. [The loop primitive](https://effect-uai.com/language-models/loop/) - what `loop` is, its step type, and `onTurnComplete`.
4. [Items and turns](https://effect-uai.com/language-models/items-and-turns/) - the conversation as a flat list, the assembled turn, the event stream.
5. [Tools and toolkits](https://effect-uai.com/language-models/tools/) - `Tool.make` (an Effect or a Stream, typed outputs and errors), `Tool.declare`, `Toolkit.run` / `Toolkit.next`, `ToolEvent`.
6. [MCP](https://effect-uai.com/language-models/mcp/) - point at an MCP server and its tools become a `Toolkit`.

Then dip into recipes for whatever pattern you need.

## Local development

```bash
pnpm install
pnpm test          # vitest run across all workspaces
pnpm typecheck     # tsc --noEmit
```

To run a recipe end-to-end against a real provider (here any OpenAI-compatible
gateway; each recipe's README lists its flags and keys):

```bash
LLM_API_KEY=... pnpm tsx recipes/basic-usage/run.ts \
  --base-url https://router.requesty.ai/v1 --model moonshotai/kimi-k3 --provider requesty
```

### Nix dev shell (optional)

This repo ships a `flake.nix` that provides a dev shell with the exact
toolchain CI uses - Node 24, the pinned pnpm version (via corepack), and
Deno for running recipes on it. It is **100% optional**: if you already
have Node and pnpm installed, ignore this entirely and use the commands
above.

If you do use [Nix](https://nixos.org/download) with flakes enabled:

```bash
nix develop          # drops you into a shell with node, pnpm and deno
```

The repo also ships an `.envrc`, so with [direnv](https://direnv.net/)
installed the shell loads automatically when you `cd` in - just run
`direnv allow` once. Without direnv the file is inert and ignored.

## Contributing

Development happens on the `dev` branch; `main` tracks the latest release. Base
your branch and pull request on `dev`.

- **Open an issue first** for anything that changes the design: a new core
  primitive, a change to an existing API, a different way of doing something
  the library already does. We'd rather agree on the shape before you write
  the code, so you don't spend time on work we can't adopt as is or would
  have to change substantially.
- **Pull requests are welcome** for bug fixes, docs fixes and small
  improvements, and for additions that follow the existing design: a new
  provider, a capability for an existing service, a recipe. Look at a
  neighbouring package or recipe and match its shape.

Before you open a pull request, run `pnpm typecheck` and `pnpm test`. If it
changes a published package, add a changeset with `pnpm changeset`.

## Contributors

Thanks to everyone who has contributed to effect-uai.

<a href="https://github.com/betalyra/effect-uai/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=betalyra/effect-uai" alt="Contributors" />
</a>

## License

MIT - see [LICENSE](./LICENSE).

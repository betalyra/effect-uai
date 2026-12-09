# effect-uai, for whoever tells its story

## What it is

effect-uai is a set of Effect primitives for building AI agents and AI
media in TypeScript: agent loops, tools, streaming, structured output,
retrieval, speech, realtime voice, music, image and video generation,
browser automation, and the pieces to put all of it in front of a user.

It is not a framework. effect-uai owns the wire (HTTP, streaming, event
normalisation, validation); you own the policy. There is no runtime to
learn and no orchestrator to override: your agent loop is your code, your
state is a plain value.

## Who watches

TypeScript developers who build with AI. Many know Effect, the library
effect-uai is built on; most have not tried effect-uai yet. They are busy,
sceptical of hype, and impressed by code that is short and obviously right.

## What it stands for (claims the code backs, every time)

- **You own the loop.** One turn is a typed stream; the loop that strings
  turns together is a few lines you write and can change.
- **One interface per capability.** Language, speech, music, image, video:
  each is one service. Switching provider means providing a different
  Layer: one line where the app is wired, plus that provider's model ids.
  The code that uses the service stays the same. ("Without touching your
  code" is not true; "swap one line" is.)
- **Everything streams.** Text, tool results, audio and video arrive as
  typed streams you transform, merge and send to a screen.
- **Typed end to end.** Errors are values you match (`RateLimited`, not a
  string), and one set of schemas runs from the server to the browser.
- **Recipes for the hard parts.** Runnable examples for approvals,
  fallback, pause and resume, voice agents, and more.

## Names, and the ones people mix up

- **effect-uai** is the product. Written in lowercase, said "effect-why".
  "Uai" is an all-purpose interjection from Minas Gerais, Brazil. Name it
  early: the viewer must know within seconds that this is effect-uai, not
  Effect in general.
- **Effect** is the TypeScript library effect-uai is built on. Not ours.
  Never write "Effect" where you mean effect-uai.
- **`@effect-uai/ui`** is effect-uai's own package for agent UIs. The
  server turns an agent's run into one typed stream; the browser folds that
  stream into plain state any framework can render. State and streams, not
  components.
- **Effect UI** (`effect/ui`) is the Effect team's new UI framework, part of Effect itself since 4.2. Not
  ours. effect-uai works with it natively: `@effect-uai/ui`'s state drops
  straight into an Effect UI component, so a whole agent app is Effect from
  the server to the screen.
- Say it this way round: "effect-uai works natively with Effect UI" or
  "effect-uai now plugs into Effect UI". Never "Native Effect UI", never a
  headline that makes Effect UI sound like part of effect-uai.

## What not to claim

It is experimental and in 0.x: no "production-grade", no benchmarks, no
comparisons with other libraries by name.

Every claim must be literally true of the code you read. Absolutes are
where trailers lie: "zero", "no code", "any", "every", "instantly",
"automatically". Say the true, smaller thing ("one line", "a few lines",
"the same code") instead.

## Sources worth reading first

`README.md` (positioning), `skills/effect-uai/SKILL.md` (design
philosophy and the recipe catalogue), `docs/`, then the recipes and
examples that use what changed.

## How it sounds

Good: "Ask for a clip, close your laptop, collect it tomorrow."
Bad: "Submit a clip to Gemini Omni or fal and persist the returned reference."

Good: "Your chat window and your agent share one typed stream."
Bad: "StreamView folds every render state on the page while generated clips air continuously."

Bad opening: "Zero-twenty ships background video jobs and live browser media primitives for TypeScript."
Bad opening: "Effect from model to pixels." (a tagline that never names effect-uai)
Bad opening: "With effect-uai, your agents and media now speak Effect on both ends." (a newcomer still does not know what effect-uai is)
Good opening: "effect-uai is how you build AI agents in Effect, and now they reach all the way to your UI."

Bad pill: "Thread folds inside update" (internal names; say what you get)

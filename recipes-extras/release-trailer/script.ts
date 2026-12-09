/**
 * The trailer as data. The director writes a `Script`, every later stage
 * reads one, and `script.json` is one on disk: edit a scene by hand and
 * render again with `--script`.
 */
import { Array as A, Schema } from "effect"

const voice = Schema.String.annotate({
  description:
    "What the narrator says to the viewer over this scene: one sentence, at most 14 words, addressed to 'you'. Empty for no voice.",
})

export const Title = Schema.TaggedStruct("Title", {
  kicker: Schema.String.annotate({
    description:
      "Small label above the headline: the product's name and release, e.g. 'acme-sdk 2.4'.",
  }),
  headline: Schema.String.annotate({
    description: "The release's promise to the viewer, at most 6 words. Never a list of features.",
  }),
  lede: Schema.String.annotate({
    description:
      "One plain line under the headline saying what the product is, for a viewer who has never heard of it, at most 10 words. e.g. 'The TypeScript SDK for payments, typed end to end.'",
  }),
  voice,
})

/**
 * One small graphic beside a feature that explains it, or makes a dry joke
 * about the old way. Optional: a feature without one is fine.
 */
export const Device = Schema.Union([
  Schema.TaggedStruct("Terminal", {
    lines: Schema.Array(Schema.String).annotate({
      description:
        "One to three shell lines typed out, at most 34 characters each, e.g. '$ pnpm add @acme/sdk'.",
    }),
  }),
  Schema.TaggedStruct("Strike", {
    before: Schema.String.annotate({
      description: "The old way, struck through. At most 5 words.",
    }),
    after: Schema.String.annotate({ description: "The new way, typed under it. At most 5 words." }),
  }),
  Schema.TaggedStruct("Chat", {
    messages: Schema.Array(
      Schema.Struct({
        from: Schema.Literals(["you", "agent"]),
        text: Schema.String.annotate({ description: "At most 8 words." }),
      }),
    ).annotate({ description: "Two to four short chat bubbles that pop in one by one." }),
  }),
  Schema.TaggedStruct("Counter", {
    label: Schema.String.annotate({ description: "What is counted, at most 4 words." }),
    from: Schema.Number,
    to: Schema.Number,
    unit: Schema.String.annotate({
      description: "Shown after the number, e.g. 'lines'. May be empty.",
    }),
  }),
  Schema.TaggedStruct("Stamp", {
    text: Schema.String.annotate({
      description: "A one or two word verdict stamped on, e.g. 'Typed'.",
    }),
  }),
])
export type Device = typeof Device.Type

export const Feature = Schema.TaggedStruct("Feature", {
  headline: Schema.String.annotate({
    description: "What you can now do, in plain words a non-expert gets, at most 7 words.",
  }),
  points: Schema.Array(Schema.String).annotate({
    description:
      "One or two plain phrases about what it means for you, at most 4 words each. No internal API names.",
  }),
  module: Schema.String.annotate({
    description: "Where it lives, shown small, as an import path, e.g. '@acme/sdk/Video'.",
  }),
  device: Schema.optionalKey(Device),
  voice,
})

export const Code = Schema.TaggedStruct("Code", {
  file: Schema.String.annotate({ description: "Repo-relative path of a file you have read." }),
  from: Schema.Int.annotate({ description: "First line, 1-based, inclusive." }),
  to: Schema.Int.annotate({ description: "Last line, inclusive. At most 16 lines in all." }),
  voice,
})

export const Motion = Schema.TaggedStruct("Motion", {
  idea: Schema.String.annotate({
    description:
      "An animated diagram or kinetic-type idea that explains one concept, written for an animator: what appears, how it moves, what it shows. Shapes and words only, no photos.",
  }),
  voice,
})

export const Shot = Schema.TaggedStruct("Shot", {
  picture: Schema.String.annotate({
    description:
      "A generated still that is itself proof of something in the release (say, generated footage for a video feature), never decoration: subject, setting, light, lens, and where the logo sits if it has one. Make it a picture people remember: a playful idea, not a stock photo. No text besides the logo, no UI.",
  }),
  logo: Schema.Boolean.annotate({
    description:
      "Whether the product's logo is part of the scene (a giant sculpture, a sign, painted on a boat). The image model is handed the real logo to copy.",
  }),
  movement: Schema.String.annotate({
    description: "How the camera or the subject moves if this still becomes video.",
  }),
  caption: Schema.String.annotate({ description: "Overlaid line, at most 6 words." }),
  video: Schema.Boolean.annotate({
    description: "Whether this shot deserves video budget. Spend it on one or two shots at most.",
  }),
  voice,
})

export const Demo = Schema.TaggedStruct("Demo", {
  demo: Schema.String.annotate({
    description: "The id of a live demo from the list you were given.",
  }),
  caption: Schema.String.annotate({ description: "Shown over the demo, at most 6 words." }),
  voice,
})

export const Scene = Schema.Union([Title, Feature, Code, Motion, Shot, Demo])
export type Scene = typeof Scene.Type
export type Title = typeof Title.Type

/** The closing card. Its logo, install line and link come from the brand. */
export const Outro = Schema.Struct({
  voice: Schema.String.annotate({
    description:
      "The narrator's closing line. It must say that this video was made with the library, by name; it may add one short sentence more.",
  }),
  callout: Schema.String.annotate({
    description:
      "One line shown large on the closing card, phrased as an invitation, e.g. 'Meet us at <event> in <city>', at most 8 words. Empty when there is nothing to invite to.",
  }),
})
export type Outro = typeof Outro.Type

export const Script = Schema.Struct({
  // Planned before the scenes, so the scenes follow a story. Optional for older scripts.
  promise: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "Write this first. In one sentence a developer would tell a friend: what can you do now that you could not before this release?",
    }),
  ),
  news: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({
      description:
        "The two or three changes the trailer tells, each as what a developer can now do, in plain words without API names.",
    }),
  ),
  release: Schema.String.annotate({ description: "The release, as the kicker names it." }),
  music: Schema.String.annotate({
    description:
      "Instrumental music direction: genre, instruments, mood and how the energy moves. No artist names.",
  }),
  bpm: Schema.Int.annotate({ description: "Tempo between 90 and 128." }),
  scenes: Schema.Array(Scene).annotate({
    description: "Six to nine scenes, opening on a Title. The outro comes after them.",
  }),
  /** Optional so scripts written before outros were scripted still film. */
  outro: Schema.optionalKey(Outro),
})
export type Script = typeof Script.Type

/** The look every page and still is made in. Read from `brand/brand.json`. */
export const Brand = Schema.Struct({
  name: Schema.String,
  /** One sentence on what the library is, for the director. */
  about: Schema.String,
  url: Schema.String,
  install: Schema.String,
  look: Schema.String,
  /** The house sound: every trailer's music starts from it. */
  music: Schema.String,
  /** The narrator: a voice id for the speech provider in use. `--voice` or `RELEASE_TRAILER_VOICE` wins. */
  voice: Schema.optionalKey(Schema.String),
  /** Names the narrator says differently from how they are written. */
  pronounce: Schema.Array(Schema.Struct({ written: Schema.String, spoken: Schema.String })),
  colors: Schema.Struct({
    ink: Schema.String,
    paper: Schema.String,
    mark: Schema.String,
    muted: Schema.String,
    night: Schema.String,
  }),
  fonts: Schema.Struct({ display: Schema.String, mono: Schema.String }),
})
export type Brand = typeof Brand.Type

// ---------------------------------------------------------------------------
// Timing
// ---------------------------------------------------------------------------

/** Where a scene sits on the trailer's clock, in seconds. */
export type Cue = { readonly start: number; readonly length: number }

export type Kind = Scene["_tag"] | "Outro"

/** Long enough to read without a voice. */
const SHORTEST: Record<Kind, number> = {
  Title: 2.5,
  Feature: 3.5,
  Code: 5,
  Motion: 4.5,
  Shot: 2.5,
  Demo: 5.5,
  Outro: 5,
}

/** The narrator starts this far into a scene, and gets as much again after. */
export const LEAD_IN = 0.3

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** A line as the narrator says it: brand names respelled the way they sound. */
export const spoken =
  (brand: Pick<Brand, "pronounce">) =>
  (line: string): string =>
    A.reduce(brand.pronounce, line, (said, p) =>
      said.replace(new RegExp(escaped(p.written), "gi"), p.spoken),
    )

/** Scenes are a whole number of beats, so every cut lands on one. */
export const lengthOf = (kind: Kind, spoken: number, bpm: number): number => {
  const beat = 60 / bpm
  const wanted = Math.max(SHORTEST[kind], spoken + 2 * LEAD_IN)
  return Math.ceil(wanted / beat - 1e-9) * beat
}

/** Scenes back to back. */
export const timeline = (lengths: ReadonlyArray<number>): ReadonlyArray<Cue> =>
  A.mapAccum(lengths, 0, (start, length) => [start + length, { start, length }] as const)[1]

export const runtime = (cues: ReadonlyArray<Cue>): number =>
  A.match(cues, {
    onEmpty: () => 0,
    onNonEmpty: (all) => {
      const last = A.lastNonEmpty(all)
      return last.start + last.length
    },
  })

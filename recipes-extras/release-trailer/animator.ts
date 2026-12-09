/**
 * The animator: a model writes a Motion scene as HTML and CSS, then looks
 * at frames of its own render and either signs it off or revises it. One
 * conversation, so each revision knows what the last one looked like.
 */
import { Array as A, Effect, type FileSystem, Match, Option, type Path, Schema } from "effect"
import type * as Browser from "@effect-uai/core/Browser"
import type * as BrowserError from "@effect-uai/core/BrowserError"
import * as Items from "@effect-uai/core/Items"
import type { LanguageModel } from "@effect-uai/core/LanguageModel"
import * as StructuredFormat from "@effect-uai/core/StructuredFormat"
import * as Turn from "@effect-uai/core/Turn"
import { type AskError, ask, show } from "./ask.js"
import { glimpse } from "./film.js"
import * as Pages from "./pages.js"
import type { Brand } from "./script.js"

export const Draft = Schema.Struct({
  css: Schema.String.annotate({ description: "The scene's stylesheet: classes and @keyframes." }),
  html: Schema.String.annotate({
    description: "The scene's markup, without <html>, <head> or <body>.",
  }),
})
export type Draft = typeof Draft.Type

const Review = Schema.Struct({
  ok: Schema.Boolean.annotate({
    description: "True if these frames could go into the trailer as they are.",
  }),
  note: Schema.String.annotate({ description: "If not ok: the one most important thing to fix." }),
})

const draftFormat = StructuredFormat.fromEffectSchema(Draft)
const reviewFormat = StructuredFormat.fromEffectSchema(Review)

const DRAFTS = 3
/** Where in the scene the animator looks: arriving, in the middle, settled. */
const MOMENTS = [0.2, 0.5, 0.85]

const brief = (
  idea: string,
  voice: string,
  length: number,
) => `You animate one scene of a product trailer in HTML and CSS.

The page is 1920 by 1080 and is filmed frame by frame. Only CSS animations move anything: @keyframes with animation-duration and animation-delay in seconds. No JavaScript, no transitions, no images, no external URLs, no video.

The scene lasts ${length.toFixed(1)} seconds (var(--length)). Everything has arrived by 70% of that and then holds; the page fades out on its own.

Your markup sits in a 1920x1080 box on a var(--paper) background. Keep the bottom 220px and the 80px along the other edges empty: captions and a quiet frame are laid over them. Tokens: var(--ink) text, var(--muted) secondary, var(--mark) the one accent (sparingly), var(--night) dark panels; fonts var(--display) and var(--mono). Prefix every class with "m-".

Style: Swiss and flat. Generous whitespace, big type (nothing under 28px, headlines 80px and up), thin rules, squares rather than circles. No gradients, no shadows, no emoji.

Motion: modern and snappy, like a good product launch. Things arrive fast and settle (cubic-bezier(.16,1,.3,1), 0.4 to 0.7 s), staggered by 0.05 to 0.12 s; slide, scale and unblur rather than fade; one element at a time draws the eye. Nothing drifts in slowly, nothing bounces like a cartoon.

The idea: ${idea}
The narrator says over it: "${voice}"`

const REVIEW = `These are frames of your scene at 20%, 50% and 85% of its length. Check them like a picky motion designer: text fits and never overlaps or clips, nothing important leaves the frame, the idea reads at a glance, and something is visibly happening between the frames.`

const pngOf = (bytes: Uint8Array) => ({ _tag: "bytes", bytes, mimeType: "image/png" }) as const

type Place = (page: Pages.Page) => Effect.Effect<string, never, FileSystem.FileSystem | Path.Path>

/** An animated scene as a page, ready to be decorated and filmed. */
export const motionPage = (draft: Draft, length: number): Pages.Page => ({
  length,
  tone: "paper",
  css: draft.css,
  body: Pages.motion(draft.html),
})

/**
 * Draft, render, look, revise. `place` writes a page and returns its path.
 * Returns the approved draft, or `None` when the model still rejects its
 * last one: the caller then shows the narration as kinetic type instead.
 */
export const animate = Effect.fn("animator")(function* (options: {
  readonly idea: string
  readonly voice: string
  readonly length: number
  readonly brand: Brand
  readonly model: string
  readonly place: Place
}) {
  const round = (
    history: ReadonlyArray<Items.HistoryItem>,
    n: number,
  ): Effect.Effect<
    Option.Option<Draft>,
    AskError | BrowserError.BrowserError,
    LanguageModel | Browser.Browser | FileSystem.FileSystem | Path.Path
  > =>
    Effect.gen(function* () {
      const [draft, drafted] = yield* ask(history, options.model, draftFormat)
      const file = yield* options.place(motionPage(draft, options.length))
      const frames = yield* glimpse(
        file,
        A.map(MOMENTS, (m) => m * options.length),
      )
      const shown = Turn.appendToHistory({ history }, drafted, [
        show(REVIEW, A.map(frames, pngOf)),
      ]).history
      const [review, reviewed] = yield* ask(shown, options.model, reviewFormat)
      yield* Effect.logInfo(`animator draft ${n}: ${review.ok ? "approved" : review.note}`)
      return yield* Match.value({ ok: review.ok, last: n >= DRAFTS }).pipe(
        Match.when({ ok: true }, () => Effect.succeedSome(draft)),
        Match.when({ last: true }, () => Effect.succeedNone),
        Match.orElse(() =>
          round(
            Turn.appendToHistory({ history: shown }, reviewed, [
              Items.userText(`Revise the scene: ${review.note} Return the whole scene again.`),
            ]).history,
            n + 1,
          ),
        ),
      )
    })

  return yield* round([Items.userText(brief(options.idea, options.voice, options.length))], 1)
})

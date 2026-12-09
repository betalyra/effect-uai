/**
 * Live demos: apps you already run, played from a script of steps and
 * recorded. A background fiber photographs the tab while the steps run; a
 * page then plays the photographs back inside a browser window, fast-forwarded
 * (up to 3x) or trimmed to its scene, with captions and chrome like any page.
 */
import {
  Array as A,
  Clock,
  Data,
  Duration,
  Effect,
  Fiber,
  Match,
  Number as N,
  Ref,
  Schedule,
  Schema,
} from "effect"
import { HttpClient } from "effect/http"
import * as Browser from "@effect-uai/core/Browser"
import { save } from "./files.js"
import type { Frames } from "./pages.js"

// ---------------------------------------------------------------------------
// The catalog
// ---------------------------------------------------------------------------

export const Step = Schema.Union([
  Schema.Struct({ click: Schema.String }),
  Schema.Struct({ type: Schema.String, into: Schema.String }),
  Schema.Struct({ press: Schema.String }),
  Schema.Struct({ waitFor: Schema.String }),
  Schema.Struct({ wait: Schema.Number }),
])
export type Step = typeof Step.Type

export const Demo = Schema.Struct({
  id: Schema.String,
  url: Schema.String,
  /** What the demo shows, for the director. */
  shows: Schema.String,
  steps: Schema.Array(Step),
  /** What the demo proves: the narrator says this, not what happens on screen. */
  point: Schema.optionalKey(Schema.String),
  /** The director has to show this one. */
  must: Schema.optionalKey(Schema.Boolean),
  /** Page zoom while recording: small app UIs read better larger. Default 1.5. */
  zoom: Schema.optionalKey(Schema.Number),
})
export type Demo = typeof Demo.Type

export const Catalog = Schema.Array(Demo)

// ---------------------------------------------------------------------------
// Recording
// ---------------------------------------------------------------------------

export const Recording = Schema.Struct({
  seconds: Schema.Number,
  frames: Schema.Array(Schema.Struct({ at: Schema.Number, file: Schema.String })),
})
export type Recording = typeof Recording.Type

/** Recorded smaller than the film and scaled up: the app reads larger, and frames come faster. */
const VIEWPORT = { width: 1280, height: 720 }

/** A slow answer may take a while: `waitFor` gives up after 10 s, so it is asked again. */
const patiently = Effect.retry({ schedule: Schedule.spaced("200 millis"), times: 8 })

/** A ring flashes where the demo clicks or types: headless Chrome draws no pointer. */
const flash = (selector: string) =>
  `document.querySelector(${JSON.stringify(selector)})?.animate(
    [{ outline: "4px solid #d62828", outlineOffset: "2px" }, { outline: "4px solid transparent", outlineOffset: "14px" }],
    { duration: 700, easing: "ease-out" })`

const play = (session: Browser.BrowserSession) => (step: Step) =>
  Match.value(step).pipe(
    Match.when({ click: Match.string }, (s) =>
      Effect.andThen(session.evaluate(flash(s.click)), session.click(s.click)),
    ),
    Match.when({ type: Match.string, into: Match.string }, (s) =>
      Effect.andThen(session.evaluate(flash(s.into)), session.type(s.into, s.type)),
    ),
    Match.when({ press: Match.string }, (s) => session.press(s.press)),
    Match.when({ waitFor: Match.string }, (s) => patiently(session.waitFor(s.waitFor))),
    Match.when({ wait: Match.number }, (s) => Effect.sleep(Duration.seconds(s.wait))),
    Match.exhaustive,
  )

/** Play the demo's steps, photographing the tab all the while. */
export class DemoOffline extends Data.TaggedError("DemoOffline")<{
  readonly id: string
  readonly url: string
}> {
  override get message() {
    return `The demo "${this.id}" is not running: nothing answers at ${this.url}. Start it, then run again with --script.`
  }
}

/** Before anything is paid for: every demo the script shows must answer. */
export const reachable = (demo: Demo) =>
  Effect.flatMap(HttpClient.HttpClient, (client) => client.get(demo.url)).pipe(
    Effect.timeout("5 seconds"),
    Effect.mapError(() => new DemoOffline({ id: demo.id, url: demo.url })),
    Effect.asVoid,
  )

export const record = Effect.fn("demo.record")(function* (demo: Demo, dir: string) {
  const session = yield* Browser.create({ timeout: "10 minutes", viewport: VIEWPORT })
  yield* session.goto(demo.url)
  yield* session.evaluate(`document.documentElement.style.zoom = "${demo.zoom ?? 1.5}"`)
  const shots = yield* Ref.make<ReadonlyArray<Recording["frames"][number]>>([])
  const start = yield* Clock.currentTimeMillis
  const camera = yield* Effect.forkScoped(
    Effect.forever(
      Effect.gen(function* () {
        const png = yield* session.screenshot()
        const at = ((yield* Clock.currentTimeMillis) - start) / 1000
        const file = `${dir}/${String(Math.round(at * 1000)).padStart(7, "0")}.png`
        yield* save(file, png)
        yield* Ref.update(shots, A.append({ at, file }))
      }),
    ),
  )
  yield* Effect.forEach(demo.steps, play(session), { discard: true })
  yield* Effect.sleep("600 millis")
  yield* Fiber.interrupt(camera)
  const seconds = ((yield* Clock.currentTimeMillis) - start) / 1000
  const frames = yield* Ref.get(shots)
  yield* Effect.logInfo(`demo ${demo.id}: ${frames.length} frames in ${seconds.toFixed(1)}s`)
  return { seconds, frames }
})

/**
 * A recording fitted to a scene of `length` seconds: the whole of it, sped
 * up if it must be (3x at most), and cut short after that.
 */
export const playback = (recording: Recording, length: number): Frames => ({
  speed: N.clamp(recording.seconds / length, { minimum: 1, maximum: 3 }),
  shots: recording.frames,
})

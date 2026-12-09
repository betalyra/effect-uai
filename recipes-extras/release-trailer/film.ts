/**
 * A page, filmed. Each page gets its own tab; time is whatever the page is
 * told, so a take is identical however long each screenshot takes.
 */
import { pathToFileURL } from "node:url"
import { Effect, Stream } from "effect"
import * as Browser from "@effect-uai/core/Browser"
import { HOUSE, screenshot } from "./media.js"
import { HEIGHT, WIDTH } from "./pages.js"

const opened = Effect.fn("film.open")(function* (page: string) {
  const session = yield* Browser.create({
    timeout: "20 minutes",
    viewport: { width: WIDTH, height: HEIGHT },
  })
  yield* session.goto(pathToFileURL(page).href)
  yield* session.evaluate("scene.ready")
  return session
})

const at = (session: Browser.BrowserSession, seconds: number) =>
  Effect.andThen(session.evaluate(`scene.seek(${seconds})`), session.screenshot())

/**
 * Every frame of `length` seconds. Capturing is sequential (one tab, one
 * clock); decoding the PNGs overlaps with it.
 */
export const film = (page: string, length: number) =>
  Stream.unwrap(
    Effect.map(opened(page), (session) =>
      Stream.range(0, Math.round(length * HOUSE.fps) - 1).pipe(
        Stream.mapEffect((frame) => at(session, frame / HOUSE.fps)),
        Stream.mapEffect(screenshot, { concurrency: 4 }),
      ),
    ),
  )

/** A few moments of a page as PNGs, for a model to look at. */
export const glimpse = (page: string, moments: ReadonlyArray<number>) =>
  Effect.scoped(
    Effect.flatMap(opened(page), (session) => Effect.forEach(moments, (t) => at(session, t))),
  )

import { NodeServices } from "@effect/platform-node"
import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, Stream } from "effect"
import { Base64 } from "effect/encoding"
import { ALL_FORMATS, FilePathSource, Input, VideoSample } from "mediabunny"
import {
  HOUSE,
  assemble,
  footage,
  held,
  registerCodecs,
  screenshot,
  seconds,
  sound,
  writeSegment,
} from "./media.js"

const { width, height, fps, rate, channels } = HOUSE

/** Flat grey I420 frames. */
const frames = (count: number) =>
  Stream.range(0, count - 1).pipe(
    Stream.map(() => {
      const luma = width * height
      const data = new Uint8Array(luma * 1.5).fill(128)
      return new VideoSample(data, {
        format: "I420",
        codedWidth: width,
        codedHeight: height,
        timestamp: 0,
      })
    }),
  )

const sine = (length: number) =>
  Float32Array.from(
    { length: Math.round(length * rate) * channels },
    (_, i) => 0.3 * Math.sin((2 * Math.PI * 440 * Math.floor(i / channels)) / rate),
  )

const durationOf = (file: string) =>
  Effect.promise(async () => {
    const input = new Input({ formats: ALL_FORMATS, source: new FilePathSource(file) })
    const [duration, video, audio] = await Promise.all([
      input.computeDuration(),
      input.getPrimaryVideoTrack(),
      input.getPrimaryAudioTrack(),
    ])
    input.dispose()
    return { duration, video: video !== null, audio: audio !== null }
  })

// 1x1 PNG: whatever a screenshot is, it comes back as a house frame.
const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="

describe("media", () => {
  it.effect(
    "films segments, cuts them end to end and lays the soundtrack under them",
    () =>
      Effect.gen(function* () {
        yield* registerCodecs
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped()

        yield* writeSegment(`${dir}/a.mp4`, 1, frames(fps))
        // Footage shorter than its cue holds its last frame.
        yield* writeSegment(`${dir}/b.mp4`, 1.5, held(footage(`${dir}/a.mp4`)))
        yield* assemble(`${dir}/trailer.mp4`, [`${dir}/a.mp4`, `${dir}/b.mp4`], sine(2.5))

        const cut = yield* durationOf(`${dir}/trailer.mp4`)
        expect(cut.video && cut.audio).toBe(true)
        expect(cut.duration).toBeCloseTo(2.5, 1)
        expect(seconds(yield* sound(`${dir}/trailer.mp4`))).toBeCloseTo(2.5, 1)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.effect("decodes a screenshot of any size into a house frame", () =>
    Effect.gen(function* () {
      yield* registerCodecs
      const png = yield* Effect.fromResult(Base64.decode(PIXEL))
      const frame = yield* screenshot(png)
      expect([frame.codedWidth, frame.codedHeight]).toEqual([width, height])
      frame.close()
    }),
  )
})

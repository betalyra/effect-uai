import { describe, expect, it } from "@effect/vitest"
import { phrases, speechSpan, wordTimes } from "./captions.js"

const RATE = 1000

/** Silence, then a steady tone, then silence. */
const line = (silentBefore: number, speech: number, silentAfter: number) =>
  Float32Array.from({ length: (silentBefore + speech + silentAfter) * RATE }, (_, i) => {
    const t = i / RATE
    return t >= silentBefore && t < silentBefore + speech ? 0.5 * Math.sin(i) : 0.001
  })

describe("captions", () => {
  it("finds where speech starts and ends inside a line's audio", () => {
    const span = speechSpan(line(0.3, 2, 0.5), RATE, 1)
    expect(span.start).toBeCloseTo(0.3, 1)
    expect(span.end).toBeCloseTo(2.3, 1)
  })

  it("spreads words over the spoken span, longer words taking longer", () => {
    const words = wordTimes("a typed stream everywhere", { start: 1, end: 3 })
    expect(words[0]!.at).toBe(1)
    const gaps = words.slice(1).map((w, i) => w.at - words[i]!.at)
    expect(gaps[1]!).toBeGreaterThan(gaps[0]!)
    expect(words[3]!.at).toBeLessThan(3)
  })

  it("holds each phrase until the next one starts, and the last until the end", () => {
    const words = wordTimes("one two three four five six seven eight", { start: 0, end: 4 })
    const shown = phrases(words, 4.5)
    expect(shown).toHaveLength(2)
    expect(shown[0]!.to).toBe(shown[1]!.from)
    expect(shown[1]!.to).toBe(4.5)
  })
})

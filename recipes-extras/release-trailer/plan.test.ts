import { describe, expect, it } from "@effect/vitest"
import { CEILING, DUCKED, LOUDNESS, MUSIC, RAMP, bridged, levelled, mix, musicGain } from "./mix.js"
import { filmed } from "./recipe.js"
import { lengthOf, spoken, timeline } from "./script.js"

const RATE = 100
const steady = (seconds: number, level: number) => new Float32Array(seconds * RATE * 2).fill(level)

describe("soundtrack", () => {
  const spans = [{ from: 4, to: 6 }]

  it("ducks the music under a line, ramping down and back up", () => {
    expect(musicGain(5, 20, spans)).toBeCloseTo(DUCKED)
    expect(musicGain(4 - RAMP / 2, 20, spans)).toBeCloseTo((MUSIC + DUCKED) / 2)
    expect(musicGain(6 + RAMP, 20, spans)).toBeCloseTo(MUSIC)
  })

  it("ducks the same under every line of a long narration", () => {
    const narration = Array.from({ length: 9 }, (_, i) => ({ from: i * 5, to: i * 5 + 3 }))
    expect(musicGain(41, 60, narration)).toBeCloseTo(DUCKED)
    expect(musicGain(44, 60, narration)).toBeCloseTo(MUSIC)
  })

  it("stays down through a short pause and rises only in a real gap", () => {
    expect(
      bridged([
        { from: 8, to: 9 },
        { from: 0, to: 3 },
        { from: 4, to: 5 },
      ]),
    ).toEqual([
      { from: 0, to: 5 },
      { from: 8, to: 9 },
    ])
  })

  it("fades in from silence and out to it", () => {
    expect(musicGain(0, 20, [])).toBe(0)
    expect(musicGain(20, 20, [])).toBe(0)
  })

  it("levels loud music and a quiet voice before laying the line over the ducked music", () => {
    const out = mix({
      seconds: 10,
      rate: RATE,
      channels: 2,
      music: steady(10, 0.95),
      lines: [{ at: 2, pcm: steady(1, 0.02) }],
    })
    const at = (t: number) => out[Math.round(t * RATE) * 2]!
    // Mastering scales the whole mix, so the levels are checked against each other.
    expect(at(2.5) / at(5)).toBeCloseTo((DUCKED + 1) / MUSIC)
    expect(Math.max(...out)).toBeCloseTo(CEILING)
  })

  it("fades music out where it ends, when it ends before the trailer", () => {
    const out = mix({ seconds: 10, rate: RATE, channels: 2, music: steady(6, 0.5), lines: [] })
    const at = (t: number) => out[Math.round(t * RATE) * 2]!
    expect(at(3) / at(5)).toBeCloseTo(2.5)
    expect(at(6)).toBe(0)
  })

  it("never lifts a voice's peaks past the ceiling", () => {
    const spiky = Float32Array.from({ length: 200 }, (_, i) => (i % 50 === 0 ? 0.5 : 0.005))
    expect(Math.max(...levelled(spiky))).toBeCloseTo(CEILING)
  })
})

describe("narration", () => {
  it("says brand names the way they sound, whatever their case", () => {
    const say = spoken({
      pronounce: [
        { written: "effect-uai", spoken: "effectwhy" },
        { written: "Effect UI", spoken: "Effect U-I" },
      ],
    })
    expect(say("Effect-UAI now speaks Effect UI.")).toBe("effectwhy now speaks Effect U-I.")
  })
})

describe("timing", () => {
  it("makes a scene a whole number of beats, long enough for its line", () => {
    expect(lengthOf("Feature", 5, 120)).toBe(6)
    expect(lengthOf("Title", 0, 120)).toBe(2.5)
  })

  it("lays scenes back to back", () => {
    expect(timeline([3, 4.5, 2])).toEqual([
      { start: 0, length: 3 },
      { start: 3, length: 4.5 },
      { start: 7.5, length: 2 },
    ])
  })

  it("spends the video budget on the director's picks, in order", () => {
    expect(filmed([true, false, true, true], [4, 5, 5, 3], 9)).toEqual([true, false, true, false])
  })
})

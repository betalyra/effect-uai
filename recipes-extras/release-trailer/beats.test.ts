import { describe, expect, it } from "@effect/vitest"
import { beatMap } from "./beats.js"

const RATE = 8000

/** A click track: a short decaying burst on every beat, louder on the downbeat. */
const clicks = (bpm: number, phase: number, seconds: number) => {
  const period = 60 / bpm
  return Float32Array.from({ length: seconds * RATE }, (_, i) => {
    const t = i / RATE - phase
    const k = Math.round(t / period)
    const since = t - k * period
    const level = k % 4 === 0 ? 0.9 : 0.5
    return since >= 0 && since < 0.03 && t >= -1e-9 ? level * Math.exp(-since * 120) : 0.002
  })
}

describe("beat map", () => {
  it("finds the tempo and the phase of a click track", () => {
    const map = beatMap(clicks(116, 0.23, 40), RATE, 1)
    expect(60 / map.period).toBeCloseTo(116, 0)
    expect(map.phase).toBeCloseTo(0.23, 1)
  })

  it("stays on the beat to the end of the track", () => {
    const map = beatMap(clicks(116, 0.23, 40), RATE, 1)
    const last = map.beats[map.beats.length - 1]!
    const drift = (last.at + map.phase - 0.23) % (60 / 116)
    expect(Math.min(drift, 60 / 116 - drift)).toBeLessThan(0.02)
  })

  it("hits the downbeats hardest", () => {
    const map = beatMap(clicks(120, 0.1, 20), RATE, 1)
    expect(map.beats[4]!.strength).toBeGreaterThan(map.beats[5]!.strength)
  })
})

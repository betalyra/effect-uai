/**
 * The music's pulse, measured rather than assumed: a generated track keeps
 * roughly the tempo it was asked for, rarely exactly. Cuts land on these
 * beats, and pages kick gently on the strong ones.
 *
 * Energy onsets in 10 ms hops, the beat period by autocorrelation within a
 * plausible tempo range, its phase by the grid that collects the most onset
 * energy. Pure functions over typed arrays.
 */
import { Array as A } from "effect"

export type Beat = {
  /** Seconds into the (phase-trimmed) music. */
  readonly at: number
  /** 0 to 1: how hard this beat hits, relative to the loudest one. */
  readonly strength: number
}

export type BeatMap = {
  /** Seconds per beat. */
  readonly period: number
  /** Where the first beat falls in the raw music; trim this much to put a beat at 0. */
  readonly phase: number
  readonly beats: ReadonlyArray<Beat>
}

const HOP = 0.01
const SLOWEST = 80
const FASTEST = 140

/** Loudness per 10 ms hop, any channel layout. */
const envelope = (pcm: Float32Array, rate: number, channels: number): Float32Array => {
  const size = Math.round(HOP * rate) * channels
  return Float32Array.from({ length: Math.floor(pcm.length / size) }, (_, hop) => {
    const slice = pcm.subarray(hop * size, (hop + 1) * size)
    return Math.sqrt(slice.reduce((sum, x) => sum + x * x, 0) / slice.length)
  })
}

/** How much louder each hop is than the one before; quiet tails count for nothing. */
const onsets = (energy: Float32Array): Float32Array =>
  energy.map((e, i) => (i === 0 ? 0 : Math.max(0, e - energy[i - 1]!)))

/** Grid points from `start`, `step` hops apart (both fractional), as hop indices. */
const grid = (onset: Float32Array, start: number, step: number): ReadonlyArray<number> =>
  A.map(A.range(0, Math.max(0, Math.floor((onset.length - 1 - start) / step))), (k) =>
    Math.round(start + k * step),
  )

const energyOn = (onset: Float32Array, start: number, step: number): number =>
  A.reduce(grid(onset, start, step), 0, (sum, i) => sum + (onset[i] ?? 0))

const correlation = (onset: Float32Array, lag: number): number =>
  onset.reduce((sum, x, i) => sum + x * (onset[i + lag] ?? 0), 0)

type Fit = { readonly step: number; readonly start: number; readonly score: number }

const byScore = <F extends { readonly score: number }>(fits: ReadonlyArray<F>): F =>
  A.reduce(fits, fits[0]!, (top, f) => (f.score > top.score ? f : top))

/** The phase that puts the most onset energy on a grid of this step. */
const fit = (onset: Float32Array, step: number): Fit =>
  byScore(
    A.map(A.range(0, Math.ceil(step) - 1), (start) => ({
      step,
      start,
      score: energyOn(onset, start, step),
    })),
  )

export const beatMap = (pcm: Float32Array, rate: number, channels: number): BeatMap => {
  const onset = onsets(envelope(pcm, rate, channels))
  // Whole-hop lags find the tempo; twentieths of a hop keep a minute of cuts on the beat.
  const lag = byScore(
    A.map(A.range(Math.round(60 / FASTEST / HOP), Math.round(60 / SLOWEST / HOP)), (l) => ({
      l,
      score: correlation(onset, l),
    })),
  ).l
  const { step, start } = byScore(A.map(A.range(-20, 20), (d) => fit(onset, lag + d / 20)))
  const hits = A.map(grid(onset, start, step), (i) =>
    // The strongest onset within a hop either side of the grid point.
    Math.max(onset[i - 1] ?? 0, onset[i] ?? 0, onset[i + 1] ?? 0),
  )
  const loudest = A.reduce(hits, 1e-9, (top, h) => Math.max(top, h))
  const period = step * HOP
  return {
    period,
    phase: start * HOP,
    beats: A.map(hits, (hit, k) => ({ at: k * period, strength: hit / loudest })),
  }
}

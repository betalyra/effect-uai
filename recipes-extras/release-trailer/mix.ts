/**
 * The soundtrack: music under the narrator, dipped while anyone speaks and
 * faded out over the outro. Interleaved float PCM in, interleaved out.
 *
 * Pure per-sample functions over typed arrays: `Float32Array.from` keeps a
 * 45 second stereo mix (4.3M samples) unboxed.
 */
import { Array as A, Option, Order } from "effect"

export type Line = {
  /** Seconds into the trailer. */
  readonly at: number
  readonly pcm: Float32Array
}

export type Soundtrack = {
  readonly seconds: number
  readonly rate: number
  readonly channels: number
  readonly music: Float32Array
  readonly lines: ReadonlyArray<Line>
}

export type Span = { readonly from: number; readonly to: number }

/** Both music and voice are levelled to this RMS (about -16 dBFS) before mixing. */
export const LOUDNESS = 0.16
/** No sample of a levelled voice goes past this (-1 dBFS): speech has tall peaks. */
export const CEILING = 0.89
/** Music alone sits 9 dB under the voice, and 14 dB under it while someone speaks: a dip, not a pump. */
export const MUSIC = 0.36
export const DUCKED = 0.2
/** How long the music takes to dip before a line and to come back after it. */
export const RAMP = 0.6
/** A pause between lines shorter than this stays ducked, so the music only rises in real gaps. */
export const BRIDGE = 2
const FADE_IN = 0.2
const FADE_OUT = 2.5

const byStart = Order.mapInput(Order.Number, (span: Span) => span.from)

/** The spans with every pause shorter than `BRIDGE` closed. */
export const bridged = (spans: ReadonlyArray<Span>): ReadonlyArray<Span> =>
  A.reduce(A.sort(spans, byStart), A.empty<Span>(), (merged, span) =>
    Option.match(A.last(merged), {
      onNone: () => [span],
      onSome: (last) =>
        span.from - last.to < BRIDGE
          ? [...A.dropRight(merged, 1), { from: last.from, to: Math.max(last.to, span.to) }]
          : [...merged, span],
    }),
  )

/** 1 inside the span, falling linearly to 0 over `RAMP` either side. */
const presence =
  (t: number) =>
  (span: Span): number =>
    Math.max(0, 1 - Math.max(span.from - t, t - span.to, 0) / RAMP)

/**
 * The music's gain at `t`: full, ducked under a line, faded in at the start
 * and out before `end` (the trailer's end, or the music's if that comes first).
 */
export const musicGain = (t: number, end: number, spans: ReadonlyArray<Span>): number => {
  const speaking = A.reduce(spans, 0, (most, span) => Math.max(most, presence(t)(span)))
  const edges = Math.min(1, t / FADE_IN, Math.max(0, (end - t) / FADE_OUT))
  return (MUSIC - (MUSIC - DUCKED) * speaking) * edges
}

export const rms = (pcm: Float32Array): number =>
  pcm.length === 0 ? 0 : Math.sqrt(pcm.reduce((sum, x) => sum + x * x, 0) / pcm.length)

const peak = (pcm: Float32Array): number => pcm.reduce((most, x) => Math.max(most, Math.abs(x)), 0)

/**
 * Scaled toward `LOUDNESS`, but never so far that a peak passes `CEILING`.
 * Generated music comes mastered near full scale, speech far below it.
 */
export const levelled = (pcm: Float32Array): Float32Array => {
  const level = rms(pcm)
  const gain = level === 0 ? 1 : Math.min(LOUDNESS / level, CEILING / peak(pcm))
  return pcm.map((x) => x * gain)
}

/** Scaled so its loudest sample sits at `CEILING`: as loud as it goes, never clipped. */
export const mastered = (pcm: Float32Array): Float32Array => {
  const top = peak(pcm)
  return top === 0 ? pcm : pcm.map((x) => (x * CEILING) / top)
}

export const mix = ({ seconds, rate, channels, music, lines }: Soundtrack): Float32Array => {
  const frames = Math.round(seconds * rate)
  const end = Math.min(seconds, music.length / channels / rate)
  const bed = levelled(music)
  const spans = bridged(
    A.map(lines, (line) => ({ from: line.at, to: line.at + line.pcm.length / channels / rate })),
  )
  const placed = A.map(lines, (line) => ({
    offset: Math.round(line.at * rate) * channels,
    pcm: levelled(line.pcm),
  }))
  const gains = Float32Array.from({ length: frames }, (_, frame) =>
    musicGain(frame / rate, end, spans),
  )
  const voice = (i: number) => A.reduce(placed, 0, (sum, l) => sum + (l.pcm[i - l.offset] ?? 0))
  return mastered(
    Float32Array.from(
      { length: frames * channels },
      (_, i) => (bed[i] ?? 0) * gains[Math.floor(i / channels)]! + voice(i),
    ),
  )
}

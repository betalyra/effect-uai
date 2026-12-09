/**
 * Captions for viewers watching on mute. Each line's words are timed from
 * its own audio: where speech starts and ends, with the words spread over
 * that span by length. Shown a short phrase at a time, so a word landing a
 * little early or late never reads as out of sync.
 */
import { Array as A, Option } from "effect"

export type Word = { readonly text: string; readonly at: number }

/** A phrase on screen from `from` until `to`, its words appearing as they are said. */
export type Phrase = {
  readonly from: number
  readonly to: number
  readonly words: ReadonlyArray<Word>
}

const WINDOW = 0.02
/** Quieter than this, relative to the line's loudest window, is silence. */
const SILENCE = 0.08
/** Words per phrase: one glance. */
const PHRASE = 5

/** Seconds of the first and last audible moment of a line. */
export const speechSpan = (
  pcm: Float32Array,
  rate: number,
  channels: number,
): { readonly start: number; readonly end: number } => {
  const size = Math.round(WINDOW * rate) * channels
  const levels = A.makeBy(Math.floor(pcm.length / size), (i) =>
    pcm.subarray(i * size, (i + 1) * size).reduce((top, x) => Math.max(top, Math.abs(x)), 0),
  )
  const loudest = A.reduce(levels, 1e-9, (top, l) => Math.max(top, l))
  const audible = (l: number) => l / loudest > SILENCE
  return Option.match(
    Option.all([A.findFirstIndex(levels, audible), A.findLastIndex(levels, audible)]),
    {
      onNone: () => ({ start: 0, end: 0 }),
      onSome: ([first, last]) => ({ start: first * WINDOW, end: (last + 1) * WINDOW }),
    },
  )
}

/** Each word's start, spread over the span by its length plus a little for the gap after it. */
export const wordTimes = (
  text: string,
  span: { readonly start: number; readonly end: number },
): ReadonlyArray<Word> => {
  const words = text.split(/\s+/).filter((w) => w !== "")
  const weights = A.map(words, (w) => w.length + 2)
  const total = A.reduce(weights, 0, (sum, w) => sum + w)
  const starts = A.mapAccum(weights, 0, (before, w) => [before + w, before] as const)[1]
  return A.zipWith(words, starts, (word, before) => ({
    text: word,
    at: span.start + ((span.end - span.start) * before) / Math.max(1, total),
  }))
}

/** Words grouped into phrases, each held until the next begins (the last until `end`). */
export const phrases = (words: ReadonlyArray<Word>, end: number): ReadonlyArray<Phrase> => {
  const groups = A.chunksOf(words, PHRASE)
  return A.map(groups, (group, i) => ({
    from: group[0]!.at,
    to: groups[i + 1]?.[0]?.at ?? end,
    words: group,
  }))
}

/**
 * One structured answer from the language model: the turn it came in, and
 * the value decoded from it.
 */
import { Effect, Option, Result, Stream } from "effect"
import * as AiError from "@effect-uai/core/AiError"
import type * as Items from "@effect-uai/core/Items"
import { type LanguageModel, streamTurn } from "@effect-uai/core/LanguageModel"
import type * as StructuredFormat from "@effect-uai/core/StructuredFormat"
import * as Turn from "@effect-uai/core/Turn"

export type AskError =
  | AiError.AiError
  | StructuredFormat.JsonParseError
  | StructuredFormat.StructuredDecodeError
  | Turn.RefusalRejected

export const ask = <A>(
  history: ReadonlyArray<Items.HistoryItem>,
  model: string,
  format: StructuredFormat.StructuredFormat<A>,
): Effect.Effect<readonly [A, Turn.Turn], AskError, LanguageModel> =>
  streamTurn({ history, model, structured: format }).pipe(
    Stream.filterMap((e) => (Turn.isTurnComplete(e) ? Result.succeed(e.turn) : Result.failVoid)),
    Stream.runHead,
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail<AskError>(new AiError.IncompleteTurn({})),
        onSome: (turn) =>
          Effect.map(Turn.decodeStructured(turn, format), (a) => [a, turn] as const),
      }),
    ),
  )

/** A user message carrying text and pictures. */
export const show = (
  text: string,
  images: ReadonlyArray<Items.InputImage["source"]>,
): Items.HistoryItem => ({
  type: "message",
  role: "user",
  content: [
    { type: "input_text", text },
    ...images.map((source) => ({ type: "input_image", source }) as const),
  ],
})

import { Option, Result, Schema, pipe } from "effect"
import { InvalidRequest } from "./AiError.js"

/**
 * Caller-written request hints on a content block, keyed by provider name. A
 * codec reads only its own key and never writes this field; what a codec
 * writes goes in `providerData`. JSON, so history persists as plain data.
 */
export const ProviderOptions = Schema.Record(Schema.String, Schema.Json)
export type ProviderOptions = typeof ProviderOptions.Type

/** A provider's typed view of its own entry: builds it and reads it back. */
export interface Key<A> {
  readonly provider: string
  /** `{ [provider]: encoded }`, ready to attach to a block. */
  readonly make: (value: A) => ProviderOptions
  /** None when the block has no entry under this provider's key. */
  readonly read: (block: {
    readonly providerOptions?: ProviderOptions
  }) => Result.Result<Option.Option<A>, InvalidRequest>
}

/**
 * Declare a provider's options from one Schema. Builders and the codec's
 * reader share it, so a value that fails to decode fails the request.
 */
export const key = <A>(provider: string, schema: Schema.Codec<A, Schema.Json>): Key<A> => {
  const encode = Schema.encodeSync(schema)
  const decode = Schema.decodeUnknownResult(schema)
  return {
    provider,
    make: (value) => ({ [provider]: encode(value) }),
    read: (block) =>
      Option.match(Option.fromUndefinedOr(block.providerOptions?.[provider]), {
        onNone: () => Result.succeed(Option.none()),
        onSome: (raw) =>
          pipe(
            decode(raw),
            Result.map(Option.some),
            Result.mapError(
              (issue) => new InvalidRequest({ provider, param: "providerOptions", raw: issue }),
            ),
          ),
      }),
  }
}

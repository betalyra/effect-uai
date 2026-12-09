/**
 * Content-addressed files. Every paid-for asset (voice, still, clip, music)
 * and every rendered segment is named by a hash of what made it, so a second
 * run reuses whatever did not change and pays only for what did.
 */
import { Effect, FileSystem, Option, Path, Schema } from "effect"

const hex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes).subarray(0, 8), (b) => b.toString(16).padStart(2, "0")).join("")

/** 16 hex characters of SHA-256 over the value's JSON. */
export const fingerprint = (value: unknown): Effect.Effect<string> =>
  Effect.promise(() =>
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value))),
  ).pipe(Effect.map(hex))

/** Written beside the target and renamed, so no reader ever sees half a file. */
export const save = (path: string, bytes: Uint8Array) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const dir = yield* Effect.map(Path.Path, (p) => p.dirname(path))
    yield* fs.makeDirectory(dir, { recursive: true })
    yield* fs.writeFile(`${path}.partial`, bytes)
    yield* fs.rename(`${path}.partial`, path)
  }).pipe(Effect.orDie)

export const saveText = (path: string, text: string) => save(path, new TextEncoder().encode(text))

/** `make` writes `path` once; every later run finds it and skips the work. */
export const cached = <E, R>(
  path: string,
  make: (path: string) => Effect.Effect<void, E, R>,
): Effect.Effect<string, E, R | FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const dir = yield* Effect.map(Path.Path, (p) => p.dirname(path))
    yield* Effect.orDie(fs.makeDirectory(dir, { recursive: true }))
    const done = yield* Effect.orDie(fs.exists(path))
    yield* done ? Effect.void : make(path)
    return path
  })

/** The JSON twin of `cached`, for small records such as a video job's ref. */
export const cachedJson = <A, I, E, R>(
  path: string,
  schema: Schema.Codec<A, I>,
  make: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R | FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const json = Schema.fromJsonString(schema)
    const found = yield* fs
      .readFileString(path)
      .pipe(Effect.flatMap(Schema.decodeEffect(json)), Effect.option)
    return yield* Option.match(found, {
      onSome: Effect.succeed,
      onNone: () =>
        Effect.tap(make, (made) =>
          Effect.flatMap(Effect.orDie(Schema.encodeEffect(json)(made)), (text) =>
            saveText(path, text),
          ),
        ),
    })
  })

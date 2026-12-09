/**
 * Pictures and sound. FFmpeg (`node-av`) decodes and reshapes, `mediabunny`
 * encodes and muxes. Every scene becomes a video-only segment in the house
 * format; the trailer copies those segments' packets end to end and lays
 * one mixed soundtrack under them. Nothing is re-encoded twice.
 */
import {
  Array as A,
  Data,
  Effect,
  FileSystem,
  Option,
  Predicate,
  Ref,
  type Scope,
  Stream,
} from "effect"
import {
  AvFrameAudioSampleResource,
  AvFrameVideoSampleResource,
  registerMediabunnyServer,
} from "@mediabunny/server"
import {
  ALL_FORMATS,
  AudioSample,
  AudioSampleSource,
  BufferTarget,
  EncodedPacket,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  FilePathSource,
  Input,
  Mp4OutputFormat,
  Output,
  VideoSample,
  VideoSampleSource,
} from "mediabunny"
import {
  AV_LOG_ERROR,
  Decoder,
  Demuxer,
  FilterAPI,
  type Frame,
  Log,
  Rational,
  type Stream as AvStream,
} from "node-av"

export const HOUSE = { width: 1920, height: 1080, fps: 30, rate: 48000, channels: 2 } as const
const FRAME = 1 / HOUSE.fps

export class MediaError extends Data.TaggedError("MediaError")<{
  readonly file: string
  readonly reason: string
}> {
  override get message() {
    return `${this.file}: ${this.reason}`
  }
}

const failed = (file: string) => (cause: unknown) => new MediaError({ file, reason: String(cause) })

const attempt = <A>(file: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: failed(file) })

/** Foreign handles close however they like; a complaint on release changes nothing. */
const closing = (close: () => unknown): Effect.Effect<void> =>
  Effect.ignoreCause(Effect.promise(async () => close()))

/** Neither Node nor Bun has WebCodecs: mediabunny encodes through FFmpeg instead. Once, at startup. */
export const registerCodecs: Effect.Effect<void> = Effect.sync(() => {
  registerMediabunnyServer({ hardwareContext: null })
  Log.setLevel(AV_LOG_ERROR)
})

// ---------------------------------------------------------------------------
// Decoding
// ---------------------------------------------------------------------------

const { width: W, height: H } = HOUSE

/** Footage fills the frame (cropping, never letterboxing) at the house rate. */
const FOOTAGE = `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},fps=${HOUSE.fps},format=yuv420p`
const SCREENSHOT = `scale=${W}:${H},format=yuv420p`
const SOUND = `aresample=${HOUSE.rate},aformat=sample_fmts=flt:channel_layouts=stereo`

type Source = { readonly name: string; readonly input: string | Buffer; readonly format?: string }

const demuxed = (source: Source): Effect.Effect<Demuxer, MediaError, Scope.Scope> =>
  Effect.acquireRelease(
    attempt(source.name, () =>
      Demuxer.open(source.input, source.format === undefined ? {} : { format: source.format }),
    ),
    (demuxer) => closing(() => demuxer.close()),
  )

const decoded = (name: string, stream: AvStream) =>
  Effect.acquireRelease(
    attempt(name, () => Decoder.create(stream, { hardware: null })),
    (decoder) => closing(() => decoder.close()),
  )

const filtered = (graph: string) =>
  Effect.acquireRelease(
    Effect.sync(() => FilterAPI.create(graph)),
    (filter) => Effect.sync(() => filter.close()),
  )

const required = <A>(name: string, what: string, value: A | null | undefined) =>
  Option.match(Option.fromNullishOr(value), {
    onNone: () => Effect.fail(new MediaError({ file: name, reason: `it has no ${what}` })),
    onSome: Effect.succeed,
  })

/** One track decoded through a filter graph, as FFmpeg frames. Lives as long as the stream. */
const track = (source: Source, pick: (d: Demuxer) => AvStream | undefined, graph: string) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const demuxer = yield* demuxed(source)
      const stream = yield* required(source.name, "such track", pick(demuxer))
      const decoder = yield* decoded(source.name, stream)
      const filter = yield* filtered(graph)
      return Stream.fromAsyncIterable(
        filter.frames(decoder.frames(demuxer.packets(stream.index))),
        failed(source.name),
      ).pipe(Stream.filter(Predicate.isNotNull))
    }),
  )

/** FFmpeg reuses a frame for the next one, so its pixels are copied out first. */
const ownedPicture = (frame: Frame): Effect.Effect<VideoSample> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      // A PNG carries no pixel aspect ratio, which mediabunny reads as zero height.
      frame.sampleAspectRatio = new Rational(1, 1)
      return new VideoSample(new AvFrameVideoSampleResource(frame), {
        codedWidth: W,
        codedHeight: H,
        timestamp: 0,
      })
    }),
    (native) =>
      Effect.promise(async () => {
        const bytes = new Uint8Array(native.allocationSize())
        await native.copyTo(bytes)
        return new VideoSample(bytes, {
          format: "I420",
          codedWidth: W,
          codedHeight: H,
          timestamp: 0,
        })
      }),
    (native) => Effect.sync(() => native.close()),
  )

const ownedSound = (frame: Frame): Effect.Effect<Float32Array> =>
  Effect.acquireUseRelease(
    Effect.sync(() => new AudioSample(new AvFrameAudioSampleResource(frame))),
    (native) =>
      Effect.sync(() => {
        const bytes = new Uint8Array(native.allocationSize({ planeIndex: 0 }))
        native.copyTo(bytes, { planeIndex: 0 })
        return new Float32Array(bytes.buffer)
      }),
    (native) => Effect.sync(() => native.close()),
  )

/** A video file as house frames: cropped to fill, resampled to the house rate. */
export const footage = (file: string): Stream.Stream<VideoSample, MediaError> =>
  track({ name: file, input: file }, (d) => d.video() ?? undefined, FOOTAGE).pipe(
    Stream.mapEffect(ownedPicture),
  )

/** One PNG, as a house frame. */
export const screenshot = (png: Uint8Array): Effect.Effect<VideoSample, MediaError> =>
  track(
    { name: "screenshot", input: Buffer.from(png), format: "png_pipe" },
    (d) => d.video() ?? undefined,
    SCREENSHOT,
  ).pipe(
    Stream.mapEffect(ownedPicture),
    Stream.runHead,
    Effect.flatMap((first) => required("screenshot", "picture", Option.getOrNull(first))),
  )

const joined = (chunks: ReadonlyArray<Float32Array>): Float32Array => {
  const out = new Float32Array(A.reduce(chunks, 0, (n, chunk) => n + chunk.length))
  A.reduce(chunks, 0, (at, chunk) => {
    out.set(chunk, at)
    return at + chunk.length
  })
  return out
}

/** Any audio file as interleaved float stereo at the house rate. */
export const sound = (file: string): Effect.Effect<Float32Array, MediaError> =>
  track({ name: file, input: file }, (d) => d.audio() ?? undefined, SOUND).pipe(
    Stream.mapEffect(ownedSound),
    Stream.runCollect,
    Effect.map(joined),
  )

export const seconds = (pcm: Float32Array): number => pcm.length / HOUSE.channels / HOUSE.rate

// ---------------------------------------------------------------------------
// Segments
// ---------------------------------------------------------------------------

/** Footage that ends early holds its last frame; the segment's `take` decides how long. */
export const held = <E, R>(
  pictures: Stream.Stream<VideoSample, E, R>,
): Stream.Stream<VideoSample, E, R> =>
  Stream.unwrap(
    Effect.map(Ref.make(Option.none<VideoSample>()), (last) =>
      pictures.pipe(
        Stream.tap((sample) => Ref.set(last, Option.some(sample.clone()))),
        Stream.concat(
          Stream.unwrap(
            Effect.map(
              Ref.get(last),
              Option.match({
                onNone: () => Stream.empty,
                onSome: (sample) => Stream.fromEffectRepeat(Effect.sync(() => sample.clone())),
              }),
            ),
          ),
        ),
      ),
    ),
  )

const bytesOf = (target: BufferTarget) => new Uint8Array(target.buffer ?? new ArrayBuffer(0))

/** Written beside the target and renamed, so a cached file is never half a file. */
const writeAtomically = (path: string, bytes: Uint8Array) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs.writeFile(`${path}.partial`, bytes)
    yield* fs.rename(`${path}.partial`, path)
  }).pipe(Effect.mapError(failed(path)))

/** Exactly `length` seconds of picture, encoded once into a video-only MP4 at `path`. */
export const writeSegment = <E, R>(
  path: string,
  length: number,
  pictures: Stream.Stream<VideoSample, E, R>,
): Effect.Effect<void, E | MediaError, R | FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const target = new BufferTarget()
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target })
    const video = new VideoSampleSource({ codec: "avc", bitrate: 12_000_000, keyFrameInterval: 1 })
    output.addVideoTrack(video, { frameRate: HOUSE.fps })
    yield* attempt(path, () => output.start())
    yield* pictures.pipe(
      Stream.take(Math.round(length * HOUSE.fps)),
      Stream.zipWithIndex,
      Stream.mapEffect(([sample, index]) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            sample.setTimestamp(index * FRAME)
            sample.setDuration(FRAME)
            return sample
          }),
          (timed) => attempt(path, () => video.add(timed)),
          (timed) => Effect.sync(() => timed.close()),
        ),
      ),
      Stream.runDrain,
    )
    yield* attempt(path, () => output.finalize())
    yield* writeAtomically(path, bytesOf(target))
  })

// ---------------------------------------------------------------------------
// The trailer
// ---------------------------------------------------------------------------

const opened = (file: string) =>
  Effect.acquireRelease(
    Effect.sync(() => new Input({ formats: ALL_FORMATS, source: new FilePathSource(file) })),
    (input) => Effect.sync(() => input.dispose()),
  )

/** Append one segment's packets at `offset`, and report where the picture now ends. */
const append = (sink: EncodedVideoPacketSource) => (offset: number, file: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const input = yield* opened(file)
      const picture = yield* required(
        file,
        "picture",
        yield* attempt(file, () => input.getPrimaryVideoTrack()),
      )
      const config = yield* attempt(file, () => picture.getDecoderConfig())
      const meta = config === null ? {} : { decoderConfig: config }
      return yield* Stream.fromAsyncIterable(
        new EncodedPacketSink(picture).packets(),
        failed(file),
      ).pipe(
        Stream.mapEffect((packet) =>
          Effect.as(
            attempt(file, () =>
              sink.add(
                new EncodedPacket(
                  packet.data,
                  packet.type,
                  packet.timestamp + offset,
                  packet.duration,
                ),
                meta,
              ),
            ),
            packet.timestamp + offset + packet.duration,
          ),
        ),
        Stream.runFold(
          () => offset,
          (end: number, at: number) => Math.max(end, at),
        ),
      )
    }),
  )

/** One second of the soundtrack per sample. */
const chunks = (pcm: Float32Array): Stream.Stream<AudioSample> => {
  const step = HOUSE.rate * HOUSE.channels
  return Stream.range(0, Math.ceil(pcm.length / step) - 1).pipe(
    Stream.map(
      (second) =>
        new AudioSample({
          data: pcm.subarray(second * step, (second + 1) * step),
          format: "f32",
          numberOfChannels: HOUSE.channels,
          sampleRate: HOUSE.rate,
          timestamp: second,
        }),
    ),
  )
}

/** The segments end to end, untouched, over the soundtrack. */
export const assemble = (
  path: string,
  segments: ReadonlyArray<string>,
  soundtrack: Float32Array,
): Effect.Effect<void, MediaError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const target = new BufferTarget()
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target })
    const picture = new EncodedVideoPacketSource("avc")
    const audio = new AudioSampleSource({ codec: "aac", bitrate: 192_000 })
    output.addVideoTrack(picture, { frameRate: HOUSE.fps })
    output.addAudioTrack(audio)
    yield* attempt(path, () => output.start())
    yield* Effect.all(
      [
        Effect.reduce(segments, () => 0, append(picture)),
        chunks(soundtrack).pipe(
          Stream.mapEffect((sample) =>
            Effect.ensuring(
              attempt(path, () => audio.add(sample)),
              Effect.sync(() => sample.close()),
            ),
          ),
          Stream.runDrain,
        ),
      ],
      { concurrency: 2 },
    )
    yield* attempt(path, () => output.finalize())
    yield* writeAtomically(path, bytesOf(target))
  })

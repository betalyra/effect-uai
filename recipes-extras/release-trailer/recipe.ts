/**
 * Release notes in, trailer out.
 *
 *   direct   an agent researches the release in the repo and writes the script
 *   voice    every scene's line is spoken; its length sets the scene's
 *   time     scenes snap to the beat, back to back
 *   make     concurrently: music for the runtime, and one take per scene
 *            (a page, an animated page, a still, or a video clip)
 *   film     every take becomes a segment in the house format
 *   cut      the segments end to end, over music ducked under the voice
 *
 * Only generic capabilities are named here (LanguageModel, ImageGenerator,
 * VideoGenerator, MusicGenerator, SpeechSynthesizer, Browser), so every
 * provider is a Layer away. Paid-for assets and segments are cached by
 * content: a second run pays only for what changed.
 */
import {
  Array as A,
  Clock,
  Data,
  Duration,
  Effect,
  FileSystem,
  Match,
  Option,
  Path,
  Result,
  Schedule,
  Schema,
} from "effect"
import { Base64 } from "effect/encoding"
import { HttpClient } from "effect/http"
import { codeToHtml } from "shiki"
import type { ImageSource } from "@effect-uai/core/Image"
import * as ImageGenerator from "@effect-uai/core/ImageGenerator"
import * as MusicGenerator from "@effect-uai/core/MusicGenerator"
import * as SpeechSynthesizer from "@effect-uai/core/SpeechSynthesizer"
import { VideoInput } from "@effect-uai/core/Video"
import * as VideoGenerator from "@effect-uai/core/VideoGenerator"
import * as Retry from "@effect-uai/core/Retry"
import { Draft, animate, motionPage } from "./animator.js"
import { type Beat, beatMap } from "./beats.js"
import { type Phrase, phrases, speechSpan, wordTimes } from "./captions.js"
import { direct, repoLines } from "./director.js"
import { cached, cachedJson, fingerprint, save, saveText } from "./files.js"
import { type Demo, Recording, playback, reachable, record } from "./demos.js"
import { film, glimpse } from "./film.js"
import { HOUSE, assemble, footage, held, seconds, sound, writeSegment } from "./media.js"
import { mix } from "./mix.js"
import * as Pages from "./pages.js"
import {
  type Brand,
  type Cue,
  type Kind,
  LEAD_IN,
  type Scene,
  Script,
  lengthOf,
  runtime,
  spoken,
  timeline,
} from "./script.js"

export type Models = {
  readonly director: string
  readonly image: string
  readonly video: string
  readonly music: string
  readonly voice: string
  readonly voiceId: string
  /** 1 is the voice's own pace; narration voices are recorded slow, so a little more reads livelier. */
  readonly voiceSpeed: number
}

export type Trailer = {
  readonly repo: string
  readonly release: string
  readonly notes: string
  readonly brand: Brand
  /** `brand/story.md`: who watches, what the product stands for, how it sounds. */
  readonly story: string
  /** The logo, as SVG markup. */
  readonly logo: string
  readonly models: Models
  /** Seconds of generated video the trailer may spend. */
  readonly videoBudget: number
  /** A script to film instead of directing a new one. */
  readonly script: Option.Option<Script>
  /** Running apps the director may show. */
  readonly demos: ReadonlyArray<Demo>
  /** A word to the director for this trailer only, such as an event to invite viewers to. */
  readonly note: Option.Option<string>
  /** The release before this one. */
  readonly since: Option.Option<string>
  readonly out: string
  readonly cache: string
}

/** What a scene is filmed from. */
type Take = Data.TaggedEnum<{
  Page: { readonly file: string }
  Footage: { readonly file: string }
}>
const Take = Data.taggedEnum<Take>()

type Code = Extract<Scene, { readonly _tag: "Code" }>
type Shot = Extract<Scene, { readonly _tag: "Shot" }>

// ---------------------------------------------------------------------------
// Pure planning
// ---------------------------------------------------------------------------

/** The director's video picks, in order, while the budget lasts. */
export const filmed = (
  wanted: ReadonlyArray<boolean>,
  lengths: ReadonlyArray<number>,
  budget: number,
): ReadonlyArray<boolean> =>
  A.mapAccum(A.zip(wanted, lengths), budget, (left, [wants, length]) =>
    wants && length <= left ? ([left - length, true] as const) : ([left, false] as const),
  )[1]

const dedent = (lines: ReadonlyArray<string>): ReadonlyArray<string> => {
  const indent = A.reduce(
    A.filter(lines, (line) => line.trim() !== ""),
    Infinity,
    (least, line) => Math.min(least, line.length - line.trimStart().length),
  )
  return A.map(lines, (line) => line.slice(Number.isFinite(indent) ? indent : 0))
}

const language = (file: string) =>
  Match.value(file.slice(file.lastIndexOf(".") + 1)).pipe(
    Match.when("tsx", () => "tsx"),
    Match.when("json", () => "json"),
    Match.when("md", () => "md"),
    Match.when("css", () => "css"),
    Match.orElse(() => "ts"),
  )

/** `75` → `1:15`. */
const clock = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, "0")}`

const minutes = (millis: number) => {
  const total = Math.round(millis / 1000)
  return `${Math.floor(total / 60)}m ${String(total % 60).padStart(2, "0")}s`
}

/** Images come back as bytes, base64 or a link, in whatever format the model likes. */
const MAGIC = [
  [[0x89, 0x50], "image/png"],
  [[0xff, 0xd8], "image/jpeg"],
  [[0x52, 0x49], "image/webp"],
] as const

const mimeOf = (bytes: Uint8Array) =>
  Option.getOrElse(
    A.findFirst(MAGIC, ([magic]) => magic.every((b, i) => bytes[i] === b)),
    () => MAGIC[0],
  )[1]

// ---------------------------------------------------------------------------
// Assets, each cached by what made it
// ---------------------------------------------------------------------------

/** Rate limits and outages back off and try again, up to six times; anything else fails at once. */
const patiently = Retry.effect(
  Schedule.max([Schedule.jittered(Schedule.exponential("2 seconds")), Schedule.recurs(6)]),
)

const bytesOf = (source: ImageSource) =>
  Match.value(source).pipe(
    Match.tag("bytes", (s) => Effect.succeed(s.bytes)),
    Match.tag("base64", (s) => Effect.orDie(Effect.fromResult(Base64.decode(s.base64)))),
    Match.tag("url", (s) =>
      HttpClient.get(s.url).pipe(
        Effect.flatMap((response) => response.arrayBuffer),
        Effect.map((buffer) => new Uint8Array(buffer)),
        Effect.orDie,
      ),
    ),
    Match.exhaustive,
  )

type Voice = Pick<Trailer, "brand" | "cache"> & {
  readonly models: Pick<Trailer["models"], "voice" | "voiceId" | "voiceSpeed">
}

/** A line in the narrator's voice, names respelled the way they sound: the file it is saved in. */
const voiced = (cfg: Voice) => (text: string) =>
  Effect.gen(function* () {
    const request = {
      model: cfg.models.voice,
      voiceId: cfg.models.voiceId,
      speed: cfg.models.voiceSpeed,
      text: spoken(cfg.brand)(text),
    }
    const key = yield* fingerprint(request)
    return yield* cached(`${cfg.cache}/voice/${key}.audio`, (path) =>
      Effect.flatMap(patiently(SpeechSynthesizer.synthesize(request)), (blob) =>
        save(path, blob.bytes),
      ),
    )
  })

const speak = (cfg: Trailer) => (text: string) =>
  text.trim() === ""
    ? Effect.succeed(new Float32Array(0))
    : Effect.flatMap(voiced(cfg)(text), sound)

/** One line as the trailer would say it, saved as `say.mp3`: for trying a respelling in `brand.json`. */
export const say = Effect.fn("say")(function* (
  cfg: Voice & { readonly out: string },
  line: string,
) {
  const fs = yield* FileSystem.FileSystem
  const file = `${cfg.out}/say.mp3`
  yield* fs.copyFile(yield* voiced(cfg)(line), file)
  yield* Effect.logInfo(`said "${spoken(cfg.brand)(line)}"`)
  return file
})

const score = Effect.fn("music")(function* (cfg: Trailer, script: Script, length: number) {
  const total = Math.ceil(length) + 1
  const lift = Math.max(0, total - 8)
  // Some models take the length from the prompt alone, so the prompt spells out the timeline.
  const request = {
    model: cfg.models.music,
    prompt: [
      cfg.brand.music,
      script.music,
      `Instrumental only, no vocals. ${script.bpm} BPM. Exactly ${total} seconds long.`,
      "A soft underscore for a voice-over: sparse, no lead melody competing with speech.",
      `[0:00 - 0:04] Gentle intro.`,
      `[0:04 - ${clock(lift)}] Steady, understated bed under the narrator.`,
      `[${clock(lift)} - ${clock(total)}] Lifts warmly, then ends cleanly on the final beat.`,
    ].join("\n"),
    duration: Duration.seconds(total),
  }
  const key = yield* fingerprint({ ...request, duration: total })
  const file = yield* cached(`${cfg.cache}/music/${key}.audio`, (path) =>
    Effect.flatMap(patiently(MusicGenerator.generate(request)), (result) =>
      save(path, result.primary.audio.bytes),
    ),
  )
  return yield* sound(file)
})

/** The brand's logo as a PNG on plain paper, for an image model to copy exactly. */
const logoPng = (cfg: Trailer) =>
  place(cfg)({ length: 1, tone: "paper", body: Pages.logoSheet(cfg.logo) }).pipe(
    Effect.flatMap((file) => glimpse(file, [0])),
    Effect.flatMap((shots) => Effect.fromOption(A.head(shots))),
    Effect.orDie,
  )

const still = Effect.fn("still")(function* (cfg: Trailer, shot: Shot) {
  const request = {
    model: cfg.models.image,
    prompt: shot.logo
      ? `${cfg.brand.look} ${shot.picture} The logo in the picture is exactly the one in the reference image: same letters, shapes and colours.`
      : `${cfg.brand.look} ${shot.picture}`,
    aspectRatio: "16:9",
    resolution: "2K",
  } as const
  const key = yield* fingerprint({ ...request, logo: shot.logo ? cfg.logo : "" })
  const generated = shot.logo
    ? Effect.flatMap(logoPng(cfg), (bytes) =>
        ImageGenerator.edit({
          ...request,
          images: [{ _tag: "bytes", bytes, mimeType: "image/png" }],
        }),
      )
    : ImageGenerator.generate(request)
  return yield* cached(`${cfg.cache}/stills/${key}.img`, (path) =>
    patiently(generated).pipe(
      Effect.flatMap((response) =>
        Option.match(A.head(response.images), {
          onNone: () => Effect.die(new Error("the image model returned no image")),
          onSome: (image) => bytesOf(image.image),
        }),
      ),
      Effect.flatMap((bytes) => save(path, bytes)),
    ),
  )
})

/** The job's ref is kept beside the clip: a rerun collects a render in flight instead of paying again. */
const clip = Effect.fn("clip")(function* (cfg: Trailer, image: string, shot: Shot, length: number) {
  const fs = yield* FileSystem.FileSystem
  const bytes = yield* Effect.orDie(fs.readFile(image))
  // Video models render 5 seconds and up; a shorter scene takes the start of the clip.
  const seconds = Math.max(5, Math.ceil(length))
  const request = {
    model: cfg.models.video,
    prompt: `${shot.movement} ${shot.picture}`,
    inputs: [VideoInput.FirstFrame({ image: { _tag: "bytes", bytes, mimeType: mimeOf(bytes) } })],
    duration: Duration.seconds(seconds),
    aspectRatio: "16:9",
    resolution: "720p",
  } as const
  const key = yield* fingerprint({ ...request, inputs: image, duration: seconds })
  return yield* cached(`${cfg.cache}/clips/${key}.mp4`, (path) =>
    Effect.gen(function* () {
      const ref = yield* cachedJson(
        `${path}.job.json`,
        VideoGenerator.VideoJobRef,
        patiently(VideoGenerator.submit(request)),
      )
      yield* Effect.logInfo(`clip submitted: ${ref.id}`)
      const response = yield* VideoGenerator.collect(ref)
      const video = yield* Option.match(A.head(response.videos), {
        onNone: () => Effect.die(new Error("the video model returned no video")),
        onSome: Effect.succeed,
      })
      yield* save(path, yield* VideoGenerator.toBytes(video.video))
    }),
  )
})

const highlight = Effect.fn("highlight")(function* (repo: string, scene: Code) {
  const lines = yield* repoLines(repo, scene.file)
  const quoted = dedent(lines.slice(scene.from - 1, scene.to))
  const columns = A.reduce(quoted, 0, (most, line) => Math.max(most, line.trimEnd().length))
  const html = yield* Effect.promise(() =>
    codeToHtml(quoted.join("\n"), {
      lang: language(scene.file),
      theme: "github-dark-default",
      transformers: [
        {
          line(node, line) {
            node.properties["style"] = `--i:${line - 1}`
          },
        },
      ],
    }),
  )
  return { html, columns }
})

// ---------------------------------------------------------------------------
// Takes and segments
// ---------------------------------------------------------------------------

/** Stills go into their page inline: no file URL, no guessing a type from an extension. */
const dataUrl = (file: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => Effect.orDie(fs.readFile(file))).pipe(
    Effect.map((bytes) => `data:${mimeOf(bytes)};base64,${Base64.encode(bytes)}`),
  )

/** A page on disk, named by its content, so its path is a cache key too. */
const place = (cfg: Trailer) => (page: Pages.Page) =>
  Effect.gen(function* () {
    const html = Pages.render(cfg.brand, page)
    const path = yield* Path.Path
    const file = path.resolve(`${cfg.cache}/pages/${yield* fingerprint(html)}.html`)
    yield* saveText(file, html)
    return file
  })

// ---------------------------------------------------------------------------
// Rhythm: transitions and beat kicks
// ---------------------------------------------------------------------------

const DESIGNED: ReadonlyArray<Pages.Transition> = ["mask", "push", "whip"]

/**
 * The transition at each cut: soft dips on the beat, a designed one every
 * fourth cut, rotating so the same idea never comes twice in a row.
 */
export const transitions = (cuts: number): ReadonlyArray<Pages.Transition> =>
  A.makeBy(Math.max(0, cuts), (i) =>
    i % 4 === 2 ? DESIGNED[Math.floor(i / 4) % DESIGNED.length]! : "dip",
  )

/** How hard each kind of page kicks on a full-strength beat. Code barely moves: it is read. */
const PUNCH: Record<Kind, number> = {
  // Text that kicks on the beat is hard to read: only pictures move with the music.
  Title: 0,
  Feature: 0,
  Code: 0,
  Motion: 0,
  Shot: 0.012,
  Demo: 0,
  Outro: 0,
}

/** The beats inside a cue, in the cue's own seconds. */
export const beatsWithin = (beats: ReadonlyArray<Beat>, cue: Cue): ReadonlyArray<Beat> =>
  A.filterMap(beats, (b) =>
    b.at >= cue.start && b.at < cue.start + cue.length
      ? Result.succeed({ at: b.at - cue.start, strength: b.strength })
      : Result.failVoid,
  )

/** What a page wears besides its content: its cuts, its beats and the chrome. */
type Decor = Pick<Pages.Page, "enter" | "exit" | "beats" | "punch" | "chrome" | "captions">

/** A scene's narration as on-screen phrases, timed from its own audio, in page seconds. */
const captionsFor = (text: string, pcm: Float32Array, cue: Cue): ReadonlyArray<Phrase> => {
  const span = speechSpan(pcm, HOUSE.rate, HOUSE.channels)
  return phrases(
    wordTimes(text, { start: LEAD_IN + span.start, end: LEAD_IN + span.end }),
    cue.length - 0.1,
  )
}

const pad = (n: number) => String(n).padStart(2, "0")

type Planned = {
  readonly scene: Scene
  readonly cue: Cue
  readonly video: boolean
  readonly decor: Decor
}

const take =
  (cfg: Trailer) =>
  ({ scene, cue, video, decor }: Planned) => {
    const page = (
      body: Pages.Html,
      extra: Partial<Pick<Pages.Page, "tone" | "css" | "frames">> = {},
    ) =>
      Effect.map(
        place(cfg)({ length: cue.length, tone: "paper", body, ...extra, ...decor }),
        (file): Take => Take.Page({ file }),
      )
    return Match.value(scene).pipe(
      Match.tag("Title", (s) => page(Pages.poster(s, cfg.logo))),
      Match.tag("Feature", (s) => page(Pages.feature(s))),
      Match.tag("Code", (s) =>
        Effect.flatMap(highlight(cfg.repo, s), ({ html, columns }) =>
          page(Pages.code(s, html, columns, cue.length)),
        ),
      ),
      // The approved draft is kept: the same idea at the same length is never drawn again.
      Match.tag("Motion", (s) =>
        fingerprint({ s, length: cue.length, model: cfg.models.director, brand: cfg.brand }).pipe(
          Effect.flatMap((key) =>
            cachedJson(
              `${cfg.cache}/motion/${key}.json`,
              Schema.NullOr(Draft),
              Effect.map(
                animate({
                  idea: s.idea,
                  voice: s.voice,
                  length: cue.length,
                  brand: cfg.brand,
                  model: cfg.models.director,
                  place: place(cfg),
                }),
                Option.getOrNull,
              ),
            ),
          ),
          Effect.flatMap((draft) =>
            draft === null
              ? page(Pages.title("", s.voice === "" ? s.idea : s.voice))
              : page(motionPage(draft, cue.length).body, { css: draft.css }),
          ),
        ),
      ),
      Match.tag("Shot", (s) =>
        Effect.flatMap(still(cfg, s), (image) =>
          video
            ? Effect.map(clip(cfg, image, s, cue.length), (file): Take => Take.Footage({ file }))
            : Effect.flatMap(dataUrl(image), (url) =>
                page(Pages.still(url, s.caption), { tone: "night" }),
              ),
        ),
      ),
      Match.tag("Demo", (s) =>
        Effect.fromOption(
          A.findFirst(cfg.demos, (d) => d.id === s.demo),
          () => new Error(`No live demo "${s.demo}" in the catalog.`),
        ).pipe(
          Effect.orDie,
          Effect.flatMap((demo) =>
            Effect.flatMap(recorded(cfg, demo), (recording) =>
              page(Pages.demo(demo.url, s.caption), { frames: playback(recording, cue.length) }),
            ),
          ),
        ),
      ),
      Match.exhaustive,
    )
  }

/** A demo is recorded once; delete its folder under `cache/demos/` to record it again. */
const recorded = Effect.fn("demo")(function* (cfg: Trailer, demo: Demo) {
  const path = yield* Path.Path
  const dir = path.resolve(`${cfg.cache}/demos/${yield* fingerprint(demo)}`)
  return yield* cachedJson(`${dir}/recording.json`, Recording, Effect.scoped(record(demo, dir)))
})

/** A take filmed into exactly its cue's length. Cached by take and length. */
const segment = (cfg: Trailer) => (shot: Take, cue: Cue) =>
  Effect.gen(function* () {
    const key = yield* fingerprint({ shot, length: cue.length, house: HOUSE })
    return yield* cached(`${cfg.cache}/segments/${key}.mp4`, (path) =>
      Take.$match(shot, {
        Page: ({ file }) => writeSegment(path, cue.length, film(file, cue.length)),
        Footage: ({ file }) => writeSegment(path, cue.length, held(footage(file))),
      }),
    )
  })

// ---------------------------------------------------------------------------
// The trailer
// ---------------------------------------------------------------------------

const writeScript = (cfg: Trailer, script: Script) =>
  Effect.flatMap(Effect.orDie(Schema.encodeEffect(Script)(script)), (encoded) =>
    saveText(`${cfg.out}/script.json`, `${JSON.stringify(encoded, null, 2)}\n`),
  )

export const trailer = Effect.fn("trailer")(function* (cfg: Trailer) {
  const started = yield* Clock.currentTimeMillis
  const script = yield* Option.match(cfg.script, {
    onSome: Effect.succeed,
    onNone: () =>
      direct({
        repo: cfg.repo,
        release: cfg.release,
        notes: cfg.notes,
        brand: cfg.brand,
        story: cfg.story,
        model: cfg.models.director,
        clips: Math.floor(cfg.videoBudget / 5),
        demos: cfg.demos,
        note: cfg.note,
        since: cfg.since,
      }),
  })
  yield* writeScript(cfg, script)
  yield* Effect.forEach(
    A.filter(cfg.demos, (d) => A.some(script.scenes, (s) => s._tag === "Demo" && s.demo === d.id)),
    reachable,
    { concurrency: "unbounded", discard: true },
  )
  yield* Effect.logInfo(`script: ${script.scenes.length} scenes, ${script.bpm} BPM`)

  const closing = script.outro ?? {
    voice: `This video was made with ${cfg.brand.name}.`,
    callout: "",
  }
  // Two at a time: speech APIs cap concurrent requests per plan, and lines are quick.
  const [voices, outroVoice] = yield* Effect.all([
    Effect.forEach(script.scenes, (scene) => speak(cfg)(scene.voice), { concurrency: 2 }),
    speak(cfg)(closing.voice),
  ])
  const kinds: ReadonlyArray<Kind> = [...A.map(script.scenes, (s) => s._tag), "Outro"]
  const spokenFor = A.map([...voices, outroVoice], seconds)
  const timedAt = (bpm: number) =>
    timeline(A.zipWith(kinds, spokenFor, (kind, spoken) => lengthOf(kind, spoken, bpm)))

  // The music is made for the planned length, then measured: cuts land on its real beats.
  const raw = yield* score(cfg, script, runtime(timedAt(script.bpm)) + 4)
  const pulse = beatMap(raw, HOUSE.rate, HOUSE.channels)
  const music = raw.subarray(Math.round(pulse.phase * HOUSE.rate) * HOUSE.channels)
  const cues = timedAt(60 / pulse.period)
  const total = runtime(cues)
  const moving = filmed(
    A.map(script.scenes, (s) => s._tag === "Shot" && s.video),
    A.map(cues, (c) => c.length),
    cfg.videoBudget,
  )
  yield* Effect.logInfo(
    `timed: ${total.toFixed(1)}s at ${(60 / pulse.period).toFixed(1)} BPM (asked ${script.bpm}), ${A.filter(moving, Boolean).length} video clip(s)`,
  )

  const cuts = transitions(cues.length - 1)
  const decor = (i: number, cue: Cue): Decor => ({
    enter: i === 0 ? "cut" : cuts[i - 1]!,
    exit: cuts[i] ?? "cut",
    beats: beatsWithin(pulse.beats, cue),
    punch: PUNCH[kinds[i]!],
    // The outro shows its own words: no chrome, no captions.
    ...(i < script.scenes.length && {
      chrome: {
        tag: script.release,
        counter: `${pad(i + 1)} / ${pad(script.scenes.length)}`,
      },
      captions: captionsFor(script.scenes[i]!.voice, voices[i]!, cue),
    }),
  })
  const sceneCues = A.take(cues, script.scenes.length)
  const outro = cues[script.scenes.length]!
  const planned = A.map(A.zip(script.scenes, sceneCues), ([scene, cue], i) => ({
    scene,
    cue,
    video: moving[i] ?? false,
    decor: decor(i, cue),
  }))
  const takes = yield* Effect.forEach(planned, take(cfg), { concurrency: 3 })
  // The opening page at frame 0, for platforms that ask for a thumbnail.
  yield* Option.match(A.head(takes), {
    onNone: () => Effect.void,
    onSome: (first) =>
      first._tag === "Page"
        ? Effect.flatMap(glimpse(first.file, [0]), ([png]) =>
            png === undefined ? Effect.void : save(`${cfg.out}/poster.png`, png),
          )
        : Effect.void,
  })
  yield* Effect.logInfo("filming")
  const segments = yield* Effect.forEach(
    A.zip(takes, sceneCues),
    ([shot, cue]) => segment(cfg)(shot, cue),
    { concurrency: 2 },
  )

  const models = A.dedupe([
    ...(Option.isNone(cfg.script) ? [cfg.models.director] : []),
    ...(A.some(script.scenes, (s) => s._tag === "Shot") ? [cfg.models.image] : []),
    ...(A.some(moving, Boolean) ? [cfg.models.video] : []),
    cfg.models.music,
    cfg.models.voice,
  ])
  const elapsed = (yield* Clock.currentTimeMillis) - started
  const stats = `${script.scenes.length + 1} scenes · ${models.length} models · ${minutes(elapsed)} from release notes to film`
  const ending = yield* place(cfg)({
    length: outro.length,
    tone: "paper",
    ...decor(script.scenes.length, outro),
    body: Pages.outro(
      cfg.brand,
      cfg.logo,
      stats,
      Option.liftPredicate(closing.callout.trim(), (callout) => callout !== ""),
    ),
  })
  const last = yield* segment(cfg)(Take.Page({ file: ending }), outro)

  const soundtrack = mix({
    seconds: total,
    rate: HOUSE.rate,
    channels: HOUSE.channels,
    music,
    lines: A.zipWith([...voices, outroVoice], cues, (pcm, cue) => ({
      at: cue.start + LEAD_IN,
      pcm,
    })),
  })
  const file = `${cfg.out}/trailer.mp4`
  yield* assemble(file, [...segments, last], soundtrack)
  return file
})

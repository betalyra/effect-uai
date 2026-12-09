/**
 * Flags, providers and the bootstrap `main`. `run.ts` supplies the platform.
 * Every model is a `provider:model` flag, the browser is `--chrome` or
 * `--cdp`, and everything else is `recipe.ts`.
 */
import {
  Array as A,
  Config,
  Data,
  Effect,
  FileSystem,
  Layer,
  Option,
  Order,
  Path,
  Predicate,
  Schema,
  Stdio,
} from "effect"
import { boolFlag, flagValue, intFlag } from "@effect-uai/recipe-kit/argv"
import { cacheDir, runDir } from "@effect-uai/recipe-kit/output"
import * as Chromium from "./chromium.js"
import { Catalog, type Demo } from "./demos.js"
import { registerCodecs } from "./media.js"
import {
  imageGenerator,
  languageModel,
  musicGenerator,
  parseModelSpec,
  speechSynthesizer,
  videoGenerator,
} from "./model.js"
import { say, trailer } from "./recipe.js"
import { Brand, Script } from "./script.js"

const readFlags = Effect.gen(function* () {
  const argv = yield* Effect.flatMap(Stdio.Stdio, (stdio) => stdio.args)
  const flag = (name: string, fallback: string) =>
    Option.getOrElse(flagValue(name, argv), () => fallback)
  return {
    argv,
    repo: flag("repo", "."),
    release: flag("release", "the next release"),
    notes: flag("notes", ".changeset"),
    script: flagValue("script", argv),
    brand: flagValue("brand", argv),
    model: parseModelSpec(flag("model", "google:gemini-4-neon")),
    image: parseModelSpec(flag("image-model", "google:gemini-3-pro-image")),
    video: parseModelSpec(flag("video-model", "fal:blackforestlabs/flux-3-max/image-to-video")),
    music: parseModelSpec(flag("music-model", "google:lyria-3.5")),
    voice: parseModelSpec(flag("voice-model", "elevenlabs:eleven_v4")),
    // The brand's narrator unless named here.
    voiceId: flagValue("voice", argv),
    voiceSpeed: Number(flag("voice-speed", "1.1")),
    videoBudget: boolFlag("no-video", argv) ? 0 : intFlag("video-budget", argv, 10),
    chrome: flagValue("chrome", argv),
    cdp: flagValue("cdp", argv),
    demos: flagValue("demos", argv),
    note: flagValue("note", argv),
    brief: flagValue("brief", argv),
    since: flagValue("since", argv),
    say: flagValue("say", argv),
  }
})

type Flags = Effect.Success<typeof readFlags>

/** A file, or every changeset in a directory (its README aside), oldest name first. */
const readNotes = Effect.fn("notes")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem
  const info = yield* fs.stat(path)
  const read = (file: string) =>
    Effect.map(fs.readFileString(`${path}/${file}`), (text) => `## ${file}\n\n${text.trim()}`)
  return yield* info.type === "Directory"
    ? fs.readDirectory(path).pipe(
        Effect.map((files) =>
          A.sort(
            A.filter(files, (f) => f.endsWith(".md") && f !== "README.md"),
            Order.String,
          ),
        ),
        Effect.flatMap((files) => Effect.forEach(files, read)),
        Effect.map((parts) => parts.join("\n\n")),
      )
    : fs.readFileString(path)
})

/** brand.json is yours and not committed: a fresh clone has only the example. */
class NoBrand extends Data.TaggedError("NoBrand")<{ readonly dir: string }> {
  override get message() {
    return `No brand.json in ${this.dir}. Copy brand.example.json to brand.json there and make it yours: name, colours, music, the narrator's "voice" id. brand.json is gitignored.`
  }
}

const readBrand = Effect.fn("brand")(function* (dir: Option.Option<string>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* Option.match(dir, {
    onSome: Effect.succeed,
    onNone: () => path.fromFileUrl(new URL("./brand", import.meta.url)),
  })
  if (!(yield* fs.exists(`${root}/brand.json`))) return yield* new NoBrand({ dir: root })
  const [brand, logo, story] = yield* Effect.all([
    Effect.flatMap(
      fs.readFileString(`${root}/brand.json`),
      Schema.decodeEffect(Schema.fromJsonString(Brand)),
    ),
    fs.readFileString(`${root}/logo.svg`),
    fs.readFileString(`${root}/story.md`),
  ])
  return { brand, logo, story }
})

/** No catalog, no demos: the director is told there are none. */
const readDemos = (file: Option.Option<string>) =>
  Option.match(file, {
    onNone: () => Effect.succeed<ReadonlyArray<Demo>>([]),
    onSome: (path) =>
      Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(path)).pipe(
        Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Catalog))),
      ),
  })

const readScript = (file: Option.Option<string>) =>
  Option.match(file, {
    onNone: () => Effect.succeedNone,
    onSome: (path) =>
      Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(path)).pipe(
        Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Script))),
        Effect.asSome,
      ),
  })

/** A provider's refusal carries its response body in `raw`: show it, it says what to fix. */
const explain = (error: unknown) =>
  Predicate.hasProperty(error, "raw") && Predicate.hasProperty(error, "provider")
    ? Effect.logError(`${String(error.provider)} said: ${JSON.stringify(error.raw).slice(0, 800)}`)
    : Effect.void

const providers = (flags: Flags) =>
  Layer.mergeAll(
    languageModel(flags.model),
    imageGenerator(flags.image),
    videoGenerator(flags.video),
    musicGenerator(flags.music),
    speechSynthesizer(flags.voice),
    Chromium.layer({ binary: flags.chrome, endpoint: flags.cdp }),
  )

class NoVoice extends Data.TaggedError("NoVoice") {
  override get message() {
    return 'No narrator voice: pass --voice <id>, set RELEASE_TRAILER_VOICE, or add "voice" to brand.json. An ElevenLabs Voice Library voice has to be added to your account first.'
  }
}

/** The narrator's voice id: the flag, then the environment, then the brand. */
const voiceOf = (flags: Flags, brand: Brand) =>
  Effect.flatMap(Config.option(Config.String("RELEASE_TRAILER_VOICE")), (env) =>
    A.findFirst(
      A.getSomes([flags.voiceId, env, Option.fromUndefinedOr(brand.voice)]),
      (id) => id.trim() !== "",
    ).pipe(
      Effect.fromOption,
      Effect.mapError(() => new NoVoice()),
    ),
  )

const models = (flags: Flags, voiceId: string) => ({
  director: flags.model.model,
  image: flags.image.model,
  video: flags.video.model,
  music: flags.music.model,
  voice: flags.voice.model,
  voiceId,
  voiceSpeed: flags.voiceSpeed,
})

/** `--say "a line"`: only the narrator, to hear how a name comes out before a whole run. */
const rehearse = (flags: Flags, brand: Brand, voiceId: string, line: string) =>
  Effect.gen(function* () {
    const out = yield* runDir("release-trailer", flags.argv)
    const file = yield* say(
      {
        brand,
        cache: cacheDir("release-trailer", flags.argv),
        models: models(flags, voiceId),
        out,
      },
      line,
    ).pipe(Effect.tapError(explain), Effect.provide(speechSynthesizer(flags.voice)))
    yield* Effect.logInfo(`listen: ${file}`)
  })

export const main = Effect.gen(function* () {
  const flags = yield* readFlags
  yield* registerCodecs
  const { brand, logo, story } = yield* readBrand(flags.brand)
  // Before anything is paid for: a run without a narrator would fail at its first line.
  const voiceId = yield* voiceOf(flags, brand)
  if (Option.isSome(flags.say)) return yield* rehearse(flags, brand, voiceId, flags.say.value)
  const script = yield* readScript(flags.script)
  const demos = yield* readDemos(flags.demos)
  const brief = yield* Option.match(flags.brief, {
    onNone: () => Effect.succeedNone,
    onSome: (path) =>
      Effect.asSome(Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(path))),
  })
  // The brief file and the one-line note reach the director as one word from the team.
  const guidance = A.getSomes([brief, flags.note]).join("\n\n")
  // A given script needs no notes: nothing is directed.
  const notes = Option.isSome(script) ? "" : yield* readNotes(flags.notes)
  const out = yield* runDir("release-trailer", flags.argv)

  const file = yield* trailer({
    repo: flags.repo,
    release: flags.release,
    notes,
    brand,
    logo,
    story,
    models: models(flags, voiceId),
    videoBudget: flags.videoBudget,
    script,
    demos,
    note: Option.liftPredicate(guidance, (text) => text.trim() !== ""),
    since: flags.since,
    out,
    cache: cacheDir("release-trailer", flags.argv),
  }).pipe(Effect.tapError(explain), Effect.provide(providers(flags)))

  yield* Effect.logInfo(`trailer: ${file}`)
})

/**
 * The director. An agent reads the release notes, looks the features up in
 * the repo with two tools, and then writes the script as structured output.
 * Every line of code the script quotes is checked against its file before
 * the script is accepted, so the trailer never shows code that isn't there.
 */
import {
  Array as A,
  Data,
  Effect,
  FileSystem,
  Match,
  Option,
  Path,
  Result,
  Schema,
  Stream,
  pipe,
} from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import * as Items from "@effect-uai/core/Items"
import { type LanguageModel, streamTurn } from "@effect-uai/core/LanguageModel"
import * as Loop from "@effect-uai/core/Loop"
import * as StructuredFormat from "@effect-uai/core/StructuredFormat"
import * as Tool from "@effect-uai/core/Tool"
import * as Toolkit from "@effect-uai/core/Toolkit"
import * as Turn from "@effect-uai/core/Turn"
import { type AskError, ask } from "./ask.js"
import type { Demo } from "./demos.js"
import { type Brand, type Scene, Script } from "./script.js"

export type Brief = {
  readonly repo: string
  readonly release: string
  readonly notes: string
  readonly brand: Brand
  /** The brand story: who watches, what the product stands for, its names, how it sounds. */
  readonly story: string
  readonly model: string
  /** How many shots may become video. */
  readonly clips: number
  readonly demos: ReadonlyArray<Demo>
  /** A word from the team for this trailer only, such as an event to invite viewers to. */
  readonly note: Option.Option<string>
  /** The release before this one, so "new" has a reference point. */
  readonly since: Option.Option<string>
}

// ---------------------------------------------------------------------------
// The repo, read-only
// ---------------------------------------------------------------------------

export class Unreadable extends Data.TaggedError("Unreadable")<{
  readonly file: string
  readonly reason: string
}> {}

/** A repo file's lines. Paths that leave the repo are refused. */
export const repoLines = Effect.fn("repo.read")(function* (repo: string, file: string) {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const full = path.resolve(repo, file)
  const text = yield* Match.value(path.relative(repo, full)).pipe(
    Match.when(
      (relative) => relative.startsWith(".."),
      () => Effect.fail(new Unreadable({ file, reason: "outside the repository" })),
    ),
    Match.when(
      (relative) => PRIVATE.test(relative),
      () => Effect.fail(new Unreadable({ file, reason: "private" })),
    ),
    Match.orElse(() =>
      Effect.mapError(
        fs.readFileString(full),
        () => new Unreadable({ file, reason: "no such file" }),
      ),
    ),
  )
  return text.split("\n")
})

const numbered = (lines: ReadonlyArray<string>, from: number) =>
  A.map(lines, (line, i) => `${String(from + i).padStart(5)}  ${line}`).join("\n")

const READ_LIMIT = 200
/** Files the director never reads: environment and key material. */
const PRIVATE = /(^|\/)(\.env[^/]*|[^/]*\.(pem|key|p12))$/

/** Every tracked file except lockfiles, generated output and private files. */
const SEARCHED = [
  ".",
  ":(exclude)*lock*",
  ":(exclude)**/dist/**",
  ":(exclude)output/**",
  ":(exclude)**/.env*",
  ":(exclude)**/*.pem",
  ":(exclude)**/*.key",
]

const searchTool = (repo: string) =>
  Tool.make({
    name: "search_code",
    description:
      "Search every file in the repository with `git grep -E`. Returns up to 40 matches as path:line:text.",
    inputSchema: Tool.fromEffectSchema(
      Schema.Struct({
        pattern: Schema.String.annotate({
          description: "An extended regular expression, e.g. `VideoGenerator\\.submit`.",
        }),
      }),
    ),
    outputSchema: Schema.String,
    run: ({ pattern }) =>
      Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
        spawner.lines(
          ChildProcess.make(
            "git",
            ["grep", "-n", "-I", "-E", "--max-count=5", "-e", pattern, "--", ...SEARCHED],
            { cwd: repo },
          ),
        ),
      ).pipe(
        Effect.map((lines) =>
          A.match(A.take(lines, 40), {
            onEmpty: () => "No matches.",
            onNonEmpty: (shown) => A.map(shown, (line) => line.slice(0, 200)).join("\n"),
          }),
        ),
        Effect.orElseSucceed(() => "No matches."),
      ),
  })

const readTool = (repo: string) =>
  Tool.make({
    name: "read_file",
    description: `Read numbered lines of a repository file, at most ${READ_LIMIT} per call.`,
    inputSchema: Tool.fromEffectSchema(
      Schema.Struct({
        path: Schema.String.annotate({ description: "Repo-relative path." }),
        from: Schema.Int.annotate({ description: "First line, 1-based." }),
        to: Schema.Int.annotate({ description: "Last line, inclusive." }),
      }),
    ),
    outputSchema: Schema.String,
    run: ({ path, from, to }) =>
      repoLines(repo, path).pipe(
        Effect.map((lines) => {
          const first = Math.max(1, from)
          return numbered(lines.slice(first - 1, Math.min(to, first + READ_LIMIT - 1)), first)
        }),
        Effect.catchTag("Unreadable", (e) => Effect.succeed(`Cannot read ${e.file}: ${e.reason}.`)),
      ),
  })

// ---------------------------------------------------------------------------
// Research: tools until the model stops calling them
// ---------------------------------------------------------------------------

const ROUNDS = 14

type State = { readonly history: ReadonlyArray<Items.HistoryItem>; readonly round: number }

class Researched extends Data.TaggedClass("Researched")<{
  readonly history: ReadonlyArray<Items.HistoryItem>
}> {}

const toolkit = (repo: string) => Toolkit.make(searchTool(repo), readTool(repo))

type Step = Loop.Step<Researched | Toolkit.Event<ReturnType<typeof toolkit>>, State>
type StepError = Tool.ToolError | Tool.ToolValidationError | Schema.SchemaError
type StepNeeds = ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path

const finish = (history: ReadonlyArray<Items.HistoryItem>): Stream.Stream<Step> =>
  Stream.concat(Stream.make(Loop.value(new Researched({ history }))), Loop.stop())

const research = (brief: Brief, opening: ReadonlyArray<Items.HistoryItem>) => {
  const tools = toolkit(brief.repo)
  const body = (state: State) =>
    streamTurn({ model: brief.model, history: state.history, tools }).pipe(
      Loop.onTurnComplete((turn): Stream.Stream<Step, StepError, StepNeeds> => {
        const calls = Turn.getToolCalls(turn)
        const finished = A.isReadonlyArrayEmpty(calls)
        // Out of rounds, a turn still asking for tools is dropped: its calls would go unanswered.
        const history = finished ? Turn.appendToHistory(state, turn).history : state.history
        return finished || state.round >= ROUNDS
          ? finish(history)
          : Toolkit.run(tools, calls).pipe(
              Toolkit.next(tools, { ...state, round: state.round + 1 }, turn),
            )
      }),
    )
  return pipe(
    { history: opening, round: 0 },
    Loop.loop(body),
    Stream.tap((event) =>
      event._tag === "Output" ? Effect.logInfo(`director: ${event.tool}`) : Effect.void,
    ),
    Stream.filter((event): event is Researched => event instanceof Researched),
    Stream.runLast,
    Effect.map(Option.match({ onNone: () => opening, onSome: (r) => r.history })),
  )
}

// ---------------------------------------------------------------------------
// Writing, checked against the repo
// ---------------------------------------------------------------------------

const CODE_LINES = 16

type Code = Extract<Scene, { readonly _tag: "Code" }>

/** The first rule a quote breaks, if any. */
/** Characters a quoted line may run to, once its common indent is gone: what fits the window. */
const CODE_WIDTH = 76

/** The widest line of a quote, measured without the indent all its lines share. */
const widest = (quoted: ReadonlyArray<string>): number => {
  const solid = A.filter(quoted, (line) => line.trim() !== "")
  const indent = A.reduce(solid, Infinity, (least, l) =>
    Math.min(least, l.length - l.trimStart().length),
  )
  return A.reduce(solid, 0, (most, l) => Math.max(most, l.trimEnd().length - indent))
}

const quoteProblem = (scene: Code, lines: ReadonlyArray<string>): Option.Option<string> =>
  pipe(
    [
      [
        scene.from >= 1 && scene.to >= scene.from && scene.to <= lines.length,
        `is not a range in a ${lines.length}-line file`,
      ],
      [scene.to - scene.from + 1 <= CODE_LINES, `quotes more than ${CODE_LINES} lines`],
      [
        widest(lines.slice(scene.from - 1, scene.to)) <= CODE_WIDTH,
        `has lines wider than ${CODE_WIDTH} characters, which do not fit on screen; pick a narrower excerpt`,
      ],
    ] as const,
    A.findFirst(([holds]) => !holds),
    Option.map(([, why]) => `${scene.file}:${scene.from}-${scene.to} ${why}.`),
  )

/** What is wrong with a scene that points at something real: a quote, or a demo. */
const fault = (brief: Brief) => (scene: Scene) =>
  Match.value(scene).pipe(
    Match.tag("Code", (s) =>
      repoLines(brief.repo, s.file).pipe(
        Effect.map((lines) => quoteProblem(s, lines)),
        Effect.catchTag("Unreadable", (e) => Effect.succeedSome(`${e.file}: ${e.reason}.`)),
      ),
    ),
    Match.tag("Demo", (s) =>
      Effect.succeed(
        A.some(brief.demos, (d) => d.id === s.demo)
          ? Option.none()
          : Option.some(`There is no live demo "${s.demo}".`),
      ),
    ),
    Match.orElse(() => Effect.succeedNone),
  )

const scriptFormat = StructuredFormat.fromEffectSchema(Script)

const write = (
  brief: Brief,
  history: ReadonlyArray<Items.HistoryItem>,
  tries: number,
): Effect.Effect<Script, AskError, LanguageModel | FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const [script, turn] = yield* ask(history, brief.model, scriptFormat)
    const verdicts = yield* Effect.forEach(script.scenes, fault(brief))
    const problems = [...A.getSomes(verdicts), ...missingDemos(brief, script)]
    return yield* Match.value({ problems, tries }).pipe(
      Match.when({ problems: A.isReadonlyArrayEmpty }, () => Effect.succeed(script)),
      // Out of tries: keep the script, without the scenes that are wrong.
      Match.when({ tries: (n) => n <= 1 }, () =>
        Effect.as(Effect.logWarning(`dropped scenes: ${problems.join(" ")}`), {
          ...script,
          scenes: A.filter(script.scenes, (_, i) => Option.isNone(verdicts[i]!)),
        }),
      ),
      Match.orElse(() =>
        write(
          brief,
          Turn.appendToHistory({ history }, turn, [
            Items.userText(
              `The script needs fixing:\n${problems.join("\n")}\nCheck again and return the whole corrected script.`,
            ),
          ]).history,
          tries - 1,
        ),
      ),
    )
  })

// ---------------------------------------------------------------------------
// The brief
// ---------------------------------------------------------------------------

const since = (brief: Brief) =>
  Option.match(brief.since, {
    onNone: () => "",
    onSome: (previous) => ` Everything in the release notes is new since ${previous}.`,
  })

const system = (
  brief: Brief,
) => `You write and direct a 45 to 60 second trailer for ${brief.release} of ${brief.brand.name}: ${brief.brand.about}${since(brief)}

The brand story at the end says who watches, what ${brief.brand.name} stands for, its names and how it sounds. Everything you write fits it. The viewers are scrolling a feed and you have five seconds of their attention: they should leave knowing what they can build now that they could not before, and that the code for it is clean.

First, research. Start with the sources the brand story names, then use search_code and read_file to understand the changes from a user's side: read the examples and docs that use them, and find short excerpts that show how little code a developer writes. Read every line before you quote it. Stop calling tools once you know enough; a dozen calls is plenty.

Then you will be asked for the script. Tell it like this:
- Start from the viewer. What do they want to build? The release makes that easier: say how, in their words. Never start from an API name.
- Assume the viewer has never heard of ${brief.brand.name}, nor of any other project you name. Introduce each the first time it comes up, in a few words of who makes it and what it does. Never lean on a word the viewer cannot picture (state, layer, fold, stream, schema, "on both ends") without saying what it gets them; a concrete example beats an abstraction (a chat window that shows a clip as it renders, not "media to the frontend").
- Pick the two or three changes that matter most to a developer and tell those well. Leave the rest out; a trailer is not a changelog.
- Each change gets a beat: a Feature says what you can now do, in plain words, and then proof follows: real Code, a live Demo, or a Motion diagram.
- Code is the proof that the design is clean. Quote the lines a developer writes and would be proud of: the heart of a pipeline, a component, a recipe's main function, something that reads almost like a sentence. Leave out plumbing (imports, type annotations, error logging, providing services, config). Never quote the same shape repeated (four handlers that look alike read as boilerplate); never show two ideas at once. 5 to 10 lines, each under ${CODE_WIDTH} characters; exact line numbers. It has to make sense to someone who has never seen the project: no app-specific types or nested generics. Search the examples and recipes; there is usually a cleaner excerpt than the first one you find. Its narration says what those lines do for you, in plain words.
- Demos are the strongest proof: they are the real apps running.
- A Feature may carry one device beside its headline: a Terminal typing a command, a Strike (the old way struck through, the new way typed under it), a Chat, a Counter, or a Stamp. Use one only when it adds an idea or a dry joke, two or three in a whole trailer at most.
- ${demoList(brief.demos)}
- Motion scenes explain one idea as an animated diagram, seen from the developer's side (what they write, what they get), not the wire.
- ${brief.clips === 0 ? "Shots are generated stills: use one only when it is itself proof of something in the release, never as decoration, and none may set video: true." : `Shots are generated stills: use one only when it is itself proof of something in the release (generated footage for a video feature, say so in the caption), never as decoration; usually no Shot is better. At most ${brief.clips} may set video: true.`}
- Open with a Title that names ${brief.brand.name} in its headline or kicker, and whose first line of narration says ${brief.brand.name} aloud and what it is, in plain words: the viewer must know within seconds whose release this is and what the product does. The headline is the promise, not a list; the lede under it says what ${brief.brand.name} is. End with the outro: its voice says this video was made with ${brief.brand.name}, and its callout is an invitation only if the team's note gives you one. Let your last scene lead into it.
- Keep the screen sparse: a headline and at most two short points per Feature. The narration carries the rest.

The narration is one voice talking to "you" across the scenes: one sentence per scene, at most 14 words, lively, confident and concrete, with some momentum from line to line, and room for one dry joke. Read every line aloud: would a senior engineer say it, excited, to a colleague, or does it sound like a product video? Rewrite anything that sounds like a product video.
Never: lists of three, in narration or on screen; "From X to Y" or "X, reimagined" taglines; rhetorical questions; "Introducing", "Meet", "Say hello to"; version numbers spoken aloud; internal API names on screen outside code (say what they do); the words "seamless", "effortless", "powerful", "robust", "unlock", "supercharge", "brings", "ships", "primitives", "leverage", "game-changer", "next-level"; repeating what is written on screen.

Brand story:

${brief.story}`

const demoList = (demos: ReadonlyArray<Demo>) =>
  A.match(demos, {
    onEmpty: () => "There are no live demos: write no Demo scenes.",
    onNonEmpty: (all) =>
      `Live demos you can show, each at most once. Those marked MUST SHOW have to be in the trailer. Narrate what a demo proves, never what happens in it:\n${A.map(
        all,
        (d) =>
          `    - ${d.id}${d.must === true ? " (MUST SHOW)" : ""}: ${d.shows}${d.point === undefined ? "" : ` It proves: ${d.point}`}`,
      ).join("\n")}`,
  })

/** Demos the catalog says must be shown but the script leaves out. */
const missingDemos = (brief: Brief, script: Script) =>
  A.filterMap(brief.demos, (d) =>
    d.must === true && !A.some(script.scenes, (s) => s._tag === "Demo" && s.demo === d.id)
      ? Result.succeed(`The live demo "${d.id}" must be in the trailer.`)
      : Result.failVoid,
  )

const FACT_CHECK = `Now review that script as a sceptical senior engineer who knows this codebase and hates product videos. Go through every line on screen and every line of narration:
- Is it literally true of the code you read? Rewrite anything that overstates, above all absolutes ("zero", "no code", "without touching", "any", "every", "instantly", "automatically"), into the true, smaller claim.
- Could a viewer confuse the product with the library it is built on, or with a neighbouring project the brand story names? Make it unmistakable.
- Would someone who has never heard of the product follow every line? Where one needs context they lack, add it in a few words or say it more concretely.
- Does it sound like a generic product video, or name internal APIs outside code? Say it plainly instead.
- Is the code excerpt the cleanest one that proves the point, or boilerplate?
Return the whole corrected script.`

export const direct = Effect.fn("director")(function* (brief: Brief) {
  const history = yield* research(brief, [
    Items.systemText(system(brief)),
    Items.userText(
      [
        ...Option.match(brief.note, {
          onNone: () => [],
          onSome: (note) => [
            "Guidance from the team for this trailer. Follow its priorities, its facts and any exact wording it gives (a callout, say). How to tell it, the scenes, their order, the lines and the code, is your call.",
            "",
            note,
            "",
          ],
        }),
        `Release notes for ${brief.release}:`,
        "",
        brief.notes,
      ].join("\n"),
    ),
  ])
  const asked = [...history, Items.userText("Now write the script.")]
  const draft = yield* write(brief, asked, 3)
  // A second read, as its harshest reviewer: claims that are not literally true go.
  const encoded = yield* Effect.orDie(Schema.encodeEffect(Script)(draft))
  const checked = yield* write(
    brief,
    [...asked, Items.assistantText(JSON.stringify(encoded)), Items.userText(FACT_CHECK)],
    2,
  )
  yield* Effect.logInfo("director: script fact-checked")
  return checked
})

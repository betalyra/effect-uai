/**
 * Headless Chromium as a Layer. Building it launches the browser and
 * connects; closing its scope kills the process. The recipe only ever sees
 * the generic `Browser`, so `--cdp` swaps in a browser you run yourself
 * (a container, a hosted endpoint) without touching anything else.
 */
import {
  Data,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Option,
  Schema,
  type Scope,
  Stream,
} from "effect"
import { HttpClient } from "effect/http"
import { ChildProcess, type ChildProcessSpawner } from "effect/process"
import { layer as cdpLayer } from "@effect-uai/browser/Connect"

export class ChromiumUnavailable extends Data.TaggedError("ChromiumUnavailable")<{
  readonly reason: string
}> {
  override get message() {
    return this.reason
  }
}

const CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
]

/** Port 0 lets Chrome pick one and print it, so two runs never collide. */
const FLAGS = [
  "--headless",
  "--remote-debugging-port=0",
  "--no-first-run",
  "--no-default-browser-check",
  "--hide-scrollbars",
  "--mute-audio",
  "--force-color-profile=srgb",
  "--font-render-hinting=none",
  "--disable-background-timer-throttling",
  "--disable-renderer-backgrounding",
  "--disable-backgrounding-occluded-windows",
]

const LISTENING = /^DevTools listening on (ws:\/\/\S+)/

const installed = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const found = yield* Effect.findFirst(CANDIDATES, (path) =>
    fs.exists(path).pipe(Effect.orElseSucceed(() => false)),
  )
  return yield* Option.match(found, {
    onSome: Effect.succeed,
    onNone: () =>
      Effect.fail(
        new ChromiumUnavailable({
          reason: "No Chrome or Chromium found. Pass --chrome <binary> or --cdp <endpoint>.",
        }),
      ),
  })
})

const launch = Effect.fn("chromium.launch")(function* (binary: string) {
  const fs = yield* FileSystem.FileSystem
  const profile = yield* fs.makeTempDirectoryScoped({ prefix: "release-trailer-" })
  const chrome = yield* ChildProcess.make(
    binary,
    [...FLAGS, `--user-data-dir=${profile}`, "about:blank"],
    { stdout: "ignore" },
  )
  const endpoint = yield* Deferred.make<string>()
  // Chrome names its endpoint on stderr. Keep draining after that: a full pipe stalls it.
  yield* chrome.stderr.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.tap((line) =>
      Option.match(Option.fromNullishOr(LISTENING.exec(line)?.[1]), {
        onNone: () => Effect.void,
        onSome: (url) => Deferred.succeed(endpoint, url),
      }),
    ),
    Stream.runDrain,
    Effect.ignore,
    Effect.forkScoped,
  )
  return yield* Deferred.await(endpoint).pipe(
    Effect.timeoutOrElse({
      duration: "20 seconds",
      orElse: () =>
        Effect.fail(new ChromiumUnavailable({ reason: `${binary} never opened a DevTools port.` })),
    }),
  )
})

const VersionInfo = Schema.Struct({ webSocketDebuggerUrl: Schema.String })

/** An `http://host:port` endpoint names its WebSocket on `/json/version`. */
const resolve = (endpoint: string) =>
  endpoint.startsWith("http")
    ? Effect.gen(function* () {
        const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient)
        const response = yield* client.get(`${endpoint.replace(/\/$/, "")}/json/version`)
        const info = yield* Schema.decodeUnknownEffect(VersionInfo)(yield* response.json)
        return info.webSocketDebuggerUrl
      }).pipe(
        Effect.mapError((e) => new ChromiumUnavailable({ reason: `${endpoint}: ${e.message}` })),
      )
    : Effect.succeed(endpoint)

export type ChromiumOptions = {
  readonly binary: Option.Option<string>
  readonly endpoint: Option.Option<string>
}

const endpointOf = (
  options: ChromiumOptions,
): Effect.Effect<
  string,
  ChromiumUnavailable,
  | HttpClient.HttpClient
  | FileSystem.FileSystem
  | ChildProcessSpawner.ChildProcessSpawner
  | Scope.Scope
> =>
  Option.match(options.endpoint, {
    onSome: resolve,
    onNone: () =>
      Option.match(options.binary, { onSome: Effect.succeed, onNone: () => installed }).pipe(
        Effect.flatMap(launch),
        Effect.mapError((e) =>
          e._tag === "ChromiumUnavailable" ? e : new ChromiumUnavailable({ reason: e.message }),
        ),
      ),
  })

export const layer = (options: ChromiumOptions) =>
  Layer.unwrap(Effect.map(endpointOf(options), (endpoint) => cdpLayer({ endpoint })))

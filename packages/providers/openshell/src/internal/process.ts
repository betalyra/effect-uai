import type { ExecInteractiveSession, ExecStreamEvent, SandboxClient } from "@ai-openshell/sdk"
import {
  ExecEvent,
  type CommonSpawnRequest,
  type ProcessHandle,
  type SandboxId,
} from "@effect-uai/core/Sandbox"
import * as SandboxError from "@effect-uai/core/SandboxError"
import {
  Array as A,
  type Cause,
  Clock,
  Duration,
  Effect,
  Option,
  Queue,
  Ref,
  type Scope,
  Stream,
} from "effect"
import { invalid, mapExecError, PROVIDER } from "./errors.js"

/** A sandbox is addressed by name within a workspace. */
export type Target = {
  readonly id: SandboxId
  readonly name: string
  readonly workspace: string
}

/** The sandbox buffers this much unread stdin, then fails the command. */
export const STDIN_LIMIT = 4 * 1024 * 1024

const STDIN_FRAME = 64 * 1024

const argv = (cmd: CommonSpawnRequest["cmd"]) => {
  const command = typeof cmd === "string" ? ["sh", "-c", cmd] : [...cmd]
  return command.length === 0
    ? Effect.fail(invalid("cmd", "argv array must be non-empty"))
    : Effect.succeed(command)
}

type StreamStdin = Stream.Stream<Uint8Array, never, never>

const isStream = (stdin: CommonSpawnRequest["stdin"]): stdin is StreamStdin =>
  stdin !== undefined && typeof stdin !== "string" && !(stdin instanceof Uint8Array)

export const toBytes = (input: string | Uint8Array): Uint8Array =>
  typeof input === "string" ? new TextEncoder().encode(input) : input

/** Consecutive views of at most `size` bytes. Empty input is one empty chunk. */
export const chunksOf = (bytes: Uint8Array, size: number): ReadonlyArray<Uint8Array> =>
  A.makeBy(Math.max(1, Math.ceil(bytes.length / size)), (i) =>
    bytes.subarray(i * size, (i + 1) * size),
  )

const stdinStream = (stdin: CommonSpawnRequest["stdin"]) => {
  if (stdin === undefined) return Effect.succeed<StreamStdin>(Stream.empty)
  if (isStream(stdin)) return Effect.succeed(stdin)
  const bytes = toBytes(stdin)
  return bytes.length > STDIN_LIMIT
    ? Effect.fail(
        invalid(
          "stdin",
          `${bytes.length} bytes exceed the ${STDIN_LIMIT} byte limit; write a file`,
        ),
      )
    : Effect.succeed<StreamStdin>(Stream.succeed(bytes))
}

// A write only fails once the process is gone, which `exit` and `events` report.
const feedStdin = (session: ExecInteractiveSession, stdin: StreamStdin) =>
  Stream.runForEach(stdin, (chunk) =>
    Effect.forEach(
      chunksOf(chunk, STDIN_FRAME),
      (frame) => Effect.try(() => session.write(Buffer.from(frame))),
      { discard: true },
    ),
  ).pipe(Effect.ignore, Effect.andThen(Effect.sync(() => session.close())))

const toExecEvent = (event: ExecStreamEvent, durationMs: number): ExecEvent => {
  if ("type" in event) return ExecEvent.Complete({ exitCode: event.exitCode, durationMs })
  return event.stream === "stdout"
    ? ExecEvent.Stdout({ chunk: event.data })
    : ExecEvent.Stderr({ chunk: event.data })
}

/**
 * Starts a command whose lifetime is the scope. Always the interactive RPC:
 * the gateway only kills the process on cancellation there, and lets a plain
 * exec run on after its caller is gone.
 */
export const openProcess = (
  client: SandboxClient,
  target: Target,
  request: CommonSpawnRequest,
): Effect.Effect<ProcessHandle, SandboxError.SandboxError, Scope.Scope> =>
  Effect.gen(function* () {
    const command = yield* argv(request.cmd)
    const stdin = yield* stdinStream(request.stdin)
    const mapError = mapExecError(target.id)
    const startedAt = yield* Clock.currentTimeMillis

    const controller = yield* Effect.acquireRelease(
      Effect.sync(() => new AbortController()),
      (c) => Effect.sync(() => c.abort()),
    )
    const stopReason = yield* Ref.make(Option.none<SandboxError.SandboxError>())
    const stop = (reason: SandboxError.SandboxError) =>
      Ref.update(
        stopReason,
        Option.orElse(() => Option.some(reason)),
      ).pipe(Effect.andThen(Effect.sync(() => controller.abort())))
    // The SDK reports every abort as "cancelled"; surface why we aborted.
    const explain = (error: SandboxError.SandboxError) =>
      Effect.flatMap(Ref.get(stopReason), (reason) =>
        Effect.fail(Option.getOrElse(reason, () => error)),
      )

    if (request.timeout !== undefined) {
      const budget = Duration.fromInputUnsafe(request.timeout)
      const timedOut = new SandboxError.SandboxTimeout({
        provider: PROVIDER,
        operation: "exec",
        budget,
      })
      yield* Effect.forkScoped(Effect.sleep(budget).pipe(Effect.andThen(stop(timedOut))))
    }

    const session = yield* Effect.tryPromise({
      try: () =>
        client.execInteractive(target.name, command, {
          workspace: target.workspace,
          tty: false,
          noLoginShell: true,
          signal: controller.signal,
          ...(request.cwd === undefined ? {} : { workdir: request.cwd }),
          ...(request.env === undefined ? {} : { environment: { ...request.env } }),
        }),
      catch: mapError,
    }).pipe(Effect.catch(explain))

    yield* Effect.forkScoped(feedStdin(session, stdin))

    // Abandoning the SDK's output iterator kills the process, so a pump owns it
    // and callers may stop reading `events` and resume later.
    const events = yield* Queue.bounded<ExecEvent, SandboxError.SandboxError | Cause.Done>(16)
    yield* Stream.fromAsyncIterable(session.output, mapError).pipe(
      Stream.mapEffect((event) =>
        Effect.map(Clock.currentTimeMillis, (now) => toExecEvent(event, now - startedAt)),
      ),
      Stream.catch((error) => Stream.fromEffect(explain(error))),
      Stream.runIntoQueue(events),
      Effect.forkScoped,
    )
    // Runs before the pump is interrupted, which would otherwise wait for output.
    yield* Effect.addFinalizer(() => Effect.sync(() => controller.abort()))

    return {
      // OpenShell does not expose the process id.
      pid: 0,
      events: Stream.fromQueue(events),
      kill: stop(
        new SandboxError.SandboxExecFailed({
          provider: PROVIDER,
          reason: "the process was killed",
          raw: undefined,
        }),
      ),
      exit: Effect.tryPromise({ try: () => session.done, catch: mapError }).pipe(
        Effect.catch(explain),
        Effect.map((exitCode) => ({ exitCode })),
      ),
    }
  })

export type Collected = {
  readonly exitCode: number
  readonly stdout: Uint8Array
  readonly stderr: Uint8Array
  readonly durationMs: number
}

/** Runs a command to completion and buffers its output. */
export const collect = (
  client: SandboxClient,
  target: Target,
  request: CommonSpawnRequest,
): Effect.Effect<Collected, SandboxError.SandboxError> =>
  Effect.gen(function* () {
    const process = yield* openProcess(client, target, request)
    const events = yield* Stream.runCollect(process.events)
    const complete = yield* Effect.fromOption(A.findLast(events, ExecEvent.$is("Complete"))).pipe(
      Effect.mapError(
        () =>
          new SandboxError.SandboxExecFailed({
            provider: PROVIDER,
            reason: "the command ended without an exit code",
            raw: undefined,
          }),
      ),
    )
    const bytesOf = (tag: "Stdout" | "Stderr") =>
      Buffer.concat(A.flatMap(events, (e) => (e._tag === tag ? [e.chunk] : [])))
    return {
      exitCode: complete.exitCode,
      stdout: bytesOf("Stdout"),
      stderr: bytesOf("Stderr"),
      durationMs: complete.durationMs,
    }
  }).pipe(Effect.scoped)

import {
  ExecEvent as CoreExecEvent,
  Sandbox as CoreSandbox,
  SandboxHostnameAllowlist,
  SandboxSecretInjection,
  SandboxSnapshots,
  SandboxVolumes,
  type BoundSecret,
  type CommonCreateRequest,
  type CommonExecRequest,
  type ExecResult,
  ImageRef,
  type NetworkPolicy,
  type CommonSpawnRequest,
  type ProcessHandle,
  SandboxId,
  type SandboxInstance,
  type SandboxRef,
  type SandboxService,
  SnapshotId,
  VolumeId,
  type VolumeMount,
} from "@effect-uai/core/Sandbox"
import * as SandboxError from "@effect-uai/core/SandboxError"
import * as Memory from "@effect-uai/core/Memory"
import {
  Array as Arr,
  Clock,
  Context,
  Duration,
  Effect,
  Filter,
  Layer,
  Match,
  Option,
  Random,
  Record,
  Redacted,
  Scope,
  Stream,
} from "effect"
import {
  type ExecHandle as MsbExecHandle,
  ExecTimeoutError,
  NetworkPolicy as MsbNetworkPolicy,
  NetworkPolicyBuilder,
  type RestoreBuilder as MsbRestoreBuilder,
  Sandbox as MsbSandbox,
  SandboxAlreadyExistsError,
  SandboxNotFoundError,
  SandboxStillRunningError,
  Snapshot as MsbSnapshot,
  SnapshotNotFoundError,
  Volume as MsbVolume,
  VolumeNotFoundError,
  type ExecEvent as MsbExecEvent,
  type SandboxBuilder as MsbSandboxBuilder,
} from "microsandbox"

const PROVIDER = "microsandbox"

// ---------------------------------------------------------------------------
// Provider-narrowed request types.
//
// Microsandbox swaps a placeholder wherever the guest puts it in a request
// header, so there is no header to pick. `header` is omitted from the typed
// surface and rejected at runtime on the generic one (see `upcastService`).
// ---------------------------------------------------------------------------

export type MicrosandboxBoundSecret = Omit<BoundSecret, "header">

export type MicrosandboxCreateRequest = Omit<CommonCreateRequest, "secrets"> & {
  readonly secrets?: ReadonlyArray<MicrosandboxBoundSecret>
  readonly name?: string
  readonly cpus?: number
  /**
   * Memory size. Accepts a byte count, a {@link Memory.Memory}, or a
   * human string like `"1 GiB"` / `"512 MiB"`. Rounded up to whole
   * MiB at the SDK boundary (microsandbox's builder takes MiB).
   */
  readonly memory?: Memory.Input
  readonly workdir?: string
  readonly user?: string
  readonly maxDuration?: Duration.Input
  readonly idleTimeout?: Duration.Input
  /**
   * Stop any existing sandbox with the same name before creating.
   * `true` = `SIGTERM` with the SDK default grace; `{ graceMs }` =
   * explicit grace before `SIGKILL`. Not available with a snapshot image.
   */
  readonly replace?: boolean | { readonly graceMs: number }
  /**
   * Detach so the sandbox outlives the calling scope. The scope
   * finalizer skips destroy; clean up via {@link Sandbox.destroy}.
   */
  readonly detached?: boolean
}

export type MicrosandboxConfig = {
  /** Default OCI image to use when no `image` is supplied on create. */
  readonly defaultImage?: string
}

/**
 * Microsandbox-narrowed service. `create` accepts the narrowed
 * {@link MicrosandboxCreateRequest}; every other method is identical
 * to the generic {@link SandboxService}.
 */
export type MicrosandboxSandboxService = Omit<SandboxService, "create"> & {
  readonly create: (
    request: MicrosandboxCreateRequest,
  ) => Effect.Effect<SandboxInstance, SandboxError.SandboxError, Scope.Scope>
}

export class MicrosandboxSandbox extends Context.Service<
  MicrosandboxSandbox,
  MicrosandboxSandboxService
>()("@betalyra/effect-uai/providers/microsandbox/MicrosandboxSandbox") {}

// ---------------------------------------------------------------------------
// Effect-native primitives
// ---------------------------------------------------------------------------

/** Random base-36 token, ~8 chars. Stand-in for `Math.random` IDs. */
const randomToken = Random.next.pipe(Effect.map((r) => r.toString(36).slice(2, 10)))

// ---------------------------------------------------------------------------
// Error mapping
// ---------------------------------------------------------------------------

const reasonOf = (e: unknown) => (e instanceof Error ? { reason: e.message } : {})

const createFailed = (e: unknown): SandboxError.SandboxError =>
  new SandboxError.SandboxCreateFailed({ provider: PROVIDER, raw: e, ...reasonOf(e) })

/** Maps failures of a create or lookup of `id`, a sandbox, snapshot or volume. */
const mapLifecycleError =
  (id: string) =>
  (e: unknown): SandboxError.SandboxError =>
    Match.value(e).pipe(
      Match.whenOr(
        Match.instanceOf(SandboxAlreadyExistsError),
        Match.instanceOf(SandboxStillRunningError),
        () => new SandboxError.SandboxAlreadyExists({ provider: PROVIDER, id }),
      ),
      Match.whenOr(
        Match.instanceOf(SandboxNotFoundError),
        Match.instanceOf(SnapshotNotFoundError),
        Match.instanceOf(VolumeNotFoundError),
        () => new SandboxError.SandboxNotFound({ provider: PROVIDER, id }),
      ),
      Match.orElse(createFailed),
    )

const mapExecError = (e: unknown): SandboxError.SandboxError =>
  e instanceof ExecTimeoutError
    ? new SandboxError.SandboxTimeout({
        provider: PROVIDER,
        operation: "exec",
        raw: e,
      })
    : new SandboxError.SandboxExecFailed({
        provider: PROVIDER,
        raw: e,
        ...reasonOf(e),
      })

const mapFsError = (e: unknown): SandboxError.SandboxError =>
  new SandboxError.SandboxExecFailed({
    provider: PROVIDER,
    raw: e,
    ...reasonOf(e),
  })

// ---------------------------------------------------------------------------
// Lifecycle. Handles are bound to one sandbox identity, so an old handle never
// touches a replacement that reused its name.
// ---------------------------------------------------------------------------

const getHandle = (id: string) =>
  Effect.tryPromise({ try: () => MsbSandbox.get(id), catch: mapLifecycleError(id) })

/** Force-stop and remove, in any state. Succeeds if the sandbox is already gone. */
const destroyHandle = (msb: MsbSandbox) =>
  Effect.tryPromise({
    try: () => msb.destroy({ force: true }),
    catch: mapLifecycleError(msb.name),
  }).pipe(Effect.catchTag("SandboxNotFound", () => Effect.void))

const destroyById = (id: SandboxId) =>
  getHandle(id).pipe(
    Effect.flatMap(destroyHandle),
    Effect.catchTag("SandboxNotFound", () => Effect.void),
  )

/** A handle that started a stopped sandbox owns that run and would stop it on release. */
const disown = (msb: MsbSandbox) =>
  Effect.suspend(() =>
    msb.ownsLifecycle
      ? Effect.tryPromise({ try: () => msb.detach(), catch: mapLifecycleError(msb.name) })
      : Effect.void,
  )

/** `ensureRunning` connects to a live sandbox and starts a stopped one; a paused one needs `resume`. */
const wake = (msb: MsbSandbox) =>
  Effect.tryPromise({ try: () => msb.status(), catch: mapLifecycleError(msb.name) }).pipe(
    Effect.flatMap((status) =>
      Effect.tryPromise({
        try: () => (status === "paused" ? msb.resume() : msb.ensureRunning()),
        catch: mapLifecycleError(msb.name),
      }),
    ),
  )

// ---------------------------------------------------------------------------
// Builder pipeline. A `Step` is a builder→builder transformation; the create
// and restore flows each fold their Steps through the initial builder.
// ---------------------------------------------------------------------------

type Step<B> = (b: B) => B

const noop = <B>(b: B): B => b

const when = <A, B>(value: A | undefined, step: (a: A) => Step<B>): Step<B> =>
  value === undefined ? noop : step(value)

const fold = <B>(initial: B, steps: ReadonlyArray<Step<B>>): B =>
  Arr.reduce(steps, initial, (b, step) => step(b))

// ---------------------------------------------------------------------------
// ImageRef → bootable source. `Default` resolves to the layer's
// `defaultImage`; Dockerfile is unsupported.
// ---------------------------------------------------------------------------

type BootSource = Extract<ImageRef, { readonly _tag: "Registry" | "Snapshot" }>

const unsupported = (capability: string, reason: string) =>
  Effect.fail(new SandboxError.SandboxUnsupported({ provider: PROVIDER, capability, reason }))

const resolveSource = (
  image: ImageRef | undefined,
  defaultImage: string | undefined,
): Effect.Effect<BootSource, SandboxError.SandboxError> =>
  Match.value(image ?? ImageRef.Default()).pipe(
    Match.withReturnType<Effect.Effect<BootSource, SandboxError.SandboxError>>(),
    Match.tag("Default", () =>
      defaultImage === undefined
        ? unsupported(
            "image",
            "microsandbox requires an image: pass `image` on the request or set `defaultImage` on the layer config",
          )
        : Effect.succeed(ImageRef.Registry({ ref: defaultImage })),
    ),
    Match.tag("Registry", "Snapshot", (source) => Effect.succeed(source)),
    Match.tag("Dockerfile", () =>
      unsupported("image", "microsandbox accepts OCI registry refs or snapshots, not Dockerfiles"),
    ),
    Match.exhaustive,
  )

// ---------------------------------------------------------------------------
// NetworkPolicy → Step. CIDRs and hostnames both honored.
// ---------------------------------------------------------------------------

const buildPolicy = ({
  hosts = [],
  cidrs = [],
}: Extract<NetworkPolicy, { readonly _tag: "Allowlist" }>) => {
  const withHosts = Arr.reduce(hosts, new NetworkPolicyBuilder().defaultDeny(), (pb, host) =>
    pb.rule((rb) => rb.egress().allowDomain(host)),
  )
  return Arr.reduce(cidrs, withHosts, (pb, cidr) =>
    pb.rule((rb) => rb.egress().allow((d) => d.cidr(cidr))),
  )
}

const networkStep = (policy: NetworkPolicy): Step<MsbSandboxBuilder> =>
  Match.value(policy).pipe(
    Match.withReturnType<Step<MsbSandboxBuilder>>(),
    Match.tag("Open", () => noop),
    Match.tag("Blocked", () => (b) => b.disableNetwork()),
    Match.tag("Allowlist", (allowlist) => (b) => {
      const filtered = b.network((n) => n.policy(buildPolicy(allowlist)))
      // HTTPS allowed only by hostname is denied unless the proxy can read the request's host.
      return Arr.isReadonlyArrayNonEmpty(allowlist.hosts ?? []) ? filtered.interceptTls() : filtered
    }),
    Match.exhaustive,
  )

/** A snapshot can carry its source's policy, so `Open` sets the default policy explicitly. */
const restoreNetworkStep = (policy: NetworkPolicy): Step<MsbRestoreBuilder> =>
  Match.value(policy).pipe(
    Match.withReturnType<Step<MsbRestoreBuilder>>(),
    Match.tag("Open", () => (b) => b.networkPolicy(MsbNetworkPolicy.fromProfiles(["public"]))),
    Match.tag("Blocked", () => (b) => b.disableNetwork()),
    Match.tag("Allowlist", (allowlist) => (b) => b.networkPolicy(buildPolicy(allowlist))),
    Match.exhaustive,
  )

// ---------------------------------------------------------------------------
// Secret / volume / replace Steps. Each item folds into its own Step;
// the create pipeline reduces them through the builder.
// ---------------------------------------------------------------------------

/** Every scope is spelled out so an SDK default can't widen where the real value goes. */
const secretStep =
  (secret: MicrosandboxBoundSecret): Step<MsbSandboxBuilder> =>
  (b) =>
    b.secret((sb) =>
      Arr.reduce(
        secret.hosts,
        sb.env(secret.name).value(Redacted.value(secret.value)),
        (acc, host) => acc.allow(host),
      )
        .requireTlsIdentity(true)
        .substituteInHeaders(true)
        .substituteInQuery(false)
        .substituteInBody(false),
    )

const replaceStep = (replace: MicrosandboxCreateRequest["replace"]): Step<MsbSandboxBuilder> =>
  replace === true
    ? (b) => b.replace()
    : typeof replace === "object"
      ? (b) => b.replaceWithTimeout(replace.graceMs)
      : noop

// ---------------------------------------------------------------------------
// Steps shared by create and restore.
// ---------------------------------------------------------------------------

type DestinationBuilder<B> = {
  readonly cpus: (n: number) => B
  readonly memory: (mib: number) => B
  readonly workdir: (path: string) => B
  readonly user: (user: string) => B
  readonly maxDurationSeconds: (secs: number) => B
  readonly idleTimeoutSeconds: (secs: number) => B
  readonly envs: (vars: Record<string, string>) => B
  readonly volume: (guest: string, configure: Parameters<MsbSandboxBuilder["volume"]>[1]) => B
}

const wholeSeconds = (d: Duration.Input) =>
  Math.ceil(Duration.toMillis(Duration.fromInputUnsafe(d)) / 1000)

const volumeStep =
  <B extends DestinationBuilder<B>>(vol: VolumeMount): Step<B> =>
  (b) =>
    b.volume(vol.mountPath, (m) => (vol.readonly ? m.named(vol.id).readonly() : m.named(vol.id)))

const destinationSteps = <B extends DestinationBuilder<B>>(
  request: MicrosandboxCreateRequest,
): ReadonlyArray<Step<B>> => [
  when(request.cpus, (n) => (b) => b.cpus(n)),
  when(request.memory, (m) => (b) => b.memory(Math.ceil(Memory.toBytes(m) / (1024 * 1024)))),
  when(request.workdir, (p) => (b) => b.workdir(p)),
  when(request.user, (u) => (b) => b.user(u)),
  when(request.maxDuration, (d) => (b) => b.maxDurationSeconds(wholeSeconds(d))),
  when(request.idleTimeout, (d) => (b) => b.idleTimeoutSeconds(wholeSeconds(d))),
  when(request.timeout, (d) => (b) => b.maxDurationSeconds(wholeSeconds(d))),
  when(request.env, (env) => (b) => b.envs({ ...env })),
  ...Arr.map(request.volumes ?? [], (vol) => volumeStep<B>(vol)),
]

// ---------------------------------------------------------------------------
// argv splitter. A string runs through the guest's `sh`, an array is direct
// argv. Empty argv is a typed error.
// ---------------------------------------------------------------------------

const argv = (
  cmd: CommonExecRequest["cmd"],
): Effect.Effect<
  { readonly cmd: string; readonly args: ReadonlyArray<string> },
  SandboxError.SandboxError
> =>
  typeof cmd === "string"
    ? Effect.succeed({ cmd: "sh", args: ["-c", cmd] })
    : Option.match(Arr.head(cmd), {
        onNone: () =>
          Effect.fail(
            new SandboxError.SandboxInvalidRequest({
              provider: PROVIDER,
              param: "cmd",
              reason: "argv array must be non-empty",
            }),
          ),
        onSome: (head) => Effect.succeed({ cmd: head, args: Arr.drop(cmd, 1) }),
      })

// ---------------------------------------------------------------------------
// CommonExecRequest → ExecOptionsBuilder configurator.
// ---------------------------------------------------------------------------

type ExecConfigure = Parameters<MsbSandbox["execWith"]>[1]

const toBuffer = (input: Uint8Array | string) =>
  typeof input === "string" ? Buffer.from(input, "utf-8") : Buffer.from(input)

/**
 * `string` / `Uint8Array` stdin uses one-shot `stdinBytes`; a Stream
 * uses `stdinPipe` and gets fed via `feedStdin` once the handle is open.
 */
const stdinIsStream = (
  stdin: CommonSpawnRequest["stdin"],
): stdin is Stream.Stream<Uint8Array, never, never> =>
  stdin !== undefined && typeof stdin !== "string" && !(stdin instanceof Uint8Array)

const execConfigure =
  (args: ReadonlyArray<string>, request: CommonSpawnRequest): ExecConfigure =>
  (b) => {
    const withArgs = args.length === 0 ? b : b.args([...args])
    const withCwd = request.cwd === undefined ? withArgs : withArgs.cwd(request.cwd)
    const withEnv =
      request.env === undefined
        ? withCwd
        : Record.reduce(request.env, withCwd, (acc, v, k) => acc.env(k, v))
    const withTimeout =
      request.timeout === undefined
        ? withEnv
        : withEnv.timeoutMilliseconds(
            Math.ceil(Duration.toMillis(Duration.fromInputUnsafe(request.timeout))),
          )
    if (request.stdin === undefined) return withTimeout
    if (stdinIsStream(request.stdin)) return withTimeout.stdinPipe()
    return withTimeout.stdinBytes(toBuffer(request.stdin))
  }

// ---------------------------------------------------------------------------
// Stream stdin → SDK `ExecSink`. Takes the writer once, pumps each
// chunk via `sink.write(Buffer)`, closes on stream completion. Errors
// from the SDK side (sink already taken / closed / process exited
// mid-stream) are mapped through {@link mapExecError}. Caller forks
// this against a `Scope` so the pump dies with the spawn.
// ---------------------------------------------------------------------------

const feedStreamStdin = (
  handle: MsbExecHandle,
  stream: Stream.Stream<Uint8Array, never, never>,
): Effect.Effect<void, SandboxError.SandboxError> =>
  Effect.tryPromise({
    try: () => handle.takeStdin(),
    catch: mapExecError,
  }).pipe(
    Effect.flatMap((sink) =>
      sink === null
        ? Effect.fail(
            new SandboxError.SandboxInvalidRequest({
              provider: PROVIDER,
              param: "stdin",
              reason: "stdin sink already taken — the SDK exposes it once per spawn",
            }),
          )
        : Stream.runForEach(stream, (chunk) =>
            Effect.tryPromise({
              try: () => sink.write(Buffer.from(chunk)),
              catch: mapExecError,
            }),
          ).pipe(
            Effect.andThen(
              Effect.tryPromise({
                try: () => sink.close(),
                catch: mapExecError,
              }),
            ),
          ),
    ),
  )

// ---------------------------------------------------------------------------
// MsbExecEvent → Option<CoreExecEvent>. `started` carries the pid but
// downstream observers don't need it — drop via `Option.none()`.
// Duration is precomputed by the caller (Clock-based).
// ---------------------------------------------------------------------------

const execEventFromMsb = (event: MsbExecEvent, durationMs: number): Option.Option<CoreExecEvent> =>
  Match.value(event).pipe(
    Match.discriminators("kind")({
      started: () => Option.none<CoreExecEvent>(),
      stdout: ({ data }) => Option.some(CoreExecEvent.Stdout({ chunk: data })),
      stderr: ({ data }) => Option.some(CoreExecEvent.Stderr({ chunk: data })),
      exited: ({ code }) => Option.some(CoreExecEvent.Complete({ exitCode: code, durationMs })),
    }),
    Match.exhaustive,
  )

const someEvent = Filter.fromPredicateOption((o: Option.Option<CoreExecEvent>) => o)

const eventStream = (handle: AsyncIterable<MsbExecEvent>, startedAt: number) =>
  Stream.fromAsyncIterable(handle, mapExecError).pipe(
    Stream.mapEffect((event) =>
      Effect.map(Clock.currentTimeMillis, (now) => execEventFromMsb(event, now - startedAt)),
    ),
    Stream.filterMap(someEvent),
  )

// ---------------------------------------------------------------------------
// Live SandboxInstance adapter.
// ---------------------------------------------------------------------------

const adaptInstance = (msb: MsbSandbox): SandboxInstance => {
  const id = SandboxId(msb.name)

  const openExecStream = (request: CommonSpawnRequest) =>
    Effect.gen(function* () {
      const { cmd, args } = yield* argv(request.cmd)
      const startedAt = yield* Clock.currentTimeMillis
      // `asyncDispose` alone drops the relay connection but does NOT
      // terminate the guest process — sleep / dev servers / watchers
      // happily keep running. Explicitly kill first; both calls are
      // safe to invoke on an already-exited handle.
      const handle = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => msb.execStreamWith(cmd, execConfigure(args, request)),
          catch: mapExecError,
        }),
        (h) =>
          Effect.tryPromise({
            try: () => h.kill(),
            catch: () => undefined,
          }).pipe(Effect.ignore, Effect.andThen(Effect.promise(() => h[Symbol.asyncDispose]()))),
      )
      // Stream stdin: fork a fiber that drains the user's stream into
      // the SDK's `ExecSink`, closing on completion. Scoped to the
      // caller's scope so it dies if the spawn is interrupted.
      if (stdinIsStream(request.stdin)) {
        yield* Effect.forkScoped(feedStreamStdin(handle, request.stdin))
      }
      return { handle, startedAt }
    })

  return {
    id,

    exec: (request) =>
      Effect.gen(function* () {
        const { cmd, args } = yield* argv(request.cmd)
        const startedAt = yield* Clock.currentTimeMillis
        const output = yield* Effect.tryPromise({
          try: () => msb.execWith(cmd, execConfigure(args, request)),
          catch: mapExecError,
        })
        const completedAt = yield* Clock.currentTimeMillis
        return {
          exitCode: output.code,
          stdout: output.stdout(),
          stderr: output.stderr(),
          durationMs: completedAt - startedAt,
        } satisfies ExecResult
      }),

    execStream: (request) =>
      Stream.unwrap(
        Effect.map(openExecStream(request), ({ handle, startedAt }) =>
          eventStream(handle, startedAt),
        ),
      ),

    spawn: (request) =>
      Effect.map(openExecStream(request), ({ handle, startedAt }): ProcessHandle => ({
        // Microsandbox surfaces pid via the "started" event; the
        // handle exposes no sync getter. Surface 0 until it does.
        pid: 0,
        events: eventStream(handle, startedAt),
        kill: Effect.tryPromise({
          try: () => handle.kill(),
          catch: mapExecError,
        }),
        exit: Effect.tryPromise({
          try: () => handle.wait(),
          catch: mapExecError,
        }).pipe(Effect.map((status) => ({ exitCode: status.code }))),
      })),

    files: {
      read: (path) =>
        Effect.tryPromise({
          try: () => msb.fs().read(path),
          catch: mapFsError,
        }),
      write: (path, contents) =>
        Effect.tryPromise({
          try: () => msb.fs().write(path, contents),
          catch: mapFsError,
        }),
      remove: (path) =>
        Effect.tryPromise({
          try: () => msb.fs().remove(path),
          catch: mapFsError,
        }),
      mkdir: (path) =>
        Effect.tryPromise({
          try: () => msb.fs().mkdir(path),
          catch: mapFsError,
        }),
      list: (path) =>
        Effect.tryPromise({
          try: () => msb.fs().list(path),
          catch: mapFsError,
        }).pipe(Effect.map(Arr.map((e) => ({ path: e.path, kind: e.kind })))),
      exists: (path) =>
        Effect.tryPromise({
          try: () => msb.fs().exists(path),
          catch: mapFsError,
        }),
    },
  }
}

// ---------------------------------------------------------------------------
// Service factory
// ---------------------------------------------------------------------------

/** Dropping either field silently would lose a secret binding or keep the wrong sandbox. */
const rejectOnRestore = (request: MicrosandboxCreateRequest) =>
  Effect.gen(function* () {
    if (Arr.isReadonlyArrayNonEmpty(request.secrets ?? []))
      yield* unsupported(
        "secrets",
        "microsandbox can't bind secrets to a sandbox restored from a snapshot; boot from a registry image instead",
      )
    if (request.replace !== undefined && request.replace !== false)
      yield* unsupported(
        "replace",
        "microsandbox can't replace a sandbox while restoring a snapshot; destroy the existing one first",
      )
  })

const buildService = (config: MicrosandboxConfig): MicrosandboxSandboxService => {
  // Setters validate eagerly and throw, so folding is part of the fallible step.
  const createFromImage = (ref: string, request: MicrosandboxCreateRequest, name: string) =>
    Effect.try({
      try: () =>
        fold(
          MsbSandbox.builder(name)
            .image(ref)
            .detached(request.detached === true),
          [
            ...destinationSteps<MsbSandboxBuilder>(request),
            when(request.network, networkStep),
            ...Arr.map(request.secrets ?? [], secretStep),
            replaceStep(request.replace),
          ],
        ),
      catch: mapLifecycleError(name),
    }).pipe(
      Effect.flatMap((builder) =>
        Effect.tryPromise({ try: () => builder.create(), catch: mapLifecycleError(name) }),
      ),
    )

  const restoreSnapshot = (sid: SnapshotId, request: MicrosandboxCreateRequest, name: string) => {
    const mapError = (e: unknown) =>
      mapLifecycleError(e instanceof SnapshotNotFoundError ? sid : name)(e)
    return Effect.try({
      try: () =>
        fold(MsbSandbox.restore(sid).name(name), [
          ...destinationSteps<MsbRestoreBuilder>(request),
          when(request.network, restoreNetworkStep),
        ]),
      catch: mapError,
    }).pipe(
      Effect.flatMap((builder) =>
        Effect.tryPromise({ try: () => builder.restore(), catch: mapError }),
      ),
    )
  }

  const acquireSandbox = (request: MicrosandboxCreateRequest, name: string) =>
    resolveSource(request.image, config.defaultImage).pipe(
      Effect.flatMap((source) =>
        source._tag === "Registry"
          ? createFromImage(source.ref, request, name)
          : Effect.andThen(
              rejectOnRestore(request),
              Effect.suspend(() => restoreSnapshot(source.id, request, name)),
            ),
      ),
    )

  return {
    create: (request) =>
      Effect.gen(function* () {
        const token = yield* randomToken
        const name = request.name ?? `eff-uai-${token}`
        const msb = yield* Effect.acquireRelease(acquireSandbox(request, name), (handle) =>
          Effect.ignore(request.detached === true ? disown(handle) : destroyHandle(handle)),
        )
        return adaptInstance(msb)
      }),

    // An exec after an idle stop restarts the sandbox under this handle, so
    // ownership is dropped again on scope close.
    attach: (id) =>
      Effect.acquireRelease(getHandle(id).pipe(Effect.tap(wake), Effect.tap(disown)), (handle) =>
        Effect.ignore(disown(handle)),
      ).pipe(Effect.map(adaptInstance)),

    // `list()` is paginated from 0.6 on; walk the cursor so the
    // service contract stays "every visible sandbox".
    list: Effect.gen(function* () {
      const refs: Array<SandboxRef> = []
      let cursor: string | undefined
      while (true) {
        const page = yield* Effect.tryPromise({
          try: () =>
            cursor === undefined
              ? MsbSandbox.list()
              : MsbSandbox.listWith((l) => l.cursor(cursor as string)),
          catch: createFailed,
        })
        refs.push(
          ...Arr.map(page.sandboxes, (h): SandboxRef => ({ id: SandboxId(h.name), name: h.name })),
        )
        if (page.nextCursor === undefined) return refs
        cursor = page.nextCursor
      }
    }),

    destroy: destroyById,

    snapshots: {
      // `SnapshotId` is the name of a snapshot group holding one checkpoint.
      // A group keeps its name until the whole group is removed, so `destroy`
      // removes the group rather than the checkpoint.
      create: (from, name) =>
        Effect.gen(function* () {
          const token = yield* randomToken
          const source = yield* getHandle(from.id)
          const { snapshot } = yield* Effect.tryPromise({
            try: () => source.snapshot(name ?? `eff-uai-snap-${token}`),
            catch: mapLifecycleError(from.id),
          })
          return SnapshotId(snapshot.name)
        }),
      destroy: (sid) =>
        Effect.tryPromise({
          try: () => MsbSnapshot.get(sid),
          catch: mapLifecycleError(sid),
        }).pipe(
          Effect.flatMap((group) =>
            Effect.tryPromise({
              try: () => group.remove(),
              catch: mapLifecycleError(sid),
            }),
          ),
          Effect.asVoid,
        ),
      list: Effect.tryPromise({
        try: () => MsbSnapshot.list(),
        catch: createFailed,
      }).pipe(Effect.map(Arr.map((group) => ({ id: SnapshotId(group.name), name: group.name })))),
    },

    volumes: {
      create: (name, options) => {
        const builder = MsbVolume.builder(name)
        const sized =
          options?.quotaBytes === undefined
            ? builder
            : builder.quota(Math.ceil(options.quotaBytes / (1024 * 1024)))
        return Effect.tryPromise({
          try: () => sized.create(),
          catch: createFailed,
        }).pipe(Effect.map((vol) => VolumeId(vol.name)))
      },
      destroy: (vid) =>
        Effect.tryPromise({
          try: () => MsbVolume.remove(vid),
          catch: mapLifecycleError(vid),
        }),
      list: Effect.tryPromise({
        try: () => MsbVolume.list(),
        catch: createFailed,
      }).pipe(Effect.map(Arr.map((h) => ({ id: VolumeId(h.name), name: h.name })))),
    },

    ports: {
      // Defensive stub. The Layer doesn't ship `SandboxPortExposure`,
      // so the free helper `Sandbox.exposePort` is a compile error
      // against this provider. This stub only fires if a caller
      // bypassed the marker and reached into `s.ports.expose` directly.
      expose: () =>
        Effect.fail(
          new SandboxError.SandboxUnsupported({
            provider: PROVIDER,
            capability: "ports.expose",
            reason:
              "microsandbox forwards guest ports to host ports at create time via the per-provider request; runtime port exposure is not supported",
          }),
        ),
    },
  }
}

// ---------------------------------------------------------------------------
// Layer
// ---------------------------------------------------------------------------

/**
 * Layer that registers the Microsandbox adapter against the `Sandbox`
 * tag, with the capability markers Microsandbox actually supports.
 *
 * Shipped:
 * - {@link SandboxHostnameAllowlist} — `allowDomain` rules at the
 *   policy layer (TLS-edge inspection / DNS filtering).
 * - {@link SandboxSecretInjection} — `.secret(...)` placeholder
 *   substitution; the real value never enters the guest.
 * - {@link SandboxSnapshots}: live disk capture, restored as a new sandbox.
 * - {@link SandboxVolumes} — `Volume.builder(name)`.
 *
 * NOT shipped (calling those helpers fails at compile time):
 * - `SandboxPauseResume` — microsandbox's `stop()` + `Sandbox.start(name)`
 *   resumes a previously stopped sandbox from disk, but RAM/process
 *   state is lost. That's different semantics from E2B-style
 *   memory-preserving pause/resume which `SandboxPauseResume` is
 *   meant to denote.
 * - `SandboxCustomImage` — accepts OCI registry refs only.
 * - `SandboxPortExposure` — ports are forwarded at create time via the
 *   per-provider request; runtime `exposePort` is unavailable.
 * - `SandboxKernelSession`, `SandboxPty` — no Jupyter/REPL/PTY.
 */
// Row-D guard: reject `BoundSecret.header` when callers route through
// the generic `Sandbox.create` surface (the typed `MicrosandboxSandbox`
// surface omits the field at the type level — row B). Microsandbox's
// secret API doesn't accept arbitrary headers; silently dropping would
// produce wrong outbound auth, so we fail loudly.
const rejectCustomHeader = (
  secrets: CommonCreateRequest["secrets"],
): Effect.Effect<void, SandboxError.SandboxError> =>
  secrets === undefined || !secrets.some((s) => s.header !== undefined)
    ? Effect.void
    : Effect.fail(
        new SandboxError.SandboxUnsupported({
          provider: PROVIDER,
          capability: "BoundSecret.header",
          reason:
            "microsandbox can't inject a header itself: send the placeholder env var in the header you need and the real value is swapped in. Use the narrowed `MicrosandboxSandbox.create` surface, which omits this field.",
        }),
      )

const upcastService = (s: MicrosandboxSandboxService): SandboxService => ({
  ...s,
  create: (request) =>
    rejectCustomHeader(request.secrets).pipe(
      Effect.andThen(s.create(request as MicrosandboxCreateRequest)),
    ),
})

export const layer = (config: MicrosandboxConfig = {}) => {
  const service = buildService(config)
  return Layer.mergeAll(
    Layer.succeed(MicrosandboxSandbox, service),
    Layer.succeed(CoreSandbox, upcastService(service)),
    Layer.succeed(SandboxHostnameAllowlist, undefined),
    Layer.succeed(SandboxSecretInjection, undefined),
    Layer.succeed(SandboxSnapshots, undefined),
    Layer.succeed(SandboxVolumes, undefined),
  )
}

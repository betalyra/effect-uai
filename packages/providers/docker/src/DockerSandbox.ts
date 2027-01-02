import {
  Client,
  inlineToken,
  NotSupportedError,
  SandboxApiError,
  SandboxError as SdkError,
  type Attachment,
  type ClientOptions,
  type CreateOptions,
  type CredentialBinding,
  type Kit,
  type OnTimeout,
  type Port,
  type Process,
  type ProcessEvent,
  type Sandbox as SdkSandbox,
  type StorageMount,
} from "@docker/sandbox-sdk"
import * as Memory from "@effect-uai/core/Memory"
import {
  ExecEvent,
  Sandbox as CoreSandbox,
  SandboxId,
  SandboxPortExposure,
  type CommonCreateRequest,
  type CommonExecRequest,
  type CommonSpawnRequest,
  type ProcessHandle,
  type SandboxInstance,
  type SandboxRef,
  type SandboxService,
  type VolumeMount,
} from "@effect-uai/core/Sandbox"
import * as SandboxError from "@effect-uai/core/SandboxError"
import {
  Array as A,
  Cause,
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Layer,
  Match,
  Option,
  Queue,
  Redacted,
  Scope,
  Stream,
} from "effect"
import { makeFiles, type BytesResult } from "./files.js"

const PROVIDER = "docker"

// ---------------------------------------------------------------------------
// Request and config
// ---------------------------------------------------------------------------

/**
 * Supplies a credential that a kit declares: a stored secret by id, or a token
 * that Docker creates with the sandbox and removes with it.
 */
export type DockerCredential =
  | { readonly service: string; readonly secretId: string }
  | { readonly service: string; readonly token: Redacted.Redacted<string> }

/** `mountPath` must be a volume path that one of the sandbox's kits declares. */
export type DockerVolumeMount = Omit<VolumeMount, "readonly"> & { readonly readonly?: false }

export type DockerCreateRequest = Omit<
  CommonCreateRequest,
  "image" | "network" | "secrets" | "volumes"
> & {
  // `never` keeps a request typed for another provider from passing with its fields dropped.
  readonly image?: never
  readonly network?: never
  readonly secrets?: never
  /** Display name. `attach` and `destroy` take the sandbox's id, not this name. */
  readonly name?: string
  /** What to boot, as kit references. Falls back to `defaultKits`, then to Docker's default. */
  readonly kits?: ReadonlyArray<string | Kit>
  readonly cpus?: number
  /** Rounded up to whole MiB. */
  readonly memory?: Memory.Input
  readonly labels?: Readonly<Record<string, string>>
  /** Ids of existing network policies to attach. */
  readonly policyIds?: ReadonlyArray<string>
  readonly credentials?: ReadonlyArray<DockerCredential>
  /** Bind your default stored secrets to the credentials the kits declare. Off by default. */
  readonly automaticBinding?: boolean
  readonly volumes?: ReadonlyArray<DockerVolumeMount>
  /** Folders of this machine to share with the sandbox. Local only. */
  readonly storageMounts?: ReadonlyArray<StorageMount>
  /** What happens when `timeout` passes. Cloud only; `delete` by default. */
  readonly onTimeout?: OnTimeout
  /** Keep the sandbox when the scope closes. */
  readonly detached?: boolean
}

type CommonConfig = {
  /** Kits for requests that name none. */
  readonly defaultKits?: ReadonlyArray<string | Kit>
  /** Retry, polling and transport settings of the Docker SDK client. */
  readonly client?: ClientOptions
}

export type DockerLocalConfig = CommonConfig & {
  /** Socket of the local daemon. Defaults to the platform's standard address. */
  readonly socketPath?: string
  /** HTTP address of a local daemon; overrides `socketPath`. */
  readonly baseUrl?: string
}

export type DockerCloudConfig = CommonConfig & {
  readonly apiBaseUrl?: string
  readonly hubLoginUrl?: string
  /** Accept `http://` addresses, for tests. */
  readonly allowInsecureHttp?: boolean
} & (
    | { readonly username: string; readonly pat: Redacted.Redacted<string> }
    | { readonly token: Redacted.Redacted<string> }
  )

export type DockerSandboxService = Omit<SandboxService, "create"> & {
  readonly create: (
    request: DockerCreateRequest,
  ) => Effect.Effect<SandboxInstance, SandboxError.SandboxError, Scope.Scope>
}

export class DockerSandbox extends Context.Service<DockerSandbox, DockerSandboxService>()(
  "@betalyra/effect-uai/providers/docker/DockerSandbox",
) {}

type Deployment = "local" | "cloud"

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

const unsupported = (capability: string, reason: string) =>
  new SandboxError.SandboxUnsupported({ provider: PROVIDER, capability, reason })

const invalid = (param: string, reason: string, raw?: unknown) =>
  new SandboxError.SandboxInvalidRequest({ provider: PROVIDER, param, reason, raw })

const authFailed = (subtype: SandboxError.SandboxAuthSubtype, raw: unknown) =>
  new SandboxError.SandboxAuthFailed({ provider: PROVIDER, subtype, raw })

const reasonOf = (e: unknown) => (e instanceof Error ? { reason: e.message } : {})

const invalidFromSdk = (e: SdkError) =>
  new SandboxError.SandboxInvalidRequest({
    provider: PROVIDER,
    reason: e.message,
    raw: e,
    ...(e instanceof SandboxApiError && e.details?.field !== undefined
      ? { param: e.details.field }
      : {}),
  })

const CODE_BY_STATUS: Readonly<Record<number, string>> = {
  401: "unauthenticated",
  403: "permission_denied",
  404: "not_found",
  429: "resource_exhausted",
}

const codeOf = (e: SdkError): string | undefined => {
  // The SDK reports a refused Docker Hub login without an error code.
  if (/^Docker Hub login failed with status 40[13]$/.test(e.message)) return "unauthenticated"
  if (!(e instanceof SandboxApiError)) return e.code
  if (e.isRateLimited) return "resource_exhausted"
  // A gateway in front of the API answers with a status only.
  return e.code ?? CODE_BY_STATUS[e.statusCode]
}

/** Maps what every call can fail with; `fallback` names the operation that failed. */
const mapSdkError =
  (
    fallback: (e: unknown) => SandboxError.SandboxError,
    notFound: (e: SdkError) => SandboxError.SandboxError = fallback,
  ) =>
  (e: unknown): SandboxError.SandboxError => {
    if (e instanceof NotSupportedError)
      return unsupported(e.input === undefined ? e.action : `${e.action}.${e.input}`, e.message)
    if (!(e instanceof SdkError)) return fallback(e)
    return Match.value(codeOf(e)).pipe(
      Match.when("unauthenticated", () => authFailed("auth", e)),
      Match.when("permission_denied", () => authFailed("permission", e)),
      Match.when(
        "resource_exhausted",
        () =>
          new SandboxError.SandboxQuotaExceeded({
            provider: PROVIDER,
            reason: e.message,
            raw: e,
          }),
      ),
      Match.whenOr("unsupported", "unimplemented", () => unsupported("request", e.message)),
      Match.whenOr("invalid_argument", "out_of_range", () => invalidFromSdk(e)),
      Match.whenOr("not_found", "gone", () => notFound(e)),
      Match.orElse(() => fallback(e)),
    )
  }

const createFailed = (e: unknown) =>
  new SandboxError.SandboxCreateFailed({ provider: PROVIDER, raw: e, ...reasonOf(e) })

const execFailed = (e: unknown) =>
  new SandboxError.SandboxExecFailed({ provider: PROVIDER, raw: e, ...reasonOf(e) })

const sandboxMissing = (id: string) => () =>
  new SandboxError.SandboxNotFound({ provider: PROVIDER, id })

const mapLookupError = (id: string) => mapSdkError(createFailed, sandboxMissing(id))

const mapExecError = (id: string) => mapSdkError(execFailed, sandboxMissing(id))

/** A 404 without an error code comes from a daemon that doesn't serve the API at all. */
const isApiMissing = (e: SdkError) =>
  e instanceof SandboxApiError && e.statusCode === 404 && e.code === undefined

const apiMissing = (e: SdkError) =>
  new SandboxError.SandboxCreateFailed({
    provider: PROVIDER,
    reason: `Docker Sandboxes does not serve its API here. For local sandboxes, turn it on in the sbx settings and restart the daemon. ${e.message}`,
    raw: e,
  })

const mapCreateError = (name: string | undefined) =>
  mapSdkError(
    (e) =>
      e instanceof SdkError &&
      (e.isAlreadyExists || (e instanceof SandboxApiError && e.isNameInUse))
        ? new SandboxError.SandboxAlreadyExists({ provider: PROVIDER, id: name ?? "" })
        : createFailed(e),
    // On create, the missing resource is a kit, policy, secret or volume the request names.
    (e) => (isApiMissing(e) ? apiMissing(e) : invalidFromSdk(e)),
  )

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

const given = <K extends string, V>(key: K, value: V | undefined): { readonly [P in K]?: V } =>
  value === undefined ? {} : ({ [key]: value } as { readonly [P in K]: V })

const timeoutSeconds = (input: Duration.Input) =>
  Duration.fromInput(input).pipe(
    Option.map(Duration.toSeconds),
    // The SDK drops a deadline that is not positive.
    Option.filter((seconds) => seconds > 0 && Number.isFinite(seconds)),
    Option.map(Math.ceil),
    Effect.fromOption,
    Effect.mapError(() => invalid("timeout", "timeout must be a positive, finite duration")),
  )

const memoryMib = (input: Memory.Input) =>
  Effect.try({
    try: () => Math.ceil(Memory.toBytes(input) / (1024 * 1024)),
    catch: (e) => invalid("memory", "memory is not a valid size", e),
  })

const credentialBinding = (credential: DockerCredential): CredentialBinding =>
  "secretId" in credential
    ? { service: credential.service, secretId: credential.secretId }
    : { service: credential.service, secret: inlineToken(Redacted.value(credential.token)) }

const rejectForDeployment = (
  deployment: Deployment,
  request: DockerCreateRequest,
): Effect.Effect<void, SandboxError.SandboxError> => {
  if (deployment === "cloud")
    return A.isReadonlyArrayNonEmpty(request.storageMounts ?? [])
      ? Effect.fail(
          unsupported("storageMounts", "a cloud sandbox cannot share folders of this machine"),
        )
      : Effect.void
  return request.timeout === undefined && request.onTimeout === undefined
    ? Effect.void
    : Effect.fail(
        unsupported(
          "timeout",
          "a local sandbox has no expiration timer; bound its lifetime with the scope",
        ),
      )
}

const createOptions = (
  deployment: Deployment,
  defaultKits: ReadonlyArray<string | Kit> | undefined,
  request: DockerCreateRequest,
): Effect.Effect<CreateOptions, SandboxError.SandboxError> =>
  Effect.gen(function* () {
    yield* rejectForDeployment(deployment, request)
    if (request.timeout === undefined && request.onTimeout !== undefined)
      return yield* invalid("onTimeout", "onTimeout needs a timeout")
    const deadline =
      request.timeout === undefined
        ? {}
        : {
            timeoutSeconds: yield* timeoutSeconds(request.timeout),
            onTimeout: request.onTimeout ?? "delete",
          }
    const memory = request.memory === undefined ? undefined : yield* memoryMib(request.memory)
    return {
      // The sandbox may run untrusted code, so it gets stored secrets only when asked.
      automaticBinding: request.automaticBinding ?? false,
      resources: { ...given("cpus", request.cpus), ...given("memoryMib", memory) },
      ...deadline,
      ...given("displayName", request.name),
      ...given("kits", request.kits ?? defaultKits),
      ...given("environment", request.env && { ...request.env }),
      ...given("labels", request.labels && { ...request.labels }),
      ...given("policyIds", request.policyIds && [...request.policyIds]),
      ...given("storageMounts", request.storageMounts),
      ...given("credentials", request.credentials?.map(credentialBinding)),
      ...given(
        "volumes",
        request.volumes?.map(({ id, mountPath }) => ({ path: mountPath, volumeId: id })),
      ),
    }
  })

/** Fails when Docker reports that a requested volume path is not backed by that volume. */
const verifyVolumes = (
  sandbox: SdkSandbox,
  request: DockerCreateRequest,
): Effect.Effect<void, SandboxError.SandboxError> => {
  const bindings = sandbox.info().bindings?.volumes ?? []
  const unbound = (request.volumes ?? []).filter((volume) =>
    bindings.some(
      (b) => b.path === volume.mountPath && (b.outcome === "ephemeral" || b.volumeId !== volume.id),
    ),
  )
  return Option.match(A.head(unbound), {
    onNone: () => Effect.void,
    onSome: (volume) =>
      Effect.fail(invalid("volumes", `Docker did not mount ${volume.id} at ${volume.mountPath}`)),
  })
}

/** The generic request holds fields with no faithful Docker counterpart; refuse, never drop. */
const narrow = (
  request: CommonCreateRequest,
): Effect.Effect<DockerCreateRequest, SandboxError.SandboxError> => {
  const { image, network, secrets, volumes, ...rest } = request
  if (image !== undefined && image._tag !== "Default")
    return Effect.fail(
      unsupported(
        `image.${image._tag}`,
        "Docker Sandboxes boot from kits, not images: pass `kits` to DockerSandbox.create, or set `defaultKits`",
      ),
    )
  if (network !== undefined && network._tag !== "Open")
    return Effect.fail(
      unsupported(
        `network.${network._tag}`,
        "Docker adds your account, organization and kit rules to a sandbox's own policy, so this restriction cannot be guaranteed: attach a policy with `policyIds` on DockerSandbox.create",
      ),
    )
  if (A.isReadonlyArrayNonEmpty(secrets ?? []))
    return Effect.fail(
      unsupported(
        "secrets",
        "Docker binds credentials to services that kits declare: pass `credentials` to DockerSandbox.create",
      ),
    )
  if (A.isReadonlyArrayNonEmpty(volumes ?? []))
    return Effect.fail(
      unsupported(
        "volumes",
        "a volume can only be mounted at a path that a kit declares: pass `volumes` and `kits` to DockerSandbox.create",
      ),
    )
  return Effect.succeed(rest)
}

// ---------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------

const argv = (
  cmd: CommonExecRequest["cmd"],
): Effect.Effect<readonly [string, ...Array<string>], SandboxError.SandboxError> => {
  if (typeof cmd === "string") return Effect.succeed(["sh", "-c", cmd])
  const [command, ...args] = cmd
  return command === undefined || command === ""
    ? Effect.fail(invalid("cmd", "argv must start with a command name"))
    : Effect.succeed([command, ...args])
}

const stdinStream = (
  input: string | Uint8Array | Stream.Stream<Uint8Array>,
): Stream.Stream<Uint8Array> => {
  if (typeof input === "string") return Stream.succeed(new TextEncoder().encode(input))
  return input instanceof Uint8Array ? Stream.succeed(input) : input
}

/**
 * Write errors are dropped: a process may exit before it reads its input, and a
 * lost connection also fails the output stream.
 */
const feedStdin = (
  attachment: Attachment,
  input: string | Uint8Array | Stream.Stream<Uint8Array>,
) => {
  const stdin = attachment.stdin()
  return stdinStream(input).pipe(
    Stream.runForEach((chunk) =>
      Effect.callback<void, Error>((resume) => {
        stdin.write(chunk, (error) => resume(error ? Effect.fail(error) : Effect.void))
      }),
    ),
    Effect.andThen(Effect.sync(() => stdin.end())),
    Effect.ignore,
  )
}

/** Hides `return`: on a generator that waits for output it would block interruption. */
const withoutReturn = <T>(iterable: AsyncIterable<T>): AsyncIterable<T> => ({
  [Symbol.asyncIterator]: () => {
    const iterator = iterable[Symbol.asyncIterator]()
    return { next: () => iterator.next() }
  },
})

type Decoded = Effect.Effect<
  readonly [outputSeen: boolean, events: ReadonlyArray<ExecEvent>],
  SandboxError.SandboxError
>

const decodeEvent =
  (startedAt: number) =>
  (outputSeen: boolean, event: ProcessEvent): Decoded =>
    Match.value(event).pipe(
      Match.discriminatorsExhaustive("type")({
        output: ({ stream, data }): Decoded =>
          Effect.succeed([
            true,
            stream === "stderr"
              ? [ExecEvent.Stderr({ chunk: data })]
              : [ExecEvent.Stdout({ chunk: data })],
          ]),
        exited: ({ exitCode }): Decoded =>
          Effect.map(Clock.currentTimeMillis, (now) => [
            outputSeen,
            [ExecEvent.Complete({ exitCode, durationMs: now - startedAt })],
          ]),
        // Later retention notices follow a reconnect, where the SDK checks for a gap itself.
        retention: ({ truncated }): Decoded =>
          truncated && !outputSeen
            ? Effect.fail(execFailed(new Error("the start of the process output was discarded")))
            : Effect.succeed([outputSeen, []]),
        heartbeat: (): Decoded => Effect.succeed([outputSeen, []]),
      }),
    )

type Session = {
  readonly pid: number
  readonly events: Stream.Stream<ExecEvent, SandboxError.SandboxError>
  readonly kill: Effect.Effect<void, SandboxError.SandboxError>
}

const KILL_REQUEST_TIMEOUT_MS = 30_000

const adaptInstance = (sandbox: SdkSandbox): SandboxInstance => {
  const mapError = mapExecError(sandbox.id)

  const sendKill = (process: Process) =>
    Effect.tryPromise({
      try: () => process.signal("kill", { signal: AbortSignal.timeout(KILL_REQUEST_TIMEOUT_MS) }),
      catch: mapError,
    })

  /** Starts the process and attaches to it. Closing the scope kills it unless it has exited. */
  const open = (
    request: CommonSpawnRequest,
    withoutStdin: "close" | "leave-open",
  ): Effect.Effect<Session, SandboxError.SandboxError, Scope.Scope> =>
    Effect.gen(function* () {
      const [command, ...args] = yield* argv(request.cmd)
      const budget =
        request.timeout === undefined
          ? Option.none<Duration.Duration>()
          : Option.some(
              yield* Duration.fromInput(request.timeout).pipe(
                Effect.fromOption,
                Effect.mapError(() => invalid("timeout", "timeout is not a valid duration")),
              ),
            )
      const startedAt = yield* Clock.currentTimeMillis
      const state = { exited: false }
      const process = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            sandbox.command(command, ...args).start({
              ...given("workingDir", request.cwd),
              ...given("env", request.env && { ...request.env }),
            }),
          catch: mapError,
        }),
        (started) =>
          Effect.suspend(() => (state.exited ? Effect.void : Effect.ignore(sendKill(started)))),
      )

      const timedOut = yield* Deferred.make<never, SandboxError.SandboxError>()
      yield* Option.match(budget, {
        onNone: () => Effect.void,
        onSome: (duration) =>
          Effect.sleep(duration).pipe(
            Effect.andThen(
              Deferred.fail(
                timedOut,
                new SandboxError.SandboxTimeout({
                  provider: PROVIDER,
                  operation: "exec",
                  budget: duration,
                }),
              ),
            ),
            Effect.andThen(Effect.ignore(sendKill(process))),
            Effect.forkScoped,
          ),
      })

      const detach = yield* Effect.abortSignal
      const attachment = yield* Effect.tryPromise({
        try: () => process.attach({ signal: detach }),
        catch: mapError,
      }).pipe(Effect.raceFirst(Deferred.await(timedOut)))

      if (request.stdin !== undefined)
        yield* Effect.forkScoped(feedStdin(attachment, request.stdin))
      else if (withoutStdin === "close") yield* Effect.sync(() => attachment.stdin().end())

      return {
        pid: process.pid ?? 0,
        kill: Effect.suspend(() => (state.exited ? Effect.void : sendKill(process))),
        events: Stream.fromAsyncIterable(withoutReturn(attachment), mapError).pipe(
          Stream.mapAccumEffect(() => false, decodeEvent(startedAt)),
          Stream.tap((event) =>
            Effect.sync(() => {
              if (event._tag === "Complete") state.exited = true
            }),
          ),
          Stream.takeUntil((event) => event._tag === "Complete"),
          Stream.interruptWhen(Deferred.await(timedOut)),
        ),
      }
    })

  const collect = (request: CommonExecRequest) =>
    Effect.gen(function* () {
      const session = yield* open(request, "close")
      const stdout: Array<Uint8Array> = []
      const stderr: Array<Uint8Array> = []
      const exit = { exitCode: 0, durationMs: 0 }
      yield* Stream.runForEach(session.events, (event) =>
        Effect.sync(() =>
          ExecEvent.$match(event, {
            Stdout: ({ chunk }) => void stdout.push(chunk),
            Stderr: ({ chunk }) => void stderr.push(chunk),
            Complete: ({ exitCode, durationMs }) =>
              void Object.assign(exit, { exitCode, durationMs }),
          }),
        ),
      )
      return {
        ...exit,
        stdout: new Uint8Array(Buffer.concat(stdout)),
        stderr: Buffer.concat(stderr).toString("utf8"),
      } satisfies BytesResult & { readonly durationMs: number }
    }).pipe(Effect.scoped)

  const spawn = (request: CommonSpawnRequest) =>
    Effect.gen(function* () {
      const session = yield* open(request, "leave-open")
      const exit = yield* Deferred.make<{ readonly exitCode: number }, SandboxError.SandboxError>()
      const queue = yield* Queue.unbounded<ExecEvent, SandboxError.SandboxError | Cause.Done>()
      yield* Effect.addFinalizer(() =>
        Deferred.fail(exit, execFailed(new Error("the scope that owned the process closed"))).pipe(
          Effect.andThen(Queue.end(queue)),
        ),
      )
      // Read eagerly, so that `exit` settles even when nobody reads `events`.
      yield* session.events.pipe(
        Stream.tap((event) =>
          event._tag === "Complete"
            ? Deferred.succeed(exit, { exitCode: event.exitCode })
            : Effect.void,
        ),
        Stream.tapError((error) => Deferred.fail(exit, error)),
        Stream.runIntoQueue(queue),
        Effect.forkScoped,
      )
      return {
        pid: session.pid,
        kill: session.kill,
        events: Stream.fromQueue(queue),
        exit: Deferred.await(exit),
      } satisfies ProcessHandle
    })

  return {
    id: SandboxId(sandbox.id),
    exec: (request) =>
      Effect.map(collect(request), (result) => ({
        ...result,
        stdout: new TextDecoder().decode(result.stdout),
      })),
    execStream: (request) =>
      Stream.unwrap(Effect.map(open(request, "close"), (session) => session.events)),
    spawn,
    files: makeFiles((command, stdin) => collect({ cmd: command, ...given("stdin", stdin) })),
  }
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

const snapshotsUnsupported = Effect.fail(
  unsupported("snapshots", "Docker Sandboxes offer no snapshots through their API"),
)

const volumesUnsupported = Effect.fail(
  unsupported(
    "volumes",
    "manage volumes with the Docker SDK, then mount them with `volumes` on DockerSandbox.create",
  ),
)

/** An address that means "every interface" isn't one to connect to. */
const ANY_ADDRESS: ReadonlyArray<string> = ["", "0.0.0.0", "::"]

const connectableHost = (ip: string) => {
  if (ANY_ADDRESS.includes(ip)) return "localhost"
  return ip.includes(":") ? `[${ip}]` : ip
}

/** The local daemon reports the address and port it bound instead of a URL. */
const localUrl = ({ bindings }: Port) =>
  A.findFirst(bindings, ({ hostPort }) => hostPort !== undefined && hostPort > 0).pipe(
    Option.map(({ hostIp = "", hostPort }) => `http://${connectableHost(hostIp)}:${hostPort}`),
  )

const portUrl = (deployment: Deployment, port: Port) =>
  Option.fromNullishOr(port.url ?? port.bindings.find((b) => b.url !== undefined)?.url).pipe(
    Option.orElse(() => (deployment === "local" ? localUrl(port) : Option.none())),
  )

const buildService = (
  deployment: Deployment,
  client: Client,
  config: CommonConfig,
): DockerSandboxService => {
  const destroy = (id: SandboxId) =>
    Effect.tryPromise({
      try: () => client.sandboxes.delete(id),
      catch: mapLookupError(id),
    })

  const provision = (request: DockerCreateRequest) =>
    Effect.gen(function* () {
      const options = yield* createOptions(deployment, config.defaultKits, request)
      const sandbox = yield* Effect.tryPromise({
        try: () => client.sandboxes.create(options),
        catch: mapCreateError(request.name),
      })
      yield* verifyVolumes(sandbox, request).pipe(
        Effect.tapError(() => Effect.ignore(destroy(SandboxId(sandbox.id)))),
      )
      return sandbox
    })

  const find = (id: SandboxId) =>
    Effect.tryPromise({
      try: () => client.sandboxes.get(id),
      catch: mapLookupError(id),
    })

  return {
    create: (request) =>
      Effect.acquireRelease(provision(request), (sandbox) =>
        request.detached === true
          ? Effect.void
          : Effect.ignore(destroy(SandboxId(sandbox.id)), {
              log: "Warn",
              message: `could not delete Docker sandbox ${sandbox.id}`,
            }),
      ).pipe(Effect.map(adaptInstance)),

    attach: (id) =>
      Effect.gen(function* () {
        const sandbox = yield* find(id)
        if (sandbox.status === "stopped")
          yield* Effect.tryPromise({
            try: () => sandbox.start(),
            catch: mapLookupError(id),
          })
        return adaptInstance(sandbox)
      }),

    list: Stream.suspend(() =>
      Stream.fromAsyncIterable(client.sandboxes.list(), mapSdkError(createFailed)),
    ).pipe(
      Stream.map((sandbox): SandboxRef => ({
        id: SandboxId(sandbox.id),
        ...given("name", sandbox.displayName),
      })),
      Stream.runCollect,
    ),

    destroy,

    snapshots: {
      create: () => snapshotsUnsupported,
      destroy: () => snapshotsUnsupported,
      list: snapshotsUnsupported,
    },

    volumes: {
      create: () => volumesUnsupported,
      destroy: () => volumesUnsupported,
      list: volumesUnsupported,
    },

    ports: {
      expose: (instance, port) =>
        Effect.gen(function* () {
          if (!Number.isInteger(port) || port < 1 || port > 65_535)
            return yield* invalid("port", "a port is an integer between 1 and 65535")
          const sandbox = yield* find(instance.id)
          const published = yield* Effect.tryPromise({
            try: () => sandbox.createPort(port),
            catch: mapLookupError(instance.id),
          })
          return yield* Option.match(portUrl(deployment, published), {
            onNone: () =>
              Effect.fail(
                unsupported("ports.expose", `Docker published port ${port} without an address`),
              ),
            onSome: (url) => Effect.succeed({ url }),
          })
        }),
    },
  }
}

const portsUnsupported = Effect.fail(
  unsupported(
    "ports.expose",
    "a local sandbox publishes ports on this machine only: use DockerSandbox.ports.expose",
  ),
)

const generic = (deployment: Deployment, service: DockerSandboxService): SandboxService => ({
  ...service,
  create: (request) => Effect.flatMap(narrow(request), service.create),
  // The generic contract promises a public URL.
  ports: deployment === "cloud" ? service.ports : { expose: () => portsUnsupported },
})

// ---------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------

const sandboxLayer = (
  deployment: Deployment,
  config: CommonConfig,
  connect: () => Client,
): Layer.Layer<DockerSandbox | CoreSandbox, SandboxError.SandboxError> =>
  Layer.unwrap(
    Effect.try({
      try: connect,
      catch: (e) =>
        new SandboxError.SandboxInvalidRequest({ provider: PROVIDER, raw: e, ...reasonOf(e) }),
    }).pipe(
      Effect.map((client) => {
        const service = buildService(deployment, client, config)
        return Layer.mergeAll(
          Layer.succeed(DockerSandbox, service),
          Layer.succeed(CoreSandbox, generic(deployment, service)),
        )
      }),
    ),
  )

/**
 * Sandboxes on this machine, run by the Docker Sandboxes daemon (`sbx`). Ships
 * no capability marker: ports are reachable from this machine only.
 */
export const local = (config: DockerLocalConfig = {}) =>
  sandboxLayer("local", config, () =>
    Client.local({
      ...config.client,
      ...given("socketPath", config.socketPath),
      ...given("baseUrl", config.baseUrl),
    }),
  )

/** Sandboxes in Docker Cloud. Ships {@link SandboxPortExposure}: ports get a public URL. */
export const cloud = (config: DockerCloudConfig) =>
  Layer.mergeAll(
    sandboxLayer("cloud", config, () =>
      Client.cloud({
        ...config.client,
        ...given("apiBaseUrl", config.apiBaseUrl),
        ...given("hubLoginUrl", config.hubLoginUrl),
        ...given("allowInsecureHttp", config.allowInsecureHttp),
        ...("token" in config
          ? { token: Redacted.value(config.token) }
          : { username: config.username, pat: Redacted.value(config.pat) }),
      }),
    ),
    Layer.succeed(SandboxPortExposure, undefined),
  )

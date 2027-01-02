import {
  type ConnectOptions,
  type OidcTokenProvider,
  SandboxClient,
  type SandboxSpec,
} from "@ai-openshell/sdk"
import {
  type CommonCreateRequest,
  type ImageRef,
  Sandbox as CoreSandbox,
  SandboxHostnameAllowlist,
  SandboxId,
  type SandboxInstance,
  SandboxPortExposure,
  type SandboxRef,
  type SandboxService,
} from "@effect-uai/core/Sandbox"
import * as SandboxError from "@effect-uai/core/SandboxError"
import {
  Array as A,
  Context,
  Duration,
  Effect,
  Layer,
  Match,
  Redacted,
  type Scope,
  Stream,
} from "effect"
import {
  mapConnectError,
  mapCreateError,
  mapExecError,
  mapLookupError,
  PROVIDER,
  unsupported,
} from "./internal/errors.js"
import { makeFiles } from "./internal/files.js"
import { type OpenShellPolicy, resolvePolicy } from "./internal/policy.js"
import { collect, openProcess, type Target } from "./internal/process.js"

export type { OpenShellPolicy } from "./internal/policy.js"

// ---------------------------------------------------------------------------
// Requests and config
// ---------------------------------------------------------------------------

/**
 * OpenShell has no sandbox lifetime, named volumes, or request-supplied
 * secrets, so those common fields are absent here and rejected on the
 * generic surface.
 */
export type OpenShellCreateRequest = Omit<
  CommonCreateRequest,
  "timeout" | "secrets" | "volumes"
> & {
  /** Sandbox name. The gateway picks one when omitted. */
  readonly name?: string
  /** Overrides the layer's workspace. */
  readonly workspace?: string
  readonly labels?: Readonly<Record<string, string>>
  readonly gpu?: boolean
  /**
   * Names of credential providers that already exist on the gateway. Each
   * also opens the endpoints its profile lists.
   */
  readonly providers?: ReadonlyArray<string>
  /**
   * OpenShell's own policy, for per-program and request-level rules. It
   * replaces the gateway default as a whole. Exclusive with `network`.
   */
  readonly policy?: OpenShellPolicy
  /** Outlive the calling scope. Clean up with `Sandbox.destroy`. */
  readonly detached?: boolean
}

export type OpenShellOptions = {
  /** Workspace for every operation. Defaults to `"default"`. */
  readonly workspace?: string
  /** OCI image for requests without one. Defaults to the gateway's image. */
  readonly defaultImage?: string
  /** How long `create` and `attach` wait for readiness. Defaults to 5 minutes. */
  readonly readyTimeout?: Duration.Input
}

type Pem = string | Uint8Array

/** Pick one of mTLS (`clientCert` + `clientKey`), an OIDC token, or an edge token. */
export type OpenShellConfig = OpenShellOptions & {
  /** Gateway URL, e.g. `https://localhost:17670`. */
  readonly gateway: string
  /** CA certificate (PEM). Defaults to the system roots. */
  readonly caCert?: Pem
  readonly clientCert?: Pem
  readonly clientKey?: Redacted.Redacted<Pem>
  readonly oidcToken?: Redacted.Redacted<string>
  /** Renewing token source, such as the SDK's `clientCredentials`. */
  readonly oidcTokenProvider?: OidcTokenProvider
  /** Cloudflare Access token. */
  readonly edgeToken?: Redacted.Redacted<string>
  /** Skip TLS verification. Development only. */
  readonly insecureSkipVerify?: boolean
  /** Allow a token over plain `http://` to a remote host. */
  readonly allowInsecureAuth?: boolean
}

export type OpenShellSandboxService = Omit<SandboxService, "create"> & {
  readonly create: (
    request: OpenShellCreateRequest,
  ) => Effect.Effect<SandboxInstance, SandboxError.SandboxError, Scope.Scope>
}

export class OpenShellSandbox extends Context.Service<OpenShellSandbox, OpenShellSandboxService>()(
  "@betalyra/effect-uai/providers/openshell/OpenShellSandbox",
) {}

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

const toBuffer = (pem: Pem) => (typeof pem === "string" ? Buffer.from(pem) : Buffer.from(pem))

const connectOptions = (config: OpenShellConfig): ConnectOptions => ({
  gateway: config.gateway,
  ...(config.caCert === undefined ? {} : { caCert: toBuffer(config.caCert) }),
  ...(config.clientCert === undefined ? {} : { clientCert: toBuffer(config.clientCert) }),
  ...(config.clientKey === undefined
    ? {}
    : { clientKey: toBuffer(Redacted.value(config.clientKey)) }),
  ...(config.oidcToken === undefined ? {} : { oidcToken: Redacted.value(config.oidcToken) }),
  ...(config.oidcTokenProvider === undefined
    ? {}
    : { oidcTokenProvider: config.oidcTokenProvider }),
  ...(config.edgeToken === undefined ? {} : { edgeToken: Redacted.value(config.edgeToken) }),
  insecureSkipVerify: config.insecureSkipVerify ?? false,
  allowInsecureAuth: config.allowInsecureAuth ?? false,
})

// ---------------------------------------------------------------------------
// Create request
// ---------------------------------------------------------------------------

const resolveImage = (
  image: ImageRef | undefined,
  defaultImage: string | undefined,
): Effect.Effect<string | undefined, SandboxError.SandboxError> =>
  image === undefined
    ? Effect.succeed(defaultImage)
    : Match.value(image).pipe(
        Match.tag("Default", () => Effect.succeed(defaultImage)),
        Match.tag("Registry", ({ ref }) => Effect.succeed(ref)),
        Match.tag("Snapshot", () =>
          Effect.fail(unsupported("image", "OpenShell has no snapshots; use a registry image")),
        ),
        Match.tag("Dockerfile", () =>
          Effect.fail(
            unsupported("image", "push the image to a registry the gateway can pull from first"),
          ),
        ),
        Match.exhaustive,
      )

const toSpec = (
  request: OpenShellCreateRequest,
  workspace: string,
  image: string | undefined,
  policy: OpenShellPolicy | undefined,
): SandboxSpec => ({
  workspace,
  environment: { ...request.env },
  labels: { ...request.labels },
  providers: [...(request.providers ?? [])],
  gpu: request.gpu ?? false,
  ...(request.name === undefined ? {} : { name: request.name }),
  ...(image === undefined ? {} : { image }),
  ...(policy === undefined ? {} : { policy }),
})

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

const DEFAULT_WORKSPACE = "default"
const DELETE_TIMEOUT_SECS = 60

const noSnapshots = unsupported("snapshots", "OpenShell cannot snapshot a sandbox")
const noVolumes = unsupported("volumes", "OpenShell has no named volumes")

const buildService = (
  client: SandboxClient,
  options: OpenShellOptions,
): OpenShellSandboxService => {
  const home = options.workspace ?? DEFAULT_WORKSPACE
  const readyTimeout = Duration.fromInputUnsafe(options.readyTimeout ?? "5 minutes")

  // Names cannot contain "/", so it can carry a workspace other than the layer's.
  const makeTarget = (name: string, workspace: string): Target => ({
    id: SandboxId(workspace === home ? name : `${workspace}/${name}`),
    name,
    workspace,
  })
  const targetOf = (id: SandboxId): Target => {
    const slash = id.indexOf("/")
    return slash === -1 ? makeTarget(id, home) : makeTarget(id.slice(slash + 1), id.slice(0, slash))
  }

  const waitReady = (target: Target, operation: "create" | "attach") =>
    Effect.tryPromise({
      // The Effect timeout below fires first and aborts the poll.
      try: (signal) =>
        client.waitReady(target.name, Duration.toSeconds(readyTimeout) + 30, {
          workspace: target.workspace,
          signal,
        }),
      catch: mapLookupError(target.id),
    }).pipe(
      Effect.timeoutOrElse({
        duration: readyTimeout,
        orElse: () =>
          Effect.fail(
            new SandboxError.SandboxTimeout({
              provider: PROVIDER,
              operation,
              budget: readyTimeout,
            }),
          ),
      }),
    )

  const destroy = (target: Target) =>
    Effect.gen(function* () {
      const { workspace } = target
      const deletion = yield* Effect.tryPromise({
        try: () => client.delete(target.name, { workspace, allowMissing: true }),
        catch: mapLookupError(target.id),
      })
      if (deletion.outcome !== "accepted") return
      const { sandboxId } = deletion
      yield* Effect.tryPromise({
        try: (signal) =>
          client.waitDeleted(target.name, DELETE_TIMEOUT_SECS, {
            workspace,
            signal,
            ...(sandboxId === undefined ? {} : { expectedSandboxId: sandboxId }),
          }),
        catch: mapLookupError(target.id),
      })
    }).pipe(Effect.catchTag("SandboxNotFound", () => Effect.void))

  const adapt = (target: Target): SandboxInstance => ({
    id: target.id,
    exec: (request) =>
      Effect.map(collect(client, target, request), ({ stdout, stderr, ...rest }) => ({
        ...rest,
        stdout: new TextDecoder().decode(stdout),
        stderr: new TextDecoder().decode(stderr),
      })),
    execStream: (request) =>
      Stream.unwrap(Effect.map(openProcess(client, target, request), (process) => process.events)),
    spawn: (request) => openProcess(client, target, request),
    files: makeFiles((request) => collect(client, target, request)),
  })

  return {
    create: (request) =>
      Effect.gen(function* () {
        const image = yield* resolveImage(request.image, options.defaultImage)
        const policy = yield* resolvePolicy(request)
        const workspace = request.workspace ?? home
        const { target, release } = yield* Effect.acquireRelease(
          Effect.gen(function* () {
            const ref = yield* Effect.tryPromise({
              try: () => client.create(toSpec(request, workspace, image, policy)),
              catch: mapCreateError(request.name),
            })
            const target = makeTarget(ref.name, workspace)
            // Cached: a second delete by name could hit a later namesake.
            const release = yield* Effect.cached(Effect.ignore(destroy(target), { log: "Warn" }))
            return { target, release }
          }),
          ({ release }) => (request.detached === true ? Effect.void : release),
        )
        yield* waitReady(target, "create").pipe(Effect.onError(() => release))
        return adapt(target)
      }),

    attach: (id) => {
      const target = targetOf(id)
      return Effect.as(waitReady(target, "attach"), adapt(target))
    },

    list: Effect.tryPromise({
      try: () => client.listAll({ workspace: home }),
      catch: mapConnectError,
    }).pipe(
      Effect.map(
        A.map((ref): SandboxRef => ({ id: makeTarget(ref.name, home).id, name: ref.name })),
      ),
    ),

    destroy: (id) => destroy(targetOf(id)),

    snapshots: {
      create: () => Effect.fail(noSnapshots),
      destroy: () => Effect.fail(noSnapshots),
      list: Effect.fail(noSnapshots),
    },

    volumes: {
      create: () => Effect.fail(noVolumes),
      destroy: () => Effect.fail(noVolumes),
      list: Effect.fail(noVolumes),
    },

    ports: {
      expose: (instance, port) =>
        Effect.gen(function* () {
          const target = targetOf(instance.id)
          const { url } = yield* Effect.tryPromise({
            try: () =>
              client.raw.exposeService({
                workspaceScope: { selection: { case: "workspace", value: target.workspace } },
                sandbox: target.name,
                // One service per port, so exposing a second port keeps the first.
                name: `port-${port}`,
                targetPort: port,
              }),
            catch: mapExecError(target.id),
          })
          return url === ""
            ? yield* unsupported("ports.expose", "the gateway has no address for sandbox services")
            : { url }
        }),
    },
  }
}

// ---------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------

const rejectUnsupported = (
  request: CommonCreateRequest,
): Effect.Effect<void, SandboxError.SandboxError> => {
  if (request.timeout !== undefined) {
    return Effect.fail(
      unsupported("timeout", "OpenShell sandboxes have no lifetime; close the scope instead"),
    )
  }
  if ((request.secrets ?? []).length > 0) {
    return Effect.fail(
      unsupported(
        "secrets",
        "store credentials on the gateway and name them in `providers` on `OpenShellSandbox.create`",
      ),
    )
  }
  return (request.volumes ?? []).length > 0 ? Effect.fail(noVolumes) : Effect.void
}

const toGeneric = (service: OpenShellSandboxService): SandboxService => ({
  ...service,
  create: (request) => Effect.andThen(rejectUnsupported(request), service.create(request)),
})

/** Like {@link layer}, over the `sandbox` client of an `OpenShellClient` you already connected. */
export const layerFromClient = (client: SandboxClient, options: OpenShellOptions = {}) => {
  const service = buildService(client, options)
  return Layer.mergeAll(
    Layer.succeed(OpenShellSandbox, service),
    Layer.succeed(CoreSandbox, toGeneric(service)),
    Layer.succeed(SandboxHostnameAllowlist, undefined),
    Layer.succeed(SandboxPortExposure, undefined),
  )
}

/**
 * Registers the adapter under `OpenShellSandbox` and the generic `Sandbox`.
 * Connecting is lazy: a wrong address only surfaces on the first operation,
 * an invalid combination of credentials when the layer is built.
 */
export const layer = (config: OpenShellConfig) =>
  Layer.unwrap(
    Effect.tryPromise({
      try: () => SandboxClient.connect(connectOptions(config)),
      catch: mapConnectError,
    }).pipe(Effect.map((client) => layerFromClient(client, config))),
  )

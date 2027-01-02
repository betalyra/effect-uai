import { spawn } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import * as fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { SandboxClient } from "@ai-openshell/sdk"
import {
  type CreateSandboxRequest,
  DeletionOutcome,
  OpenShell,
  SandboxPhase,
  type WorkspaceSelector,
} from "@ai-openshell/sdk/raw"
import { Code, ConnectError, createRouterTransport } from "@connectrpc/connect"
import * as Sandbox from "@effect-uai/core/Sandbox"
import * as Image from "@effect-uai/core/SandboxImage"
import * as Network from "@effect-uai/core/SandboxNetwork"
import { describe, expect, it } from "@effect/vitest"
import { Array as A, Deferred, Effect, Fiber, Redacted, Stream } from "effect"
import {
  layer,
  layerFromClient,
  type OpenShellCreateRequest,
  OpenShellSandbox,
} from "./OpenShellSandbox.js"

// ---------------------------------------------------------------------------
// In-memory gateway: the real SDK over an in-process transport, with exec
// running real local processes in a temporary directory.
// ---------------------------------------------------------------------------

type GatewayOptions = {
  readonly phase?: SandboxPhase
  readonly createError?: ConnectError
  readonly serviceUrl?: string
}

const makeGateway = (cwd: string, options: GatewayOptions) => {
  const creates: Array<CreateSandboxRequest> = []
  const deletes: Array<string> = []
  const stdinSizes: Array<number> = []
  // Keyed `workspace/name`, as the gateway scopes names.
  const live = new Set<string>()

  const keyOf = (name: string, scope: WorkspaceSelector | undefined) =>
    `${scope?.selection.case === "workspace" ? scope.selection.value : ""}/${name}`

  const sandbox = (name: string) => ({
    metadata: { id: `id-${name}`, name },
    status: { phase: options.phase ?? SandboxPhase.READY },
  })

  const requireLive = (name: string, scope: WorkspaceSelector | undefined) => {
    if (!live.has(keyOf(name, scope))) {
      throw new ConnectError(`no sandbox ${name}`, Code.NotFound)
    }
  }

  const transport = createRouterTransport(({ service }) => {
    service(OpenShell, {
      createSandbox: (request) => {
        if (options.createError !== undefined) throw options.createError
        creates.push(request)
        const name = request.name === "" ? "generated" : request.name
        live.add(keyOf(name, request.workspaceScope))
        return { sandbox: sandbox(name) }
      },
      getSandbox: (request) => {
        requireLive(request.name, request.workspaceScope)
        return { sandbox: sandbox(request.name) }
      },
      deleteSandbox: (request) => {
        deletes.push(request.name)
        const existed = live.delete(keyOf(request.name, request.workspaceScope))
        return {
          outcome: existed ? DeletionOutcome.ACCEPTED : DeletionOutcome.ALREADY_ABSENT,
          sandboxId: `id-${request.name}`,
        }
      },
      exposeService: (request) => ({
        url: options.serviceUrl ?? `https://${request.sandbox}-${request.name}.test`,
      }),
      execSandboxInteractive: async function* (inputs, context) {
        const input = inputs[Symbol.asyncIterator]()
        const first = await input.next()
        if (first.done === true || first.value.payload.case !== "start") {
          throw new ConnectError("expected start", Code.InvalidArgument)
        }
        const start = first.value.payload.value
        requireLive(start.sandbox, start.workspaceScope)
        const [program = "", ...args] = start.command
        const child = spawn(program, args, {
          cwd: start.workdir === "" ? cwd : start.workdir,
          env: { PATH: process.env["PATH"], ...start.environment },
          detached: true,
        })
        const output = new PassThrough({ objectMode: true })
        child.stdin.on("error", () => {})
        child.stdout.on("data", (data: Buffer) =>
          output.write({ payload: { case: "stdout", value: { data } } }),
        )
        child.stderr.on("data", (data: Buffer) =>
          output.write({ payload: { case: "stderr", value: { data } } }),
        )
        child.on("close", (code) => {
          output.end({ payload: { case: "exit", value: { exitCode: code ?? 137 } } })
        })
        // The real gateway kills the process group when the call is cancelled.
        context.signal.addEventListener("abort", () => {
          if (child.pid !== undefined && child.exitCode === null)
            process.kill(-child.pid, "SIGKILL")
        })
        const feed = async () => {
          let size = 0
          for (let next = await input.next(); next.done !== true; next = await input.next()) {
            if (next.value.payload.case !== "stdin") continue
            size += next.value.payload.value.length
            child.stdin.write(next.value.payload.value)
          }
          stdinSizes.push(size)
          child.stdin.end()
        }
        feed().catch(() => child.stdin.end())
        yield* output
      },
    })
  })

  return { client: new SandboxClient(transport), creates, deletes, stdinSizes, live }
}

const withGateway = (options: GatewayOptions = {}) =>
  Effect.acquireRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), "openshell-")))),
    (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
  ).pipe(Effect.map((dir) => ({ dir, ...makeGateway(dir, options) })))

const createOn = (client: SandboxClient, request: OpenShellCreateRequest = {}) =>
  Effect.flatMap(OpenShellSandbox, (s) => s.create(request)).pipe(
    Effect.provide(layerFromClient(client)),
  )

const withSandbox = Effect.gen(function* () {
  const gateway = yield* withGateway()
  const sandbox = yield* createOn(gateway.client)
  return { ...gateway, sandbox }
})

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

const isAlive = (pid: number) => spawn("kill", ["-0", `${pid}`])

/** Resolves once the local process is gone. */
const waitGone = (pid: number): Effect.Effect<void> =>
  Effect.callback<boolean>((resume) => {
    isAlive(pid).on("close", (code) => resume(Effect.succeed(code !== 0)))
  }).pipe(
    Effect.flatMap((gone) =>
      gone ? Effect.void : Effect.andThen(Effect.sleep("20 millis"), waitGone(pid)),
    ),
  )

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

describe("files", () => {
  // Relative, so a leading dash reaches the command as it is.
  const hostileNames = [
    "plain.txt",
    "-rf",
    "--",
    "-",
    "two words",
    "new\nline",
    "$(touch pwned)",
    "`touch pwned`; touch pwned",
    'it\'s "quoted"',
    "*",
    "back\\slash",
    "ünïcode",
  ]

  it.live.each(hostileNames)("round-trips binary contents at %j", (name) =>
    Effect.gen(function* () {
      const { sandbox, dir } = yield* withSandbox
      const contents = Uint8Array.from({ length: 512 }, (_, i) => i % 256)

      yield* sandbox.files.write(name, contents)
      expect(yield* Effect.promise(() => fs.readdir(dir))).toEqual([name])
      expect(Uint8Array.from(yield* sandbox.files.read(name))).toEqual(contents)
      expect(yield* sandbox.files.exists(name)).toBe(true)

      yield* sandbox.files.remove(name)
      expect(yield* sandbox.files.exists(name)).toBe(false)
    }).pipe(Effect.scoped),
  )

  it.live("splits a large write below the stdin limit and replaces the old file", () =>
    Effect.gen(function* () {
      const { sandbox, dir, stdinSizes } = yield* withSandbox
      const contents = Uint8Array.from({ length: 5_000_001 }, (_, i) => (i * 31) % 256)

      yield* sandbox.files.write("big.bin", "x".repeat(10))
      yield* sandbox.files.write("big.bin", contents)

      const written = yield* Effect.promise(() => fs.readFile(join(dir, "big.bin")))
      expect(written.equals(contents)).toBe(true)
      expect(Math.max(...stdinSizes)).toBeLessThan(4 * 1024 * 1024)
      expect(Buffer.from(yield* sandbox.files.read("big.bin")).equals(contents)).toBe(true)
    }).pipe(Effect.scoped),
  )

  it.live("writes an empty file", () =>
    Effect.gen(function* () {
      const { sandbox } = yield* withSandbox
      yield* sandbox.files.write("empty", "")
      expect((yield* sandbox.files.read("empty")).length).toBe(0)
    }).pipe(Effect.scoped),
  )

  it.live("lists every kind, including dotfiles and newlines in names", () =>
    Effect.gen(function* () {
      const { sandbox, dir } = yield* withSandbox
      yield* Effect.promise(() => fs.mkdir(join(dir, "-d/sub"), { recursive: true }))
      yield* Effect.promise(() => fs.writeFile(join(dir, "-d/a\nb"), ""))
      yield* Effect.promise(() => fs.writeFile(join(dir, "-d/.hidden"), ""))
      yield* Effect.promise(() => fs.writeFile(join(dir, "-d/..odd"), ""))
      yield* Effect.promise(() => fs.symlink("/nowhere", join(dir, "-d/dangling")))

      const entries = yield* sandbox.files.list("-d/")
      expect(new Map(entries.map((e) => [e.path, e.kind]))).toEqual(
        new Map([
          ["-d/a\nb", "file"],
          ["-d/.hidden", "file"],
          ["-d/..odd", "file"],
          ["-d/dangling", "symlink"],
          ["-d/sub", "directory"],
        ]),
      )
      expect(yield* sandbox.files.list("-d/sub")).toEqual([])
    }).pipe(Effect.scoped),
  )

  it.live("fails on missing paths with the command's message", () =>
    Effect.gen(function* () {
      const { sandbox } = yield* withSandbox
      const errors = [
        yield* Effect.flip(sandbox.files.read("missing")),
        yield* Effect.flip(sandbox.files.list("missing")),
        yield* Effect.flip(sandbox.files.remove("missing")),
        yield* Effect.flip(sandbox.files.write("missing/child", "x")),
      ]
      errors.forEach((error) => {
        expect(error).toMatchObject({
          _tag: "SandboxExecFailed",
          reason: expect.stringContaining("missing"),
        })
      })
    }).pipe(Effect.scoped),
  )

  it.live("removes a link without touching its target, and never a full directory", () =>
    Effect.gen(function* () {
      const { sandbox, dir } = yield* withSandbox
      yield* sandbox.files.mkdir("deep/er")
      yield* Effect.promise(() => fs.symlink("deep", join(dir, "link")))

      yield* sandbox.files.remove("link")
      expect(yield* sandbox.files.exists("deep/er")).toBe(true)
      expect((yield* Effect.flip(sandbox.files.remove("deep")))._tag).toBe("SandboxExecFailed")
      yield* sandbox.files.remove("deep/er")
      expect(yield* sandbox.files.list("deep")).toEqual([])
    }).pipe(Effect.scoped),
  )

  it.live("reports a dangling link as existing", () =>
    Effect.gen(function* () {
      const { sandbox, dir } = yield* withSandbox
      yield* Effect.promise(() => fs.symlink("/nowhere", join(dir, "dangling")))
      expect(yield* sandbox.files.exists("dangling")).toBe(true)
    }).pipe(Effect.scoped),
  )
})

// ---------------------------------------------------------------------------
// Exec and spawn
// ---------------------------------------------------------------------------

describe("exec", () => {
  it.live("separates output, and passes env and cwd", () =>
    Effect.gen(function* () {
      const { sandbox, dir } = yield* withSandbox
      yield* sandbox.files.mkdir("work")
      const result = yield* sandbox.exec({
        cmd: 'printf "$FOO"; pwd >&2; exit 7',
        env: { FOO: "b a r" },
        cwd: join(dir, "work"),
      })
      expect(result).toMatchObject({
        exitCode: 7,
        stdout: "b a r",
        stderr: `${join(dir, "work")}\n`,
      })
    }).pipe(Effect.scoped),
  )

  it.live("closes stdin when none is given, and delivers it when it is", () =>
    Effect.gen(function* () {
      const { sandbox } = yield* withSandbox
      expect((yield* sandbox.exec({ cmd: ["cat"] })).stdout).toBe("")
      const stdin = "é".repeat(100_000)
      expect((yield* sandbox.exec({ cmd: ["cat"], stdin })).stdout).toBe(stdin)
    }).pipe(Effect.scoped),
  )

  it.live("rejects oversized stdin and empty argv before running anything", () =>
    Effect.gen(function* () {
      const { sandbox, stdinSizes } = yield* withSandbox
      const stdin = new Uint8Array(4 * 1024 * 1024 + 1)
      expect(yield* Effect.flip(sandbox.exec({ cmd: ["cat"], stdin }))).toMatchObject({
        _tag: "SandboxInvalidRequest",
        param: "stdin",
      })
      expect(yield* Effect.flip(sandbox.exec({ cmd: [] }))).toMatchObject({
        _tag: "SandboxInvalidRequest",
        param: "cmd",
      })
      expect(stdinSizes).toEqual([])
    }).pipe(Effect.scoped),
  )

  it.live("times out with SandboxTimeout and stops the process", () =>
    Effect.gen(function* () {
      const { sandbox, dir } = yield* withSandbox
      const error = yield* Effect.flip(
        sandbox.exec({ cmd: "echo $$ > pid; sleep 30", timeout: "500 millis" }),
      )
      expect(error).toMatchObject({ _tag: "SandboxTimeout", operation: "exec" })
      const pid = yield* Effect.promise(() => fs.readFile(join(dir, "pid"), "utf8"))
      yield* waitGone(Number(pid))
    }).pipe(Effect.scoped),
  )

  it.live("stops the process when the stream is abandoned", () =>
    Effect.gen(function* () {
      const { sandbox } = yield* withSandbox
      const [first] = yield* sandbox
        .execStream({ cmd: "echo $$; sleep 30" })
        .pipe(Stream.take(1), Stream.runCollect)
      expect(first?._tag).toBe("Stdout")
      if (first?._tag === "Stdout") yield* waitGone(Number(text(first.chunk)))
    }).pipe(Effect.scoped),
  )

  it.live("fails with SandboxNotFound once the sandbox is gone", () =>
    Effect.gen(function* () {
      const { sandbox, live } = yield* withSandbox
      live.clear()
      expect(yield* Effect.flip(sandbox.exec({ cmd: ["true"] }))).toMatchObject({
        _tag: "SandboxNotFound",
        id: sandbox.id,
      })
    }).pipe(Effect.scoped),
  )
})

describe("spawn", () => {
  it.live("keeps running after a partial read of events", () =>
    Effect.gen(function* () {
      const { sandbox } = yield* withSandbox
      const stdin = yield* Deferred.make<Uint8Array>()
      const process = yield* sandbox.spawn({
        cmd: "echo ready; cat; exit 4",
        stdin: Stream.fromEffect(Deferred.await(stdin)),
      })
      const ready = yield* process.events.pipe(Stream.take(1), Stream.runCollect)
      expect(ready.map((e) => e._tag)).toEqual(["Stdout"])

      yield* Deferred.succeed(stdin, new TextEncoder().encode("later"))
      const rest = yield* Stream.runCollect(process.events)
      expect(rest).toMatchObject([{ _tag: "Stdout" }, { _tag: "Complete", exitCode: 4 }])
      expect(yield* process.exit).toEqual({ exitCode: 4 })
    }).pipe(Effect.scoped),
  )

  const firstPid = (process: Sandbox.ProcessHandle) =>
    process.events.pipe(
      Stream.take(1),
      Stream.runCollect,
      Effect.map(A.map((e) => (e._tag === "Stdout" ? Number(text(e.chunk)) : 0))),
      Effect.map(([pid = 0]) => pid),
    )

  it.live("kill stops the process, and exit says so instead of inventing a code", () =>
    Effect.gen(function* () {
      const { sandbox } = yield* withSandbox
      const process = yield* sandbox.spawn({ cmd: "echo $$; sleep 30" })
      const pid = yield* firstPid(process)
      const exit = yield* Effect.forkChild(Effect.flip(process.exit))

      yield* process.kill
      yield* waitGone(pid)
      expect(yield* Fiber.join(exit)).toMatchObject({
        _tag: "SandboxExecFailed",
        reason: expect.stringContaining("killed"),
      })
    }).pipe(Effect.scoped),
  )

  it.live("closing the scope stops the process while nobody reads its events", () =>
    Effect.gen(function* () {
      const { sandbox } = yield* withSandbox
      const pid = yield* Effect.scoped(
        Effect.flatMap(sandbox.spawn({ cmd: "echo $$; sleep 30" }), firstPid),
      )
      expect(pid).toBeGreaterThan(0)
      yield* waitGone(pid)
    }).pipe(Effect.scoped),
  )
})

// ---------------------------------------------------------------------------
// Network policy
// ---------------------------------------------------------------------------

describe("network", () => {
  const policyOf = (request: OpenShellCreateRequest) =>
    Effect.gen(function* () {
      const { client, creates } = yield* withGateway()
      yield* createOn(client, request)
      return creates[0]?.spec?.policy
    }).pipe(Effect.scoped)

  it.live("leaves the policy to the gateway when nothing is asked", () =>
    Effect.gen(function* () {
      expect(yield* policyOf({})).toBeUndefined()
    }),
  )

  it.live("blocks without locking the workload out of its own filesystem", () =>
    Effect.gen(function* () {
      const policy = yield* policyOf({ network: Network.blocked })
      expect(policy?.networkPolicies).toEqual({})
      expect(policy?.filesystem).toMatchObject({
        includeWorkdir: true,
        readOnly: expect.arrayContaining(["/bin", "/usr", "/lib"]),
        readWrite: ["/tmp", "/dev/null"],
      })
    }),
  )

  it.live("opens hosts and CIDRs for every program on 443 and 80", () =>
    Effect.gen(function* () {
      const policy = yield* policyOf({
        network: Network.allow({
          hosts: ["api.openai.com", "*.github.com", "api.openai.com"],
          cidrs: ["10.0.0.0/8", "2001:db8::/32", "203.0.113.7"],
        }),
      })
      const rule = policy?.networkPolicies["effect-uai"]
      expect(rule?.binaries.map((b) => b.path)).toEqual(["/**"])
      expect(rule?.endpoints.map((e) => [e.host, e.ports, e.allowedIps])).toEqual([
        ["api.openai.com", [443, 80], []],
        ["*.github.com", [443, 80], []],
        ["", [443, 80], ["10.0.0.0/8", "2001:db8::/32", "203.0.113.7"]],
      ])
      expect(policy?.filesystem?.readOnly).toContain("/usr")
    }),
  )

  const failureOf = (request: OpenShellCreateRequest) =>
    Effect.gen(function* () {
      const { client, creates } = yield* withGateway()
      const error = yield* Effect.flip(createOn(client, request))
      expect(creates).toEqual([])
      return error
    }).pipe(Effect.scoped)

  it.live.each([
    "*",
    "**",
    "*.com",
    "a**.example.com",
    "api.**.example.com",
    "api.x*.example.com",
    "https://example.com",
    "example.com:8080",
    "example.com/path",
    "example.com.",
    "",
  ])("rejects host %j", (host) =>
    Effect.gen(function* () {
      expect(yield* failureOf({ network: Network.allowHosts(host) })).toMatchObject({
        _tag: "SandboxInvalidRequest",
        param: "network.hosts",
      })
    }),
  )

  it.live.each([
    "0.0.0.0/0",
    "::/0",
    "127.0.0.1",
    "169.254.169.254/32",
    "168.0.0.0/5",
    "fe80::1/128",
    "10.0.0.0/33",
    "10.0.0.0/",
    "10.0.0.0/8/8",
    "example.com",
  ])("rejects CIDR %j", (cidr) =>
    Effect.gen(function* () {
      expect(yield* failureOf({ network: Network.allowCidrs(cidr) })).toMatchObject({
        _tag: "SandboxInvalidRequest",
        param: "network.cidrs",
      })
    }),
  )

  it.live("rejects requests it could only honour in part", () =>
    Effect.gen(function* () {
      expect(yield* failureOf({ network: Network.open })).toMatchObject({
        _tag: "SandboxUnsupported",
        capability: "network.Open",
      })
      expect(yield* failureOf({ network: Network.blocked, providers: ["github"] })).toMatchObject({
        _tag: "SandboxInvalidRequest",
        param: "network",
      })
      expect(yield* failureOf({ network: Network.blocked, policy: { version: 1 } })).toMatchObject({
        _tag: "SandboxInvalidRequest",
        param: "policy",
      })
    }),
  )
})

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

describe("lifecycle", () => {
  it.live("destroys on scope close, unless detached", () =>
    Effect.gen(function* () {
      const { client, live } = yield* withGateway()
      yield* Effect.scoped(createOn(client, { name: "short" }))
      expect([...live]).toEqual([])
      yield* Effect.scoped(createOn(client, { name: "long", detached: true }))
      expect([...live]).toEqual(["default/long"])
    }).pipe(Effect.scoped),
  )

  it.live.each([true, false])(
    "deletes a sandbox that never gets ready once (detached: %s)",
    (detached) =>
      Effect.gen(function* () {
        const { client, deletes } = yield* withGateway({ phase: SandboxPhase.ERROR })
        const error = yield* createOn(client, { name: "broken", detached }).pipe(
          Effect.scoped,
          Effect.flip,
        )
        expect(error).toMatchObject({
          _tag: "SandboxCreateFailed",
          reason: expect.stringContaining("error phase"),
        })
        expect(deletes).toEqual(["broken"])
      }).pipe(Effect.scoped),
  )

  it.live("bounds the wait for readiness", () =>
    Effect.gen(function* () {
      const { client } = yield* withGateway({ phase: SandboxPhase.PROVISIONING })
      const error = yield* Effect.flatMap(OpenShellSandbox, (s) => s.create({})).pipe(
        Effect.provide(layerFromClient(client, { readyTimeout: "50 millis" })),
        Effect.flip,
      )
      expect(error).toMatchObject({ _tag: "SandboxTimeout", operation: "create" })
    }).pipe(Effect.scoped),
  )

  it.live("keeps a foreign workspace in the id, so attach finds the sandbox again", () =>
    Effect.gen(function* () {
      const { client, live } = yield* withGateway()
      const created = yield* createOn(client, { name: "job", workspace: "team-a" })
      expect(created.id).toBe("team-a/job")
      expect([...live]).toEqual(["team-a/job"])

      const attached = yield* Sandbox.attach(created.id).pipe(
        Effect.provide(layerFromClient(client)),
      )
      expect((yield* attached.exec({ cmd: "echo hi" })).stdout).toBe("hi\n")
      const local = yield* createOn(client, { name: "local" })
      expect(local.id).toBe("local")
    }).pipe(Effect.scoped),
  )

  it.live("passes the narrowed options on", () =>
    Effect.gen(function* () {
      const { client, creates } = yield* withGateway()
      yield* createOn(client, {
        image: Image.registry("python:3.12"),
        env: { A: "1" },
        labels: { team: "agents" },
        gpu: true,
        providers: ["github"],
      })
      expect(creates[0]).toMatchObject({
        labels: { team: "agents" },
        spec: {
          environment: { A: "1" },
          providers: ["github"],
          template: { image: "python:3.12" },
          resourceRequirements: { gpu: {} },
        },
      })
    }).pipe(Effect.scoped),
  )

  it.live("treats a missing sandbox as destroyed, but not as attachable", () =>
    Effect.gen(function* () {
      const { client } = yield* withGateway()
      const id = Sandbox.SandboxId("nobody")
      const provider = layerFromClient(client)
      yield* Sandbox.destroy(id).pipe(Effect.provide(provider))
      expect(yield* Sandbox.attach(id).pipe(Effect.provide(provider), Effect.flip)).toMatchObject({
        _tag: "SandboxNotFound",
        id: "nobody",
      })
    }).pipe(Effect.scoped),
  )

  it.live.each([
    [Code.AlreadyExists, { _tag: "SandboxAlreadyExists", id: "taken" }],
    [Code.PermissionDenied, { _tag: "SandboxAuthFailed", subtype: "permission" }],
    [Code.Unauthenticated, { _tag: "SandboxAuthFailed", subtype: "auth" }],
    [Code.ResourceExhausted, { _tag: "SandboxQuotaExceeded" }],
    [Code.InvalidArgument, { _tag: "SandboxInvalidRequest" }],
    [Code.NotFound, { _tag: "SandboxCreateFailed" }],
    [Code.Unavailable, { _tag: "SandboxCreateFailed" }],
  ] as const)("maps gRPC status %s on create", ([code, expected]) =>
    Effect.gen(function* () {
      const { client } = yield* withGateway({ createError: new ConnectError("no", code) })
      expect(yield* Effect.flip(createOn(client, { name: "taken" }))).toMatchObject(expected)
    }).pipe(Effect.scoped),
  )
})

describe("generic surface", () => {
  const genericFailure = (request: Sandbox.CommonCreateRequest) =>
    Effect.gen(function* () {
      const { client, creates } = yield* withGateway()
      const error = yield* Sandbox.create(request).pipe(
        Effect.provide(layerFromClient(client)),
        Effect.flip,
      )
      expect(creates).toEqual([])
      return error
    }).pipe(Effect.scoped)

  it.live("rejects fields OpenShell cannot honour instead of dropping them", () =>
    Effect.gen(function* () {
      const secret = { name: "KEY", value: Redacted.make("s"), hosts: ["api.example.com"] }
      const volume = { id: Sandbox.VolumeId("data"), mountPath: "/data" }
      const capabilities = [
        yield* genericFailure({ timeout: "1 minute" }),
        yield* genericFailure({ secrets: [secret] }),
        yield* genericFailure({ volumes: [volume] }),
        yield* genericFailure({ image: Image.snapshot("warm") }),
        yield* genericFailure({ image: Image.dockerfile("FROM scratch") }),
      ].map((e) => (e._tag === "SandboxUnsupported" ? e.capability : e._tag))
      expect(capabilities).toEqual(["timeout", "secrets", "volumes", "image", "image"])
    }),
  )

  it.live("exposes each port under its own service", () =>
    Effect.gen(function* () {
      const { client, sandbox } = yield* withSandbox
      const expose = (port: number) =>
        Sandbox.exposePort(sandbox, port).pipe(Effect.provide(layerFromClient(client)))
      expect(yield* expose(3000)).toEqual({ url: "https://generated-port-3000.test" })
      expect(yield* expose(3001)).toEqual({ url: "https://generated-port-3001.test" })
    }).pipe(Effect.scoped),
  )

  it.live("reports a gateway without service addresses", () =>
    Effect.gen(function* () {
      const { client } = yield* withGateway({ serviceUrl: "" })
      const sandbox = yield* createOn(client)
      const error = yield* Sandbox.exposePort(sandbox, 3000).pipe(
        Effect.provide(layerFromClient(client)),
        Effect.flip,
      )
      expect(error).toMatchObject({ _tag: "SandboxUnsupported", capability: "ports.expose" })
    }).pipe(Effect.scoped),
  )
})

describe("layer", () => {
  it.live("fails with a typed error on a certificate without its key", () =>
    Effect.gen(function* () {
      const error = yield* Sandbox.list.pipe(
        Effect.provide(layer({ gateway: "https://localhost:1", clientCert: "cert" })),
        Effect.flip,
      )
      expect(error).toMatchObject({
        _tag: "SandboxInvalidRequest",
        reason: expect.stringContaining("clientKey"),
      })
    }),
  )
})

import { spawn, type ChildProcess } from "node:child_process"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "@effect/vitest"
import * as Sandbox from "@effect-uai/core/Sandbox"
import { SandboxUnsupported, type SandboxError } from "@effect-uai/core/SandboxError"
import { Deferred, Effect, Exit, Fiber, Layer, Redacted, Result, Scope, Stream } from "effect"
import { expect, expectTypeOf } from "vitest"
import { WebSocketServer, type WebSocket } from "ws"
import { cloud, DockerSandbox, local } from "./DockerSandbox.js"
import { makeFiles } from "./files.js"

// ---------------------------------------------------------------------------
// A Docker Sandboxes API in this process. The real SDK talks to it, and the
// "sandbox" runs its processes on this machine.
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>

type Recorded = { readonly method: string; readonly path: string; readonly body: Json }

type Options = {
  /** Answers that replace the default one, keyed by `METHOD /path`. */
  readonly answers?: Record<string, { readonly status: number; readonly body: Json }>
  readonly unserved?: ReadonlyArray<string>
  readonly sandbox?: Json
  /** Frames sent to an attachment before the output. */
  readonly preamble?: ReadonlyArray<Json>
}

const ACTIONS = [
  ...["create", "get", "list", "delete", "start"].map((a) => `sandbox.${a}`),
  ...["start", "get", "signal", "interact", "get_output"].map((a) => `process.${a}`),
  ...["port.create", "operation.get"],
]

const INPUTS = [
  "storage.host_path",
  "bindings.credentials",
  "bindings.credentials.secret",
  "bindings.volumes",
  "on_timeout",
  "policy_ids",
]

const fakeDocker = (options: Options = {}) =>
  Effect.gen(function* () {
    const requests: Array<Recorded> = []
    const children: Array<ChildProcess> = []
    const sockets = new Map<string, WebSocket>()
    const frames = new Map<string, Array<Json>>()

    const emit = (id: string, frame: Json) => {
      frames.get(id)?.push(frame)
      sockets.get(id)?.send(JSON.stringify(frame))
    }

    const startProcess = (body: Json) => {
      const id = `p${children.length}`
      const [command, ...args] = body.cmd as [string, ...Array<string>]
      const child = spawn(command, args, {
        env: { ...process.env, ...(body.env as Record<string, string> | undefined) },
        cwd: body.working_dir as string | undefined,
      })
      children.push(child)
      frames.set(id, [...(options.preamble ?? [])])
      const sequence = { value: 0 }
      const output = (stream: string) => (data: Buffer) =>
        emit(id, {
          chunk: {
            stream,
            data: data.toString("base64"),
            stream_sequence: String(++sequence.value),
          },
        })
      child.stdin?.on("error", () => {})
      child.stdout?.on("data", output("stdout"))
      child.stderr?.on("data", output("stderr"))
      child.on("close", (code) => emit(id, { exited: { exit_code: code ?? 137 } }))
      return { id, status: "running", last_stream_sequence: "0", label: "", pid: child.pid }
    }

    const sandbox = { id: "sb1", status: "running", ...options.sandbox }

    const answer = (request: Recorded): { status: number; body?: Json } => {
      const signal = /processes\/p(\d+)\/signal$/.exec(request.path)
      if (signal) {
        children[Number(signal[1])]?.kill("SIGKILL")
        return { status: 204 }
      }
      const routes: Record<string, () => { status: number; body?: Json }> = {
        "GET /v0/features": () => ({
          status: 200,
          body: {
            actions: Object.fromEntries(
              ACTIONS.map((name) => [
                name,
                {
                  served: !options.unserved?.includes(name),
                  inputs: INPUTS.filter((input) => !options.unserved?.includes(input)),
                  secret_types: ["token"],
                },
              ]),
            ),
          },
        }),
        "POST /v0/sandboxes": () => ({ status: 201, body: sandbox }),
        "GET /v0/sandboxes": () => ({
          status: 200,
          body: { sandboxes: [{ ...sandbox, display_name: "agent" }], total_count: 1 },
        }),
        "GET /v0/sandboxes/sb1": () => ({ status: 200, body: sandbox }),
        "POST /v0/sandboxes/sb1/start": () => ({
          status: 200,
          body: { ...sandbox, status: "running" },
        }),
        "DELETE /v0/sandboxes/sb1": () => ({ status: 204 }),
        "POST /v0/sandboxes/sb1/processes": () => ({
          status: 201,
          body: startProcess(request.body),
        }),
      }
      const key = `${request.method} ${request.path}`
      return options.answers?.[key] ?? routes[key]?.() ?? { status: 404, body: notFound }
    }

    const handle = async (req: IncomingMessage, res: ServerResponse) => {
      const parts: Array<Buffer> = []
      for await (const part of req) parts.push(part)
      const text = Buffer.concat(parts).toString("utf8")
      const request = {
        method: req.method ?? "",
        path: (req.url ?? "").split("?")[0] ?? "",
        body: text === "" ? {} : (JSON.parse(text) as Json),
      }
      requests.push(request)
      const { status, body } = answer(request)
      res.writeHead(status, { "content-type": "application/json" })
      res.end(body === undefined ? undefined : JSON.stringify(body))
    }

    const server = createServer((req, res) => void handle(req, res))
    const upgrades = new WebSocketServer({ server, handleProtocols: () => "sandboxes.v1" })
    upgrades.on("connection", (socket, req) => {
      const id = /processes\/(p\d+)\/interact/.exec(req.url ?? "")?.[1] ?? ""
      const stdin = children[Number(id.slice(1))]?.stdin
      socket.on("message", (raw) => {
        const frame = JSON.parse(raw.toString()) as Json
        if (frame.attach !== undefined) {
          for (const retained of frames.get(id) ?? []) socket.send(JSON.stringify(retained))
          sockets.set(id, socket)
        }
        if (typeof frame.stdin === "string") stdin?.write(Buffer.from(frame.stdin, "base64"))
        if (frame.close_stdin === true) stdin?.end()
      })
    })

    yield* Effect.acquireRelease(
      Effect.callback<void>((resume) => {
        server.listen(0, "127.0.0.1", () => resume(Effect.void))
      }),
      () =>
        Effect.callback<void>((resume) => {
          children.forEach((child) => child.kill("SIGKILL"))
          upgrades.clients.forEach((socket) => socket.terminate())
          server.closeAllConnections()
          server.close(() => resume(Effect.void))
        }),
    )

    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const client = { retryPolicy: { maxAttempts: 1 }, pollIntervalMs: 5 }
    return {
      requests,
      child: (index: number) => children[index]!,
      count: (key: string) => requests.filter((r) => `${r.method} ${r.path}` === key).length,
      created: () => requests.find((r) => `${r.method} ${r.path}` === "POST /v0/sandboxes")?.body,
      local: local({ baseUrl: url, client }),
      cloud: cloud({
        token: Redacted.make("token"),
        apiBaseUrl: url,
        allowInsecureHttp: true,
        client,
      }),
      localWithKits: local({ baseUrl: url, client, defaultKits: ["docker/shell-kit"] }),
    }
  })

const refusal = (code: string, details?: Json): Json => ({
  error: { code, message: "refused", details },
})

const notFound = refusal("not_found")

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

const exited = (child: ChildProcess) =>
  Effect.callback<void>((resume) => {
    if (child.exitCode !== null || child.signalCode !== null) return resume(Effect.void)
    child.once("exit", () => resume(Effect.void))
  }).pipe(Effect.timeout("5 seconds"))

const createTyped = (request: Parameters<DockerSandbox["Service"]["create"]>[0]) =>
  Effect.flatMap(DockerSandbox, (docker) => docker.create(request))

const DELETE = "DELETE /v0/sandboxes/sb1"

describe("lifecycle", () => {
  it.live("deletes the sandbox on scope close unless it is detached", () =>
    Effect.gen(function* () {
      const docker = yield* fakeDocker()
      yield* createTyped({ detached: true }).pipe(Effect.scoped, Effect.provide(docker.local))
      expect(docker.count(DELETE)).toBe(0)
      yield* createTyped({}).pipe(Effect.scoped, Effect.provide(docker.local))
      expect(docker.count(DELETE)).toBe(1)
    }),
  )

  it.live("attach starts a stopped sandbox and never deletes it", () =>
    Effect.gen(function* () {
      const docker = yield* fakeDocker({ sandbox: { status: "stopped" } })
      const sandbox = yield* Sandbox.attach(Sandbox.SandboxId("sb1")).pipe(
        Effect.scoped,
        Effect.provide(docker.local),
      )
      expect(sandbox.id).toBe("sb1")
      expect(docker.count("POST /v0/sandboxes/sb1/start")).toBe(1)
      expect(docker.count(DELETE)).toBe(0)
    }),
  )

  it.live("lists ids with their display names", () =>
    Effect.gen(function* () {
      const docker = yield* fakeDocker()
      const refs = yield* Sandbox.list.pipe(Effect.provide(docker.local))
      expect(refs).toEqual([{ id: "sb1", name: "agent" }])
    }),
  )
})

describe("create request", () => {
  it.live("sends the narrowed fields, and binds no stored secret unasked", () =>
    Effect.gen(function* () {
      const docker = yield* fakeDocker()
      yield* createTyped({
        name: "agent",
        kits: ["docker/node-kit"],
        memory: "1.5 MiB",
        cpus: 2,
        env: { A: "1" },
        policyIds: ["pol1"],
        credentials: [
          { service: "github", secretId: "sec1" },
          { service: "npm", token: Redacted.make("npm-token") },
        ],
        volumes: [{ id: Sandbox.VolumeId("vol1"), mountPath: "/cache" }],
        timeout: "1500 millis",
      }).pipe(Effect.scoped, Effect.provide(docker.cloud))
      expect(docker.created()).toEqual({
        display_name: "agent",
        kits: [{ ref: "docker/node-kit" }],
        resources: { cpus: 2, memory_mib: 2 },
        environment: { A: "1" },
        policy_ids: ["pol1"],
        timeout_seconds: 2,
        on_timeout: "delete",
        bindings: {
          credentials: [
            { service: "github", secret_id: "sec1" },
            { service: "npm", secret: expect.anything() },
          ],
          volumes: [{ path: "/cache", volume_id: "vol1" }],
        },
      })
      expect(JSON.stringify(docker.created())).toContain("npm-token")
      expect(docker.count("GET /v0/secrets")).toBe(0)
    }),
  )

  it.live("uses the configured kits for a request that names none", () =>
    Effect.gen(function* () {
      const docker = yield* fakeDocker()
      yield* Sandbox.create({}).pipe(Effect.scoped, Effect.provide(docker.localWithKits))
      expect(docker.created()).toMatchObject({ kits: [{ ref: "docker/shell-kit" }] })
    }),
  )

  it.live("deletes the sandbox when Docker did not mount the requested volume", () =>
    Effect.gen(function* () {
      const docker = yield* fakeDocker({
        sandbox: {
          bindings: { volumes: [{ path: "/cache", declared_by: "k", outcome: "ephemeral" }] },
        },
      })
      const error = yield* createTyped({
        detached: true,
        volumes: [{ id: Sandbox.VolumeId("vol1"), mountPath: "/cache" }],
      }).pipe(Effect.scoped, Effect.provide(docker.local), Effect.flip)
      expect(error).toMatchObject({ _tag: "SandboxInvalidRequest", param: "volumes" })
      expect(docker.count(DELETE)).toBe(1)
    }),
  )

  const generic: ReadonlyArray<readonly [string, Sandbox.CommonCreateRequest]> = [
    ["image.Registry", { image: Sandbox.ImageRef.Registry({ ref: "alpine" }) }],
    ["image.Snapshot", { image: Sandbox.ImageRef.Snapshot({ id: Sandbox.SnapshotId("s") }) }],
    ["image.Dockerfile", { image: Sandbox.ImageRef.Dockerfile({ contents: "FROM alpine" }) }],
    ["network.Blocked", { network: Sandbox.NetworkPolicy.Blocked() }],
    ["network.Allowlist", { network: Sandbox.NetworkPolicy.Allowlist({ hosts: ["a.com"] }) }],
    ["secrets", { secrets: [{ name: "K", value: Redacted.make("v"), hosts: ["a.com"] }] }],
    ["volumes", { volumes: [{ id: Sandbox.VolumeId("v"), mountPath: "/data" }] }],
    ["timeout", { timeout: "1 minute" }],
  ]

  it.live.each(generic)("refuses a generic %s before creating anything", ([capability, request]) =>
    Effect.gen(function* () {
      const docker = yield* fakeDocker()
      const error = yield* Sandbox.create(request).pipe(
        Effect.scoped,
        Effect.provide(docker.local),
        Effect.flip,
      )
      expect(error).toMatchObject({ _tag: "SandboxUnsupported", capability })
      expect(docker.created()).toBeUndefined()
    }),
  )

  it.live("refuses folders of this machine in the cloud", () =>
    Effect.gen(function* () {
      const docker = yield* fakeDocker()
      const error = yield* createTyped({
        storageMounts: [{ role: "workspace", hostPath: "/src" }],
      }).pipe(Effect.scoped, Effect.provide(docker.cloud), Effect.flip)
      expect(error).toMatchObject({ _tag: "SandboxUnsupported", capability: "storageMounts" })
    }),
  )
})

describe("errors", () => {
  it.live("turns an input the deployment does not serve into SandboxUnsupported", () =>
    Effect.gen(function* () {
      const docker = yield* fakeDocker({ unserved: ["policy_ids"] })
      const error = yield* createTyped({ policyIds: ["pol1"] }).pipe(
        Effect.scoped,
        Effect.provide(docker.local),
        Effect.flip,
      )
      expect(error).toMatchObject({
        _tag: "SandboxUnsupported",
        capability: "sandbox.create.policy_ids",
      })
    }),
  )

  const refusals: ReadonlyArray<readonly [string, number, Json]> = [
    ["SandboxAuthFailed", 401, {}],
    ["SandboxQuotaExceeded", 429, refusal("resource_exhausted")],
    ["SandboxAlreadyExists", 409, refusal("conflict", { reason: "NAME_IN_USE" })],
    ["SandboxInvalidRequest", 404, notFound],
    // What the daemon answers while its API is switched off.
    ["SandboxCreateFailed", 404, { message: "Not Found" }],
    ["SandboxCreateFailed", 500, refusal("internal")],
  ]

  it.live.each(refusals)("maps a refused create to %s", ([tag, status, body]) =>
    Effect.gen(function* () {
      const docker = yield* fakeDocker({
        answers: { "POST /v0/sandboxes": { status, body } },
      })
      const error = yield* createTyped({ name: "agent" }).pipe(
        Effect.scoped,
        Effect.provide(docker.local),
        Effect.flip,
      )
      expect(error._tag).toBe(tag)
    }),
  )

  it.live("reports an unknown id as SandboxNotFound", () =>
    Effect.gen(function* () {
      const docker = yield* fakeDocker()
      const error = yield* Sandbox.attach(Sandbox.SandboxId("gone")).pipe(
        Effect.scoped,
        Effect.provide(docker.local),
        Effect.flip,
      )
      expect(error).toMatchObject({ _tag: "SandboxNotFound", id: "gone" })
    }),
  )
})

/** A live sandbox on the fake API, for the rest of the test's scope. */
const running = (options?: Options) =>
  Effect.gen(function* () {
    const docker = yield* fakeDocker(options)
    const context = yield* Layer.build(docker.local)
    const sandbox = yield* Sandbox.create({}).pipe(Effect.provide(context))
    return { docker, sandbox }
  })

describe("processes", () => {
  it.live("runs an array as argv and a string through the shell", () =>
    Effect.gen(function* () {
      const { sandbox } = yield* running()
      const direct = yield* sandbox.exec({ cmd: ["printf", "%s", "$HOME; exit 3"] })
      expect(direct).toMatchObject({ exitCode: 0, stdout: "$HOME; exit 3", stderr: "" })
      const shell = yield* sandbox.exec({
        cmd: 'printf "$GREETING"; pwd >&2; exit 3',
        env: { GREETING: "hi" },
        cwd: "/",
      })
      expect(shell).toMatchObject({ exitCode: 3, stdout: "hi", stderr: "/\n" })
    }),
  )

  it.live("closes stdin for a command that gets none", () =>
    Effect.gen(function* () {
      const { sandbox } = yield* running()
      const fed = yield* sandbox.exec({ cmd: ["cat"], stdin: "hello" })
      expect(fed.stdout).toBe("hello")
      const unfed = yield* sandbox.exec({ cmd: ["cat"], timeout: "5 seconds" })
      expect(unfed).toMatchObject({ exitCode: 0, stdout: "" })
    }),
  )

  it.live("kills the process when exec exceeds its timeout", () =>
    Effect.gen(function* () {
      const { docker, sandbox } = yield* running()
      const error = yield* sandbox
        .exec({ cmd: ["sleep", "60"], timeout: "50 millis" })
        .pipe(Effect.flip)
      expect(error).toMatchObject({ _tag: "SandboxTimeout", operation: "exec" })
      yield* exited(docker.child(0))
    }),
  )

  it.live("kills the process when its stream is abandoned or interrupted", () =>
    Effect.gen(function* () {
      const { docker, sandbox } = yield* running()
      const first = yield* sandbox
        .execStream({ cmd: "echo one; exec sleep 60" })
        .pipe(Stream.take(1), Stream.runCollect)
      expect(first).toHaveLength(1)
      yield* exited(docker.child(0))

      const started = yield* Deferred.make<void>()
      const fiber = yield* sandbox.execStream({ cmd: "echo one; exec sleep 60" }).pipe(
        Stream.runForEach(() => Deferred.succeed(started, undefined)),
        Effect.forkChild,
      )
      yield* Deferred.await(started)
      yield* Fiber.interrupt(fiber)
      yield* exited(docker.child(1))
    }),
  )

  it.live("fails rather than return output whose start was discarded", () =>
    Effect.gen(function* () {
      const { sandbox } = yield* running({
        preamble: [{ retention: { oldest_available_cursor: "9", truncated: true } }],
      })
      const error = yield* sandbox.exec({ cmd: ["echo", "hi"] }).pipe(Effect.flip)
      expect(error).toMatchObject({ _tag: "SandboxExecFailed" })
    }),
  )

  it.live("spawn feeds streamed stdin and keeps output for a late reader", () =>
    Effect.gen(function* () {
      const { docker, sandbox } = yield* running()
      const handle = yield* sandbox.spawn({
        cmd: ["cat"],
        stdin: Stream.make("a", "b").pipe(Stream.map((s) => new TextEncoder().encode(s))),
      })
      expect(handle.pid).toBe(docker.child(0).pid)
      expect(yield* handle.exit).toEqual({ exitCode: 0 })
      const events = yield* Stream.runCollect(handle.events)
      const output = events.flatMap((e) => (e._tag === "Stdout" ? [text(e.chunk)] : []))
      expect(output.join("")).toBe("ab")
      expect(events.at(-1)).toMatchObject({ _tag: "Complete", exitCode: 0 })
    }),
  )

  it.live("spawn kills on request and on scope close", () =>
    Effect.gen(function* () {
      const { docker, sandbox } = yield* running()
      const killed = yield* sandbox.spawn({ cmd: ["sleep", "60"] })
      yield* killed.kill
      expect((yield* killed.exit).exitCode).not.toBe(0)

      const scope = yield* Scope.make()
      const scoped = yield* sandbox.spawn({ cmd: ["sleep", "60"] }).pipe(Scope.provide(scope))
      yield* Scope.close(scope, Exit.void)
      yield* exited(docker.child(1))
      expect(yield* scoped.exit.pipe(Effect.flip)).toMatchObject({ _tag: "SandboxExecFailed" })
    }),
  )
})

const temporaryFolder = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "docker-files-"))),
  (folder) => Effect.sync(() => rmSync(folder, { recursive: true, force: true })),
)

describe("files", () => {
  it.live("round-trips binary contents larger than one stdin frame", () =>
    Effect.gen(function* () {
      const { sandbox } = yield* running()
      const path = join(yield* temporaryFolder, "blob")
      const contents = Uint8Array.from({ length: 300_000 }, (_, i) => (i * 31) % 256)
      yield* sandbox.files.write(path, contents)
      expect(Buffer.compare(readFileSync(path), contents)).toBe(0)
      expect(Buffer.compare(yield* sandbox.files.read(path), contents)).toBe(0)
      yield* sandbox.files.write(path, "")
      expect(yield* sandbox.files.read(path)).toHaveLength(0)
    }),
  )

  it.live.each(["-rf", "$(touch pwned)", "a b\n'\"*?[x]", ".hidden", "..double", "ünï"])(
    "takes the file name %j literally",
    (name) =>
      Effect.gen(function* () {
        const { sandbox } = yield* running()
        const folder = yield* temporaryFolder
        const path = join(folder, name)
        yield* sandbox.files.write(path, "x")
        expect(yield* sandbox.files.list(folder)).toEqual([{ path, kind: "file" }])
        expect(yield* sandbox.files.exists(path)).toBe(true)
        yield* sandbox.files.remove(path)
        expect(yield* sandbox.files.exists(path)).toBe(false)
      }),
  )

  it.live("lists kinds without following links", () =>
    Effect.gen(function* () {
      const { sandbox } = yield* running()
      const folder = yield* temporaryFolder
      mkdirSync(join(folder, "dir"))
      writeFileSync(join(folder, "file"), "")
      symlinkSync("dir", join(folder, "link"))
      symlinkSync("missing", join(folder, "dangling"))
      const entries = yield* sandbox.files.list(folder)
      expect(
        Object.fromEntries(entries.map((e) => [e.path.slice(folder.length + 1), e.kind])),
      ).toEqual({ dir: "directory", file: "file", link: "symlink", dangling: "symlink" })
      yield* sandbox.files.mkdir(join(folder, "a/b"))
      expect(yield* sandbox.files.list(join(folder, "a/b"))).toEqual([])
    }),
  )

  it.live("fails on missing paths and on folders that are not empty", () =>
    Effect.gen(function* () {
      const { sandbox } = yield* running()
      const folder = yield* temporaryFolder
      writeFileSync(join(folder, "file"), "")
      const missing = join(folder, "missing")
      const attempts = [
        sandbox.files.read(missing),
        sandbox.files.remove(missing),
        sandbox.files.list(missing),
        sandbox.files.write(join(missing, "file"), "x"),
        sandbox.files.remove(folder),
      ]
      const results = yield* Effect.forEach(attempts, (attempt) =>
        Effect.result<unknown, SandboxError, never>(attempt),
      )
      expect(results.map((r) => Result.isFailure(r) && r.failure._tag)).toEqual(
        attempts.map(() => "SandboxExecFailed"),
      )
    }),
  )

  /** Runs argv on this machine, in `cwd`, with stdin changed by `corrupt`. */
  const runIn = (cwd: string, corrupt: (stdin: Uint8Array) => Uint8Array) =>
    makeFiles((argv, stdin) =>
      Effect.callback((resume) => {
        const [command, ...args] = argv
        const child = spawn(command!, args, { cwd })
        const stdout: Array<Buffer> = []
        const stderr: Array<Buffer> = []
        child.stdout.on("data", (chunk) => stdout.push(chunk))
        child.stderr.on("data", (chunk) => stderr.push(chunk))
        child.on("close", (exitCode) =>
          resume(
            Effect.succeed({
              exitCode: exitCode ?? 1,
              stdout: Buffer.concat(stdout),
              stderr: Buffer.concat(stderr).toString(),
            }),
          ),
        )
        // A command that never reads stdin can exit before this write lands.
        child.stdin.on("error", () => {})
        child.stdin.end(corrupt(stdin ?? new Uint8Array()))
      }),
    )

  it.live("does not read a relative path that starts with a dash as an option", () =>
    Effect.gen(function* () {
      const files = runIn(yield* temporaryFolder, (stdin) => stdin)
      yield* files.mkdir("-p")
      yield* files.write("-p/-n", "x")
      expect(text(yield* files.read("-p/-n"))).toBe("x")
      expect(yield* files.list("-p")).toEqual([{ path: "-p/-n", kind: "file" }])
      yield* files.remove("-p/-n")
      yield* files.remove("-p")
      expect(yield* files.exists("-p")).toBe(false)
    }),
  )

  it.live("reports a write whose input was cut short", () =>
    Effect.gen(function* () {
      const files = runIn(yield* temporaryFolder, (stdin) => stdin.slice(1))
      const error = yield* files.write("file", "hello").pipe(Effect.flip)
      expect(error).toMatchObject({ reason: "write file: incomplete write" })
    }),
  )
})

describe("ports", () => {
  const published = (port: Json) => ({
    answers: {
      "POST /v0/sandboxes/sb1/ports": {
        status: 201,
        body: { number: 8080, bindings: [], ...port },
      },
    },
  })

  it.live("exposes a cloud port through the generic helper", () =>
    Effect.gen(function* () {
      const docker = yield* fakeDocker(published({ url: "https://sb1.example.com" }))
      const exposed = yield* Sandbox.create({}).pipe(
        Effect.flatMap((sandbox) => Sandbox.exposePort(sandbox, 8080)),
        Effect.scoped,
        Effect.provide(docker.cloud),
      )
      expect(exposed).toEqual({ url: "https://sb1.example.com" })
    }),
  )

  it.live("fails when Docker publishes a port without a URL", () =>
    Effect.gen(function* () {
      const docker = yield* fakeDocker(published({}))
      const error = yield* Sandbox.create({}).pipe(
        Effect.flatMap((sandbox) => Sandbox.exposePort(sandbox, 8080)),
        Effect.scoped,
        Effect.provide(docker.cloud),
        Effect.flip,
      )
      expect(error).toBeInstanceOf(SandboxUnsupported)
    }),
  )

  it.live("gives a local port only through the typed tag", () =>
    Effect.gen(function* () {
      const url = "http://127.0.0.1:49152"
      const docker = yield* fakeDocker(published({ bindings: [{ protocol: "tcp", url }] }))
      yield* Effect.gen(function* () {
        const sandbox = yield* Sandbox.create({})
        const typed = yield* DockerSandbox
        expect(yield* typed.ports.expose(sandbox, 8080)).toEqual({ url })
        const generic = yield* Sandbox.Sandbox
        const error = yield* generic.ports.expose(sandbox, 8080).pipe(Effect.flip)
        expect(error._tag).toBe("SandboxUnsupported")
      }).pipe(Effect.scoped, Effect.provide(docker.local))
    }),
  )

  const bindings: ReadonlyArray<readonly [string, Json]> = [
    ["http://127.0.0.1:49152", { host_ip: "127.0.0.1" }],
    ["http://[::1]:49152", { host_ip: "::1" }],
    ["http://localhost:49152", { host_ip: "" }],
    ["http://localhost:49152", {}],
  ]

  it.live.each(bindings)("builds %s from what the local daemon bound", ([url, address]) =>
    Effect.gen(function* () {
      const binding = { protocol: "tcp", host_port: 49152, ...address }
      const docker = yield* fakeDocker(published({ bindings: [binding] }))
      yield* Effect.gen(function* () {
        const sandbox = yield* Sandbox.create({})
        const typed = yield* DockerSandbox
        expect(yield* typed.ports.expose(sandbox, 8080)).toEqual({ url })
      }).pipe(Effect.scoped, Effect.provide(docker.local))
    }),
  )

  it("marks port exposure on the cloud layer only", () => {
    expectTypeOf<Layer.Success<ReturnType<typeof cloud>>>().toEqualTypeOf<
      DockerSandbox | Sandbox.Sandbox | Sandbox.SandboxPortExposure
    >()
    expectTypeOf<Layer.Success<ReturnType<typeof local>>>().toEqualTypeOf<
      DockerSandbox | Sandbox.Sandbox
    >()
  })
})

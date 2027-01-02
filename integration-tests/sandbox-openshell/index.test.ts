/**
 * Integration test for `@effect-uai/openshell` against a live gateway.
 * Excluded from `pnpm test`; see README.md for the environment it needs.
 */
import { readFile } from "node:fs/promises"
import * as Sandbox from "@effect-uai/core/Sandbox"
import * as Image from "@effect-uai/core/SandboxImage"
import * as Network from "@effect-uai/core/SandboxNetwork"
import { layer as openShellLayer, OpenShellSandbox } from "@effect-uai/openshell/OpenShellSandbox"
import { describe, expect, it } from "@effect/vitest"
import { Clock, Config, Effect, Layer, Option, Redacted, Schedule, Stream } from "effect"

const readPem = (variable: string) =>
  Effect.gen(function* () {
    const path = yield* Config.option(Config.String(variable))
    return yield* Option.match(path, {
      onNone: () => Effect.succeed(undefined),
      onSome: (file) => Effect.promise(() => readFile(file)),
    })
  })

const live = Layer.unwrap(
  Effect.gen(function* () {
    const gateway = yield* Config.String("OPENSHELL_GATEWAY_URL")
    const defaultImage = yield* Config.String("OPENSHELL_TEST_IMAGE").pipe(
      Config.withDefault("docker.io/library/python:3.12-slim"),
    )
    const oidcToken = yield* Config.option(Config.Redacted("OPENSHELL_TOKEN"))
    const caCert = yield* readPem("OPENSHELL_CA_CERT")
    const clientCert = yield* readPem("OPENSHELL_CLIENT_CERT")
    const clientKey = yield* readPem("OPENSHELL_CLIENT_KEY")
    return openShellLayer({
      gateway,
      defaultImage,
      ...(caCert === undefined ? {} : { caCert }),
      ...(clientCert === undefined ? {} : { clientCert }),
      ...(clientKey === undefined ? {} : { clientKey: Redacted.make(clientKey) }),
      ...Option.match(oidcToken, { onNone: () => ({}), onSome: (token) => ({ oidcToken: token }) }),
    })
  }),
)

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

/** A gateway can limit names to 19 characters. */
const uniqueName = Effect.map(Clock.currentTimeMillis, (now) => `eff-uai-${now.toString(36)}`)

/** Fails until the process is gone, for up to five seconds. */
const expectGone = (sandbox: Sandbox.SandboxInstance, pid: string) =>
  sandbox.exec({ cmd: ["sh", "-c", '[ ! -d "/proc/$1" ]', "sh", pid] }).pipe(
    Effect.filterOrFail(
      ({ exitCode }) => exitCode === 0,
      () => new Error(`process ${pid} is still running`),
    ),
    Effect.retry({ schedule: Schedule.spaced("250 millis"), times: 20 }),
  )

const firstLine = (events: Sandbox.ProcessHandle["events"]) =>
  events.pipe(
    Stream.take(1),
    Stream.runCollect,
    Effect.map(([event]) => (event?._tag === "Stdout" ? decode(event.chunk).trim() : "")),
  )

const FETCH = `
import sys, urllib.request
try:
    print("status", urllib.request.urlopen(sys.argv[1], timeout=20).status)
except Exception as error:
    print("denied", error)
`

const fetchFrom = (sandbox: Sandbox.SandboxInstance, url: string) =>
  Effect.map(sandbox.exec({ cmd: ["python3", "-c", FETCH, url] }), ({ stdout }) => stdout)

describe("OpenShellSandbox (live gateway)", () => {
  it.live("runs commands, and is gone once its scope closes", () =>
    Effect.gen(function* () {
      const id = yield* Effect.scoped(
        Effect.gen(function* () {
          const sandbox = yield* Sandbox.create({ env: { GREETING: "world" } })
          const result = yield* sandbox.exec({
            cmd: 'echo "hello $GREETING from $(pwd)"; echo oops >&2; exit 3',
            cwd: "/tmp",
          })
          expect(result).toMatchObject({
            exitCode: 3,
            stdout: "hello world from /tmp\n",
            stderr: "oops\n",
          })
          expect((yield* Sandbox.list).map((ref) => ref.id)).toContain(sandbox.id)
          return sandbox.id
        }),
      )
      expect((yield* Sandbox.list).map((ref) => ref.id)).not.toContain(id)
    }).pipe(Effect.provide(live)),
  )

  it.live("reads, writes and lists files with awkward names and sizes", () =>
    Effect.gen(function* () {
      const { files } = yield* Sandbox.create({})
      const dir = "/tmp/-files"
      yield* files.mkdir(dir)
      expect(yield* files.list(dir)).toEqual([])

      const odd = `${dir}/new\nline $(id) 'q'`
      const bytes = Uint8Array.from({ length: 256 }, (_, i) => i)
      yield* files.write(odd, bytes)
      expect(Uint8Array.from(yield* files.read(odd))).toEqual(bytes)

      const big = Buffer.alloc(9 * 1024 * 1024, "0123456789")
      yield* files.write(`${dir}/big`, big)
      expect(Buffer.from(yield* files.read(`${dir}/big`)).equals(big)).toBe(true)

      expect((yield* files.list(dir)).map((entry) => entry.path).sort()).toEqual(
        [`${dir}/big`, odd].sort(),
      )
      yield* files.remove(odd)
      expect(yield* files.exists(odd)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(live)),
  )

  it.live("really stops processes on kill, scope close and timeout", () =>
    Effect.gen(function* () {
      const sandbox = yield* Sandbox.create({})
      // `sleep` is a child of the shell, so this covers the process group.
      const cmd = "sleep 300 & echo $!; wait"

      const killed = yield* sandbox.spawn({ cmd })
      const killedPid = yield* firstLine(killed.events)
      yield* killed.kill
      yield* expectGone(sandbox, killedPid)

      const scopedPid = yield* Effect.scoped(
        Effect.flatMap(sandbox.spawn({ cmd }), (process) => firstLine(process.events)),
      )
      yield* expectGone(sandbox, scopedPid)

      const error = yield* Effect.flip(
        sandbox.exec({ cmd: "echo $$ > /tmp/pid; exec sleep 300", timeout: "3 seconds" }),
      )
      expect(error._tag).toBe("SandboxTimeout")
      const timedOutPid = decode(yield* sandbox.files.read("/tmp/pid")).trim()
      yield* expectGone(sandbox, timedOutPid)
    }).pipe(Effect.scoped, Effect.provide(live)),
  )

  it.live("streams stdin into a process", () =>
    Effect.gen(function* () {
      const sandbox = yield* Sandbox.create({})
      const encode = (text: string) => new TextEncoder().encode(text)
      const process = yield* sandbox.spawn({
        cmd: ["wc", "-l"],
        stdin: Stream.make(encode("one\n"), encode("two\n"), encode("three\n")),
      })
      expect(yield* firstLine(process.events)).toBe("3")
    }).pipe(Effect.scoped, Effect.provide(live)),
  )

  it.live("reaches allowlisted hosts only", () =>
    Effect.gen(function* () {
      const sandbox = yield* Sandbox.create({ network: Network.allowHosts("example.com") })
      expect(yield* fetchFrom(sandbox, "https://example.com")).toContain("status 200")
      expect(yield* fetchFrom(sandbox, "https://www.iana.org")).toContain("denied")
    }).pipe(Effect.scoped, Effect.provide(live)),
  )

  it.live("still runs programs when the network is blocked", () =>
    Effect.gen(function* () {
      const sandbox = yield* Sandbox.create({ network: Network.blocked })
      expect(yield* fetchFrom(sandbox, "https://example.com")).toContain("denied")
    }).pipe(Effect.scoped, Effect.provide(live)),
  )

  it.live("returns a URL for an exposed port", () =>
    Effect.gen(function* () {
      const sandbox = yield* Sandbox.create({})
      yield* sandbox.spawn({ cmd: ["python3", "-m", "http.server", "8080", "--bind", "127.0.0.1"] })
      const { url } = yield* Sandbox.exposePort(sandbox, 8080)
      expect(URL.canParse(url)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(live)),
  )

  it.live("finds a detached sandbox again, and destroys it twice without failing", () =>
    Effect.gen(function* () {
      const name = yield* uniqueName
      const id = Sandbox.SandboxId(name)
      yield* Effect.gen(function* () {
        const openShell = yield* OpenShellSandbox
        yield* Effect.scoped(
          Effect.flatMap(openShell.create({ name, detached: true }), (sandbox) =>
            sandbox.files.write("/tmp/marker", "still here"),
          ),
        )
        const attached = yield* Sandbox.attach(id)
        expect(decode(yield* attached.files.read("/tmp/marker"))).toBe("still here")
        const taken = yield* Effect.flip(openShell.create({ name }))
        expect(taken._tag).toBe("SandboxAlreadyExists")
      }).pipe(Effect.ensuring(Effect.ignore(Sandbox.destroy(id))))
      yield* Sandbox.destroy(id)
    }).pipe(Effect.scoped, Effect.provide(live)),
  )

  it.live("fails to create from an image that does not exist", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        Sandbox.create({ image: Image.registry("docker.io/effect-uai-test/does-not-exist:x") }),
      )
      expect(error._tag).toBe("SandboxCreateFailed")
    }).pipe(Effect.scoped, Effect.provide(live)),
  )
})

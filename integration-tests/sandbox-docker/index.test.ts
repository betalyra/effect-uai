/**
 * Live test for `@effect-uai/docker`. Runs against the local `sbx` daemon, or
 * against Docker Cloud with `DOCKER_SANDBOX_TARGET=cloud`. See README.md.
 */
import { describe, expect, it } from "@effect/vitest"
import * as Sandbox from "@effect-uai/core/Sandbox"
import * as Network from "@effect-uai/core/SandboxNetwork"
import { cloud, DockerSandbox, local } from "@effect-uai/docker/DockerSandbox"
import { Config, Effect, Layer, Option, Stream } from "effect"

const target = Config.String("DOCKER_SANDBOX_TARGET").pipe(Config.withDefault("local"))

const kits = Config.option(Config.String("DOCKER_SANDBOX_KIT")).pipe(
  Config.map(Option.match({ onNone: () => ({}), onSome: (kit) => ({ defaultKits: [kit] }) })),
)

const live = Layer.unwrap(
  Effect.gen(function* () {
    const shared = yield* kits
    if ((yield* target) === "local") return local(shared)
    const username = yield* Config.String("DOCKER_API_USERNAME")
    const pat = yield* Config.Redacted("DOCKER_API_PAT")
    return cloud({ ...shared, username, pat })
  }),
)

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

/** Starts `sleep` and leaves its pid in a file, for a later liveness check. */
const sleeper = (pidFile: string) => `echo $$ > ${pidFile}; exec sleep 120`

const isAlive = (sandbox: Sandbox.SandboxInstance, pidFile: string) =>
  Effect.map(sandbox.exec({ cmd: `kill -0 "$(cat ${pidFile})"` }), (r) => r.exitCode === 0)

describe("DockerSandbox (live)", () => {
  it.live("runs commands, and deletes the sandbox with its scope", () =>
    Effect.gen(function* () {
      const id = yield* Effect.scoped(
        Effect.gen(function* () {
          const sandbox = yield* Sandbox.create({ env: { GREETING: "world" } })
          const shell = yield* sandbox.exec({ cmd: 'printf "hello $GREETING"; exit 7' })
          expect(shell).toMatchObject({ exitCode: 7, stdout: "hello world" })
          const argv = yield* sandbox.exec({ cmd: ["printf", "%s", "$GREETING"] })
          expect(argv.stdout).toBe("$GREETING")
          const events = yield* Stream.runCollect(
            sandbox.execStream({ cmd: "echo out; echo err >&2" }),
          )
          expect(new Set(events.map((e) => e._tag))).toEqual(
            new Set(["Stdout", "Stderr", "Complete"]),
          )
          const refs = yield* Sandbox.list
          expect(refs.map((ref) => ref.id)).toContain(sandbox.id)
          return sandbox.id
        }),
      )
      const after = yield* Sandbox.list
      expect(after.map((ref) => ref.id)).not.toContain(id)
    }).pipe(Effect.provide(live)),
  )

  it.live("feeds stdin, and closes it when there is none", () =>
    Effect.gen(function* () {
      const sandbox = yield* Sandbox.create({})
      const fed = yield* sandbox.exec({ cmd: ["cat"], stdin: "hello" })
      expect(fed.stdout).toBe("hello")
      const unfed = yield* sandbox.exec({ cmd: ["cat"], timeout: "20 seconds" })
      expect(unfed).toMatchObject({ exitCode: 0, stdout: "" })
    }).pipe(Effect.scoped, Effect.provide(live)),
  )

  it.live("kills a process on timeout and on scope close", () =>
    Effect.gen(function* () {
      const sandbox = yield* Sandbox.create({})
      const error = yield* sandbox
        .exec({ cmd: sleeper("/tmp/timeout.pid"), timeout: "2 seconds" })
        .pipe(Effect.flip)
      expect(error._tag).toBe("SandboxTimeout")
      yield* Effect.sleep("1 second")
      expect(yield* isAlive(sandbox, "/tmp/timeout.pid")).toBe(false)

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* sandbox.spawn({ cmd: sleeper("/tmp/spawn.pid") })
          yield* Effect.sleep("1 second")
          expect(yield* isAlive(sandbox, "/tmp/spawn.pid")).toBe(true)
        }),
      )
      yield* Effect.sleep("1 second")
      expect(yield* isAlive(sandbox, "/tmp/spawn.pid")).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(live)),
  )

  it.live("round-trips files", () =>
    Effect.gen(function* () {
      const { files } = yield* Sandbox.create({})
      yield* files.mkdir("/tmp/effect-uai/nested")
      const contents = Uint8Array.from({ length: 1_000_000 }, (_, i) => (i * 31) % 256)
      const path = "/tmp/effect-uai/-a b\n'$(x)"
      yield* files.write(path, contents)
      expect(Buffer.compare(yield* files.read(path), contents)).toBe(0)
      expect(yield* files.list("/tmp/effect-uai")).toEqual(
        expect.arrayContaining([
          { path, kind: "file" },
          { path: "/tmp/effect-uai/nested", kind: "directory" },
        ]),
      )
      yield* files.remove(path)
      expect(yield* files.exists(path)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(live)),
  )

  it.live("attaches to a detached sandbox without deleting it", () =>
    Effect.gen(function* () {
      const docker = yield* DockerSandbox
      const { id } = yield* Effect.scoped(docker.create({ detached: true }))
      yield* Effect.addFinalizer(() => Effect.ignore(Sandbox.destroy(id)))
      yield* Effect.scoped(
        Effect.flatMap(Sandbox.attach(id), (sandbox) => sandbox.files.write("/tmp/kept", "yes")),
      )
      const again = yield* Sandbox.attach(id)
      expect(text(yield* again.files.read("/tmp/kept"))).toBe("yes")
    }).pipe(Effect.scoped, Effect.provide(live)),
  )

  it.live("publishes a port", () =>
    Effect.gen(function* () {
      const docker = yield* DockerSandbox
      const sandbox = yield* docker.create({})
      const { url } = yield* docker.ports.expose(sandbox, 8080)
      expect(URL.canParse(url)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(live)),
  )

  it.live("refuses a network restriction it cannot guarantee", () =>
    Effect.gen(function* () {
      const error = yield* Sandbox.create({ network: Network.blocked }).pipe(Effect.flip)
      expect(error).toMatchObject({ _tag: "SandboxUnsupported", capability: "network.Blocked" })
    }).pipe(Effect.scoped, Effect.provide(live)),
  )
})

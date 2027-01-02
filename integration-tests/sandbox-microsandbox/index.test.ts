/**
 * Integration test for `@effect-uai/microsandbox`: boots real microVMs
 * and exercises the adapter end-to-end. Excluded from the default
 * `pnpm test` run; run via `pnpm test:integration`.
 *
 * Requires an installed microsandbox runtime (see README.md) and
 * Linux/KVM or macOS/Apple Silicon hardware support.
 */
import { describe, expect, it } from "@effect/vitest"
import { Array as Arr, Clock, Effect, Redacted, Result, Schema, Stream } from "effect"
import { Sandbox as MsbSandbox } from "microsandbox"
import * as Sandbox from "@effect-uai/core/Sandbox"
import * as Image from "@effect-uai/core/SandboxImage"
import * as Network from "@effect-uai/core/SandboxNetwork"
import {
  layer as microsandboxLayer,
  MicrosandboxSandbox,
  type MicrosandboxBoundSecret,
} from "@effect-uai/microsandbox/MicrosandboxSandbox"

const IMAGE = process.env["MSB_IMAGE"] ?? "alpine"
// Native Node TS stripping, so no tsx / ts-node install is needed.
const NODE_IMAGE = process.env["MSB_NODE_IMAGE"] ?? "node:22-alpine"

const live = microsandboxLayer({ defaultImage: IMAGE })

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

const uniqueName = (prefix: string) =>
  Effect.map(Clock.currentTimeMillis, (now) => `eff-uai-${prefix}-${now}`)

const stdoutOf = (events: Iterable<Sandbox.ExecEvent>) =>
  Arr.filterMap(Arr.fromIterable(events), (e) =>
    e._tag === "Stdout" ? Result.succeed(decode(e.chunk)) : Result.failVoid,
  ).join("")

// BusyBox `pgrep` has no `-c`; `wc -l` prints 0 when nothing matches.
const pgrepCount = (name: string) => `pgrep ${name} 2>/dev/null | wc -l`

// `it.live`: a VM boots in real time, so the test clock would hang every sleep.
describe("MicrosandboxSandbox (live microVM)", () => {
  it.live(
    "creates → exec → fs roundtrip → scope finalizer destroys",
    () =>
      Effect.gen(function* () {
        const id = yield* Effect.scoped(
          Effect.gen(function* () {
            const sb = yield* Sandbox.create({
              image: Image.registry(IMAGE),
              env: { GREETING: "world" },
            })

            const echo = yield* sb.exec({ cmd: ["sh", "-c", "echo hello $GREETING"] })
            expect(echo.exitCode).toBe(0)
            expect(echo.stdout.trim()).toBe("hello world")

            const events = yield* Stream.runCollect(
              sb.execStream({ cmd: ["sh", "-c", "echo line-1; echo line-2 1>&2"] }),
            )
            const stderr = Arr.filterMap(events, (e) =>
              e._tag === "Stderr" ? Result.succeed(decode(e.chunk)) : Result.failVoid,
            )
            expect(stdoutOf(events)).toContain("line-1")
            expect(stderr.join("")).toContain("line-2")
            expect(Arr.filter(events, (e) => e._tag === "Complete")).toHaveLength(1)

            yield* sb.files.write("/tmp/effect-uai.txt", "from the host")
            expect(decode(yield* sb.files.read("/tmp/effect-uai.txt"))).toBe("from the host")
            const listing = yield* sb.files.list("/tmp")
            expect(listing.map((e) => e.path)).toContain("/tmp/effect-uai.txt")

            const inventory = yield* Sandbox.list
            expect(inventory.map((s) => s.id)).toContain(sb.id)
            return sb.id
          }),
        )

        const after = yield* Sandbox.list
        expect(after.map((s) => s.id)).not.toContain(id)
      }).pipe(Effect.provide(live)),
    60_000, // boot + image pull on first run can take several seconds
  )

  it.live(
    "runs model-style TypeScript code and returns a parsed JSON result",
    () =>
      Effect.gen(function* () {
        const source = `
type Item = { readonly id: number; readonly name: string }
const inventory: ReadonlyArray<Item> = [
  { id: 1, name: "alpha" },
  { id: 2, name: "beta" },
]
const summary = {
  count: inventory.length,
  names: inventory.map((i) => i.name),
}
process.stdout.write(JSON.stringify(summary))
`
        const sb = yield* Sandbox.create({ image: Image.registry(NODE_IMAGE) })
        yield* sb.files.write("/tmp/script.ts", source)
        const result = yield* sb.exec({
          cmd: ["node", "--experimental-strip-types", "--no-warnings", "/tmp/script.ts"],
        })
        expect(result.exitCode).toBe(0)

        const Summary = Schema.fromJsonString(
          Schema.Struct({ count: Schema.Number, names: Schema.Array(Schema.String) }),
        )
        expect(yield* Schema.decodeEffect(Summary)(result.stdout)).toEqual({
          count: 2,
          names: ["alpha", "beta"],
        })
      }).pipe(Effect.scoped, Effect.provide(live)),
    120_000,
  )

  // -------------------------------------------------------------------------
  // Secrets
  // -------------------------------------------------------------------------

  it.live(
    "secret injection: guest sees the placeholder, not the real value",
    () =>
      Effect.gen(function* () {
        const REAL_SECRET = "sk-real-secret-must-never-enter-the-guest"
        const sb = yield* Sandbox.create({
          image: Image.registry(IMAGE),
          secrets: [
            {
              name: "OPENAI_API_KEY",
              value: Redacted.make(REAL_SECRET),
              hosts: ["api.openai.com"],
            },
          ],
        })
        const result = yield* sb.exec({ cmd: ["sh", "-c", 'printf "%s" "$OPENAI_API_KEY"'] })
        expect(result.exitCode).toBe(0)
        expect(result.stdout).toBe("$MSB_OPENAI_API_KEY")
      }).pipe(Effect.scoped, Effect.provide(live)),
    60_000,
  )

  it.live(
    "secret injection: the value reaches a listed host in headers only, and no other host",
    () =>
      Effect.gen(function* () {
        // A made-up value: the echo service sends back whatever it receives.
        const FAKE_SECRET = "fake-value-for-echo"
        const sb = yield* Sandbox.create({
          image: Image.registry(IMAGE),
          secrets: [
            { name: "TOKEN", value: Redacted.make(FAKE_SECRET), hosts: ["postman-echo.com"] },
          ],
        })
        const header = yield* sb.exec({
          cmd: 'wget -q -T 20 -O - --header "X-Token: $TOKEN" https://postman-echo.com/get',
        })
        expect(header.stdout).toContain(FAKE_SECRET)

        const query = yield* sb.exec({
          cmd: 'wget -q -T 20 -O - "https://postman-echo.com/get?token=$TOKEN"',
        })
        expect(query.stdout).not.toContain(FAKE_SECRET)

        const unlisted = yield* sb.exec({
          cmd: 'wget -q -T 20 -O - --header "X-Token: $TOKEN" https://httpbin.org/headers',
        })
        expect(unlisted.exitCode).not.toBe(0)
        expect(unlisted.stdout).not.toContain(FAKE_SECRET)
      }).pipe(Effect.scoped, Effect.provide(live)),
    120_000,
  )

  it.live("rejects BoundSecret.header on the generic Sandbox surface", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        Sandbox.create({
          image: Image.registry(IMAGE),
          secrets: [
            {
              name: "MY_TOKEN",
              value: Redacted.make("xyz"),
              hosts: ["api.example.com"],
              header: "X-Custom: %s",
            },
          ],
        }),
      )
      expect(error).toMatchObject({ _tag: "SandboxUnsupported", capability: "BoundSecret.header" })
    }).pipe(Effect.scoped, Effect.provide(live)),
  )

  it("MicrosandboxBoundSecret omits `header` at the type level", () => {
    const bad: MicrosandboxBoundSecret = {
      name: "MY_TOKEN",
      value: Redacted.make("xyz"),
      hosts: ["api.example.com"],
      // @ts-expect-error - header is omitted from MicrosandboxBoundSecret
      header: "X-Custom: %s",
    }
    expect(bad.name).toBe("MY_TOKEN")
  })

  // -------------------------------------------------------------------------
  // exec and friends
  // -------------------------------------------------------------------------

  it.live(
    "exec: a string runs through a shell, an array does not",
    () =>
      Effect.gen(function* () {
        const sb = yield* Sandbox.create({ image: Image.registry(IMAGE) })
        const shell = yield* sb.exec({ cmd: "echo one two | wc -w" })
        expect(shell.stdout.trim()).toBe("2")
        const argv = yield* sb.exec({ cmd: ["echo", "one two | wc -w"] })
        expect(argv.stdout.trim()).toBe("one two | wc -w")
      }).pipe(Effect.scoped, Effect.provide(live)),
    60_000,
  )

  it.live(
    "non-zero exit code is an ExecResult, not a failed Effect",
    () =>
      Effect.gen(function* () {
        const sb = yield* Sandbox.create({ image: Image.registry(IMAGE) })
        const result = yield* sb.exec({ cmd: ["sh", "-c", "exit 7"] })
        expect(result.exitCode).toBe(7)
        expect(result.stdout).toBe("")
      }).pipe(Effect.scoped, Effect.provide(live)),
    60_000,
  )

  it.live(
    "stdin is delivered to the process",
    () =>
      Effect.gen(function* () {
        const sb = yield* Sandbox.create({ image: Image.registry(IMAGE) })
        const result = yield* sb.exec({ cmd: ["cat"], stdin: "hello stdin" })
        expect(result.exitCode).toBe(0)
        expect(result.stdout).toBe("hello stdin")
      }).pipe(Effect.scoped, Effect.provide(live)),
    60_000,
  )

  it.live(
    "exec: env and cwd are delivered to the process",
    () =>
      Effect.gen(function* () {
        const sb = yield* Sandbox.create({ image: Image.registry(IMAGE) })
        const result = yield* sb.exec({
          cmd: ["sh", "-c", "echo $FOO at $(pwd)"],
          env: { FOO: "bar" },
          cwd: "/tmp",
        })
        expect(result.exitCode).toBe(0)
        expect(result.stdout.trim()).toBe("bar at /tmp")
      }).pipe(Effect.scoped, Effect.provide(live)),
    60_000,
  )

  it.live(
    "timeout aborts a long-running exec with SandboxTimeout",
    () =>
      Effect.gen(function* () {
        const sb = yield* Sandbox.create({ image: Image.registry(IMAGE) })
        const error = yield* Effect.flip(sb.exec({ cmd: ["sleep", "30"], timeout: "500 millis" }))
        expect(error._tag).toBe("SandboxTimeout")
      }).pipe(Effect.scoped, Effect.provide(live)),
    60_000,
  )

  it.live(
    "execStream: Complete is the terminal event",
    () =>
      Effect.gen(function* () {
        const sb = yield* Sandbox.create({ image: Image.registry(IMAGE) })
        const events = yield* Stream.runCollect(
          sb.execStream({ cmd: ["sh", "-c", "echo a; echo b 1>&2; exit 3"] }),
        )
        expect(events.findIndex((e) => e._tag === "Complete")).toBe(events.length - 1)
        expect(events.at(-1)).toMatchObject({ _tag: "Complete", exitCode: 3 })
      }).pipe(Effect.scoped, Effect.provide(live)),
    60_000,
  )

  it.live(
    "spawn process is killed when its scope closes",
    () =>
      Effect.gen(function* () {
        const sb = yield* Sandbox.create({ image: Image.registry(IMAGE) })
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* sb.spawn({ cmd: ["sleep", "60"] })
            yield* Effect.sleep("300 millis")
            const inside = yield* sb.exec({ cmd: pgrepCount("sleep") })
            expect(Number(inside.stdout.trim())).toBeGreaterThan(0)
          }),
        )
        yield* Effect.sleep("500 millis")
        const after = yield* sb.exec({ cmd: pgrepCount("sleep") })
        expect(Number(after.stdout.trim())).toBe(0)
      }).pipe(Effect.scoped, Effect.provide(live)),
    60_000,
  )

  it.live(
    "spawn: Stream<Uint8Array> stdin is piped into the process",
    () =>
      Effect.gen(function* () {
        const sb = yield* Sandbox.create({ image: Image.registry(IMAGE) })
        const stdin = Stream.fromIterable(
          ["line-1\n", "line-2\n", "line-3\n"].map((line) => new TextEncoder().encode(line)),
        )
        const handle = yield* sb.spawn({ cmd: ["cat"], stdin })
        const events = yield* Stream.runCollect(handle.events)
        expect(stdoutOf(events)).toBe("line-1\nline-2\nline-3\n")
      }).pipe(Effect.scoped, Effect.provide(live)),
    60_000,
  )

  // -------------------------------------------------------------------------
  // Volumes
  // -------------------------------------------------------------------------

  it.live(
    "volumes: data persists across sandboxes mounting the same volume",
    () =>
      Effect.gen(function* () {
        const volId = yield* Sandbox.createVolume(yield* uniqueName("vol"))
        yield* Effect.addFinalizer(() => Effect.orDie(Sandbox.destroyVolume(volId)))
        expect((yield* Sandbox.listVolumes).map((v) => v.id)).toContain(volId)

        yield* Effect.scoped(
          Effect.gen(function* () {
            const sb = yield* Sandbox.create({
              image: Image.registry(IMAGE),
              volumes: [{ id: volId, mountPath: "/data" }],
            })
            const wrote = yield* sb.exec({ cmd: "echo persisted > /data/marker.txt" })
            expect(wrote.exitCode).toBe(0)
          }),
        )

        const sb = yield* Sandbox.create({
          image: Image.registry(IMAGE),
          volumes: [{ id: volId, mountPath: "/data", readonly: true }],
        })
        const read = yield* sb.exec({ cmd: ["cat", "/data/marker.txt"] })
        expect(read.exitCode).toBe(0)
        expect(read.stdout.trim()).toBe("persisted")
        const write = yield* sb.exec({ cmd: "echo nope > /data/marker.txt" })
        expect(write.exitCode).not.toBe(0)
      }).pipe(Effect.scoped, Effect.provide(live)),
    120_000,
  )

  // -------------------------------------------------------------------------
  // Snapshots
  // -------------------------------------------------------------------------

  it.live(
    "snapshots: id round-trips, the source keeps running, restore honours the request",
    () =>
      Effect.gen(function* () {
        const name = yield* uniqueName("snap")
        const source = yield* Sandbox.create({ image: Image.registry(IMAGE) })
        yield* source.files.write("/srv/marker.txt", "preserved-by-snapshot")

        const id = yield* Sandbox.snapshot(source, name)
        yield* Effect.addFinalizer(() => Effect.ignore(Sandbox.destroySnapshot(id)))
        expect((yield* Sandbox.listSnapshots).map((s) => s.id)).toContain(id)
        expect((yield* source.exec({ cmd: ["true"] })).exitCode).toBe(0)

        yield* Effect.scoped(
          Effect.gen(function* () {
            const restored = yield* Sandbox.create({
              image: Image.snapshot(id),
              env: { GREETING: "restored" },
              network: Network.blocked,
            })
            expect(decode(yield* restored.files.read("/srv/marker.txt"))).toBe(
              "preserved-by-snapshot",
            )
            const env = yield* restored.exec({ cmd: "echo $GREETING" })
            expect(env.stdout.trim()).toBe("restored")
            const fetched = yield* restored.exec({ cmd: "wget -q -T 5 -O - https://example.com" })
            expect(fetched.exitCode).not.toBe(0)
          }),
        )

        // The name is free again only if destroy removed the whole group.
        yield* Sandbox.destroySnapshot(id)
        expect((yield* Sandbox.listSnapshots).map((s) => s.id)).not.toContain(id)
        expect(yield* Sandbox.snapshot(source, name)).toBe(id)
      }).pipe(Effect.scoped, Effect.provide(live)),
    180_000,
  )

  it.live(
    "snapshots: an allowlist applies to a restored sandbox",
    () =>
      Effect.gen(function* () {
        const source = yield* Sandbox.create({ image: Image.registry(IMAGE) })
        const id = yield* Sandbox.snapshot(source, yield* uniqueName("snap-net"))
        yield* Effect.addFinalizer(() => Effect.ignore(Sandbox.destroySnapshot(id)))

        const restored = yield* Sandbox.create({
          image: Image.snapshot(id),
          network: Network.allowHosts("api.openai.com"),
        })
        const denied = yield* restored.exec({ cmd: "wget -q -T 5 -O - https://example.com" })
        expect(denied.exitCode).not.toBe(0)
      }).pipe(Effect.scoped, Effect.provide(live)),
    180_000,
  )

  // -------------------------------------------------------------------------
  // Detached + attach
  // -------------------------------------------------------------------------

  const createDetached = (name: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const msb = yield* MicrosandboxSandbox
        const sb = yield* msb.create({ image: Image.registry(IMAGE), name, detached: true })
        yield* sb.files.write("/srv/marker.txt", "from-phase-1")
      }),
    )

  const readMarker = (id: Sandbox.SandboxId) =>
    Effect.scoped(
      Effect.flatMap(Sandbox.attach(id), (sb) => sb.files.read("/srv/marker.txt")),
    ).pipe(Effect.map(decode))

  const statusOf = (name: string) =>
    Effect.gen(function* () {
      const handle = yield* Effect.promise(() => MsbSandbox.get(name))
      return yield* Effect.promise(() => handle.status())
    })

  it.live(
    "a detached sandbox outlives its scope, and attach never stops it",
    () =>
      Effect.gen(function* () {
        const name = yield* uniqueName("detached")
        const id = Sandbox.SandboxId(name)
        yield* createDetached(name)
        yield* Effect.addFinalizer(() => Effect.orDie(Sandbox.destroy(id)))

        expect(yield* readMarker(id)).toBe("from-phase-1")
        expect(yield* statusOf(name)).toBe("running")

        // Attaching starts a stopped sandbox and still must not own it.
        yield* Effect.promise(() => MsbSandbox.get(name).then((handle) => handle.stop()))
        expect(yield* statusOf(name)).toBe("stopped")
        expect(yield* readMarker(id)).toBe("from-phase-1")
        expect(yield* statusOf(name)).toBe("running")
      }).pipe(Effect.scoped, Effect.provide(live)),
    120_000,
  )

  it.live(
    "destroy(id) is idempotent: the second call is a no-op",
    () =>
      Effect.gen(function* () {
        const name = yield* uniqueName("idemp")
        yield* createDetached(name)
        yield* Sandbox.destroy(Sandbox.SandboxId(name))
        yield* Sandbox.destroy(Sandbox.SandboxId(name))
        expect((yield* Sandbox.list).map((s) => s.name)).not.toContain(name)
      }).pipe(Effect.provide(live)),
    60_000,
  )

  // -------------------------------------------------------------------------
  // Network policy, replace, image errors
  // -------------------------------------------------------------------------

  it.live(
    "network policy: only allowlisted hosts are reachable over HTTPS",
    () =>
      Effect.gen(function* () {
        const sb = yield* Sandbox.create({
          image: Image.registry(IMAGE),
          network: Network.allowHosts("example.com"),
        })
        const allowed = yield* sb.exec({ cmd: "wget -q -T 20 -O /dev/null https://example.com" })
        expect(allowed.stderr).toBe("")
        expect(allowed.exitCode).toBe(0)
        const denied = yield* sb.exec({ cmd: "wget -q -T 5 -O - https://www.iana.org" })
        expect(denied.exitCode).not.toBe(0)
      }).pipe(Effect.scoped, Effect.provide(live)),
    120_000,
  )

  it.live(
    "replace: second create with same name fails; replace:true succeeds",
    () =>
      Effect.gen(function* () {
        const msb = yield* MicrosandboxSandbox
        const name = yield* uniqueName("replace")
        const request = { image: Image.registry(IMAGE), name }
        yield* msb.create(request)

        const error = yield* Effect.flip(Effect.scoped(msb.create(request)))
        expect(error).toMatchObject({ _tag: "SandboxAlreadyExists", id: name })

        const replaced = yield* msb.create({ ...request, replace: true })
        expect((yield* replaced.exec({ cmd: ["true"] })).exitCode).toBe(0)
      }).pipe(Effect.scoped, Effect.provide(live)),
    180_000,
  )

  it.live(
    "unknown image ref fails create with SandboxCreateFailed",
    () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          Sandbox.create({
            image: Image.registry("effect-uai-test/does-not-exist:fake-tag-xyz"),
          }),
        )
        expect(error._tag).toBe("SandboxCreateFailed")
      }).pipe(Effect.scoped, Effect.provide(live)),
    120_000,
  )
})

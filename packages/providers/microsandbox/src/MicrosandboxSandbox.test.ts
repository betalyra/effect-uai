import { afterEach, describe, expect, it } from "@effect/vitest"
import * as CoreSandbox from "@effect-uai/core/Sandbox"
import { Effect, Redacted } from "effect"
import {
  ExecOptionsBuilder,
  MountBuilder,
  NetworkPolicyBuilder,
  Sandbox as MsbSandbox,
  type SandboxConfig,
  SandboxNotFoundError,
  type SandboxStatus,
  Snapshot as MsbSnapshot,
} from "microsandbox"
import { vi } from "vitest"
import {
  layer,
  type MicrosandboxCreateRequest,
  MicrosandboxSandbox,
} from "./MicrosandboxSandbox.js"

const live = layer({ defaultImage: "alpine" })

afterEach(() => {
  vi.restoreAllMocks()
})

// The SDK's own builders and prototypes run for real; only calls that need a VM are stubbed.

const fakeHandle = (name: string, overrides: object = {}): MsbSandbox =>
  // Descriptors, not a spread: an overriding getter has to stay live.
  Object.create(MsbSandbox.prototype, {
    ...Object.getOwnPropertyDescriptors({
      name,
      ownsLifecycle: false,
      destroy: vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      kill: vi.fn(async () => {}),
    }),
    ...Object.getOwnPropertyDescriptors(overrides),
  })

/** Stubs booting from an image and records the config the SDK built. */
const stubCreate = (handle = fakeHandle("box")) => {
  const configs: Array<SandboxConfig> = []
  const builder = MsbSandbox.builder
  vi.spyOn(MsbSandbox, "builder").mockImplementation((name) => {
    const real = builder(name)
    real.create = async () => {
      configs.push(await real.build())
      return handle
    }
    return real
  })
  return { configs, handle }
}

/** Stubs booting from a snapshot and records the setters called on the SDK's restore builder. */
const stubRestore = (handle = fakeHandle("box")) => {
  const calls: Record<string, unknown> = {}
  const restore = MsbSandbox.restore
  const seeds = vi.spyOn(MsbSandbox, "restore").mockImplementation((seed) => {
    const real = restore(seed)
    const scalars = [
      "cpus",
      "memory",
      "workdir",
      "user",
      "envs",
      "maxDurationSeconds",
      "idleTimeoutSeconds",
      "name",
    ] as const
    scalars.forEach((key) => {
      const original: (value: never) => unknown = real[key].bind(real)
      Object.assign(real, {
        [key]: (value: never) => {
          original(value)
          calls[key] = value
          return real
        },
      })
    })
    real.volume = (guest, configure) => {
      calls["volume"] = configure(new MountBuilder(guest)).build()
      return real
    }
    real.networkPolicy = (policy) => {
      calls["networkPolicy"] = policy instanceof NetworkPolicyBuilder ? policy.build() : policy
      return real
    }
    real.disableNetwork = () => {
      calls["disableNetwork"] = true
      return real
    }
    real.restore = async () => handle
    return real
  })
  return { calls, handle, seeds }
}

const create = (request: MicrosandboxCreateRequest) =>
  Effect.flatMap(MicrosandboxSandbox, (msb) => msb.create(request)).pipe(
    Effect.scoped,
    Effect.provide(live),
  )

const snapshotImage = CoreSandbox.ImageRef.Snapshot({ id: CoreSandbox.SnapshotId("base") })

const secret = (hosts: ReadonlyArray<string>) => ({
  name: "API_KEY",
  value: Redacted.make("sk-real"),
  hosts,
})

describe("exec", () => {
  const stubExec = () => {
    const commands: Array<ReadonlyArray<string>> = []
    const { handle } = stubCreate(
      fakeHandle("box", {
        execWith: async (...[cmd, configure]: Parameters<MsbSandbox["execWith"]>) => {
          const options = new ExecOptionsBuilder()
          const args = vi.spyOn(options, "args")
          configure(options)
          commands.push([cmd, ...args.mock.calls.flat(2)])
          return { code: 0, stdout: () => "", stderr: () => "" }
        },
      }),
    )
    return { commands, handle }
  }

  it.effect("runs a string through a shell and an array as direct argv", () =>
    Effect.gen(function* () {
      const { commands } = stubExec()
      const sb = yield* CoreSandbox.create({})
      yield* sb.exec({ cmd: "echo $HOME | wc -c" })
      yield* sb.exec({ cmd: ["echo", "$HOME | wc -c"] })
      expect(commands).toEqual([
        ["sh", "-c", "echo $HOME | wc -c"],
        ["echo", "$HOME | wc -c"],
      ])
    }).pipe(Effect.scoped, Effect.provide(live)),
  )
})

describe("create from an image", () => {
  it.effect("releases a secret only to its hosts, only in headers, over verified TLS", () =>
    Effect.gen(function* () {
      const { configs } = stubCreate()
      yield* create({ secrets: [secret(["api.openai.com", "api.anthropic.com"])] })
      expect(configs).toMatchObject([
        {
          network: {
            secrets: {
              secrets: [
                {
                  envVar: "API_KEY",
                  allowedHosts: [{ exact: "api.openai.com" }, { exact: "api.anthropic.com" }],
                  passthroughHosts: [],
                  requireTlsIdentity: true,
                  substitution: { headers: true, query: false, body: false },
                },
              ],
            },
          },
        },
      ])
    }),
  )

  it.effect.each([{ hosts: [] }, { hosts: ["*"] }])(
    "fails with a typed error when secret hosts are $hosts",
    ({ hosts }) =>
      Effect.gen(function* () {
        const { configs } = stubCreate()
        const error = yield* Effect.flip(create({ secrets: [secret(hosts)] }))
        expect(error._tag).toBe("SandboxCreateFailed")
        expect(configs).toEqual([])
      }),
  )

  it.effect.each([
    { allow: { hosts: ["api.openai.com"] }, tls: true },
    { allow: { cidrs: ["10.0.0.0/8"] }, tls: false },
  ])("intercepts TLS only when the allowlist names hosts: $allow", ({ allow, tls }) =>
    Effect.gen(function* () {
      const { configs } = stubCreate()
      yield* create({ network: CoreSandbox.NetworkPolicy.Allowlist(allow) })
      expect(configs).toMatchObject([
        { network: { strict: true, tls: { enabled: tls }, policy: { defaultEgress: "deny" } } },
      ])
    }),
  )
})

describe("create from a snapshot", () => {
  it.effect("applies every field the restore supports", () =>
    Effect.gen(function* () {
      const { calls, seeds } = stubRestore()
      yield* create({
        image: snapshotImage,
        name: "box",
        cpus: 2,
        memory: "1 GiB",
        workdir: "/srv",
        user: "app",
        env: { A: "1" },
        maxDuration: "1500 millis",
        idleTimeout: "1 minute",
        network: CoreSandbox.NetworkPolicy.Allowlist({ hosts: ["a.com"], cidrs: ["10.0.0.0/8"] }),
        volumes: [{ id: CoreSandbox.VolumeId("data"), mountPath: "/data", readonly: true }],
      })
      expect(seeds).toHaveBeenCalledWith("base")
      expect(calls).toMatchObject({
        name: "box",
        cpus: 2,
        memory: 1024,
        workdir: "/srv",
        user: "app",
        envs: { A: "1" },
        maxDurationSeconds: 2,
        idleTimeoutSeconds: 60,
        volume: { guest: "/data", name: "data", readonly: true },
        networkPolicy: {
          defaultEgress: "deny",
          rules: [
            { action: "allow", destination: { domain: "a.com" } },
            { action: "allow", destination: { cidr: "10.0.0.0/8" } },
          ],
        },
      })
    }),
  )

  it.effect("removes networking when blocked", () =>
    Effect.gen(function* () {
      const { calls } = stubRestore()
      yield* create({ image: snapshotImage, network: CoreSandbox.NetworkPolicy.Blocked() })
      expect(calls).toMatchObject({ disableNetwork: true })
    }),
  )

  it.effect.each<{ capability: string; request: MicrosandboxCreateRequest }>([
    { capability: "secrets", request: { secrets: [secret(["api.openai.com"])] } },
    { capability: "replace", request: { replace: true } },
    { capability: "replace", request: { replace: { graceMs: 0 } } },
  ])("rejects $capability before restoring anything", ({ capability, request }) =>
    Effect.gen(function* () {
      const { seeds } = stubRestore()
      const error = yield* Effect.flip(create({ ...request, image: snapshotImage }))
      expect(error).toMatchObject({ _tag: "SandboxUnsupported", capability })
      expect(seeds).not.toHaveBeenCalled()
    }),
  )
})

describe("lifetime", () => {
  it.effect("scope close destroys a restored sandbox unless it is detached", () =>
    Effect.gen(function* () {
      const scoped = stubRestore(fakeHandle("scoped"))
      yield* create({ image: snapshotImage })
      expect(scoped.handle.destroy).toHaveBeenCalledWith({ force: true })
      vi.restoreAllMocks()

      const detached = stubRestore(fakeHandle("detached"))
      yield* create({ image: snapshotImage, detached: true })
      expect(detached.handle.destroy).not.toHaveBeenCalled()
    }),
  )

  const attachTo = (initial: SandboxStatus) => {
    const state = { owns: false, woken: "" }
    const handle = fakeHandle("box", {
      get ownsLifecycle() {
        return state.owns
      },
      status: async () => initial,
      resume: async () => {
        state.woken = "resumed"
      },
      // The SDK gives a handle ownership only of a run it started itself.
      ensureRunning: async () => {
        state.woken = "ensured"
        state.owns = initial === "stopped"
      },
      detach: vi.fn(async () => {
        state.owns = false
      }),
    })
    vi.spyOn(MsbSandbox, "get").mockResolvedValue(handle)
    return { handle, state }
  }

  it.effect.each<{ status: SandboxStatus; woken: string; detaches: number }>([
    { status: "running", woken: "ensured", detaches: 0 },
    { status: "stopped", woken: "ensured", detaches: 1 },
    { status: "paused", woken: "resumed", detaches: 0 },
  ])("attach to a $status sandbox never takes over its lifecycle", ({ status, woken, detaches }) =>
    Effect.gen(function* () {
      const { handle, state } = attachTo(status)
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* CoreSandbox.attach(CoreSandbox.SandboxId("box"))
          expect(state).toEqual({ owns: false, woken })
        }),
      )
      expect(handle.detach).toHaveBeenCalledTimes(detaches)
      expect(handle.destroy).not.toHaveBeenCalled()
      expect(handle.stop).not.toHaveBeenCalled()
      expect(handle.kill).not.toHaveBeenCalled()
    }).pipe(Effect.provide(live)),
  )

  it.effect("gives up a run that an exec restarted while attached", () =>
    Effect.gen(function* () {
      const { handle, state } = attachTo("running")
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* CoreSandbox.attach(CoreSandbox.SandboxId("box"))
          state.owns = true
        }),
      )
      expect(handle.detach).toHaveBeenCalledTimes(1)
    }).pipe(Effect.provide(live)),
  )

  it.effect("destroy succeeds when the sandbox is already gone", () =>
    Effect.gen(function* () {
      vi.spyOn(MsbSandbox, "get").mockRejectedValue(new SandboxNotFoundError("gone"))
      yield* CoreSandbox.destroy(CoreSandbox.SandboxId("box"))
    }).pipe(Effect.provide(live)),
  )
})

describe("snapshots", () => {
  it.effect("one id works for list, restore and destroy, and the source keeps running", () =>
    Effect.gen(function* () {
      const groups = new Map<string, MsbSnapshot>()
      const source = fakeHandle("box", {
        snapshot: async (name: string) => {
          const snapshot = Object.create(
            MsbSnapshot.prototype,
            Object.getOwnPropertyDescriptors({ name, remove: async () => groups.delete(name) }),
          )
          groups.set(name, snapshot)
          return { snapshot }
        },
      })
      stubCreate(source)
      const { seeds } = stubRestore()
      vi.spyOn(MsbSandbox, "get").mockResolvedValue(source)
      vi.spyOn(MsbSnapshot, "list").mockImplementation(async () => [...groups.values()])
      vi.spyOn(MsbSnapshot, "get").mockImplementation(async (name) => groups.get(name)!)

      const sb = yield* CoreSandbox.create({})
      const id = yield* CoreSandbox.snapshot(sb, "base")
      expect(source.stop).not.toHaveBeenCalled()
      expect(source.kill).not.toHaveBeenCalled()
      expect(yield* CoreSandbox.listSnapshots).toEqual([{ id, name: "base" }])

      yield* CoreSandbox.create({ image: CoreSandbox.ImageRef.Snapshot({ id }) })
      expect(seeds).toHaveBeenCalledWith(id)

      yield* CoreSandbox.destroySnapshot(id)
      expect(yield* CoreSandbox.listSnapshots).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(live)),
  )
})

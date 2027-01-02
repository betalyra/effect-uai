import * as net from "node:net"
import type { SandboxSpec } from "@ai-openshell/sdk"
import type { NetworkPolicy } from "@effect-uai/core/Sandbox"
import type * as SandboxError from "@effect-uai/core/SandboxError"
import { Array as A, Effect, Match } from "effect"
import { invalid, unsupported } from "./errors.js"

/** OpenShell's full sandbox policy, as the SDK takes it on create. */
export type OpenShellPolicy = NonNullable<SandboxSpec["policy"]>

/** Ports every allowlisted host and CIDR is opened on. */
export const ALLOWLIST_PORTS = [443, 80]

// An empty `binaries` list matches nothing, so name every executable.
const ANY_BINARY = [{ path: "/**" }]

// A create-time policy replaces OpenShell's default as a whole, so restate the
// default's filesystem sections. Without them not even `/bin/sh` is readable.
const filesystemDefaults = {
  version: 1,
  filesystem: {
    includeWorkdir: true,
    readOnly: [
      "/bin",
      "/usr",
      "/lib",
      "/proc",
      "/dev/urandom",
      "/etc",
      "/var/log",
      "/sys/fs/cgroup",
    ],
    readWrite: ["/tmp", "/dev/null"],
  },
  landlock: { compatibility: "best_effort" },
} satisfies OpenShellPolicy

const isValidWildcard = (labels: ReadonlyArray<string>) => {
  const [first = "", ...rest] = labels
  return (
    labels.length >= 3 &&
    (first === "**" || !first.includes("**")) &&
    rest.every((label) => label === "*" || !label.includes("*"))
  )
}

const isValidHost = (host: string) => {
  if (net.isIP(host) !== 0) return true
  const labels = host.split(".")
  return (
    labels.every((label) => /^[A-Za-z0-9_*-]+$/.test(label)) &&
    (!host.includes("*") || isValidWildcard(labels))
  )
}

const checkHost = (host: string) =>
  isValidHost(host)
    ? Effect.void
    : Effect.fail(
        invalid(
          "network.hosts",
          `"${host}" is not a bare host name, IP address, or wildcard of at least three labels such as "*.example.com"`,
        ),
      )

type Subnet = {
  readonly address: string
  readonly prefix: number
  readonly family: "ipv4" | "ipv6"
}

// OpenShell never opens these, and one overlapping entry closes the whole rule.
const ALWAYS_BLOCKED: ReadonlyArray<Subnet> = [
  { address: "127.0.0.0", prefix: 8, family: "ipv4" },
  { address: "169.254.0.0", prefix: 16, family: "ipv4" },
  { address: "0.0.0.0", prefix: 32, family: "ipv4" },
  { address: "::1", prefix: 128, family: "ipv6" },
  { address: "::", prefix: 128, family: "ipv6" },
  { address: "fe80::", prefix: 10, family: "ipv6" },
]

const parseCidr = (cidr: string): Subnet | undefined => {
  const [address = "", prefix, ...rest] = cidr.split("/")
  const version = net.isIP(address)
  const max = version === 4 ? 32 : 128
  const length = prefix === undefined ? max : Number(prefix)
  const valid =
    version !== 0 && rest.length === 0 && /^\d+$/.test(prefix ?? `${max}`) && length <= max
  return valid ? { address, prefix: length, family: version === 4 ? "ipv4" : "ipv6" } : undefined
}

const contains = (outer: Subnet, inner: Subnet) => {
  const list = new net.BlockList()
  list.addSubnet(outer.address, outer.prefix, outer.family)
  return outer.family === inner.family && list.check(inner.address, inner.family)
}

// Two subnets overlap exactly when one contains the other's address.
const overlaps = (a: Subnet, b: Subnet) => contains(a, b) || contains(b, a)

const checkCidr = (cidr: string) => {
  const subnet = parseCidr(cidr)
  if (subnet === undefined) {
    return Effect.fail(invalid("network.cidrs", `"${cidr}" is not an IP address or CIDR range`))
  }
  return ALWAYS_BLOCKED.some((blocked) => overlaps(blocked, subnet))
    ? Effect.fail(
        invalid(
          "network.cidrs",
          `"${cidr}" overlaps a loopback, link-local or unspecified range, which OpenShell always blocks`,
        ),
      )
    : Effect.void
}

const allowlist = (hosts: ReadonlyArray<string>, cidrs: ReadonlyArray<string>) => {
  const ports = ALLOWLIST_PORTS
  const endpoints = [
    ...A.map(A.dedupe(hosts), (host) => ({ host, ports })),
    ...(cidrs.length === 0 ? [] : [{ allowedIps: A.dedupe(cidrs), ports }]),
  ]
  return endpoints.length === 0
    ? filesystemDefaults
    : {
        ...filesystemDefaults,
        networkPolicies: {
          "effect-uai": { name: "effect-uai", endpoints, binaries: ANY_BINARY },
        },
      }
}

const fromNetwork = (
  network: NetworkPolicy,
  providers: ReadonlyArray<string>,
): Effect.Effect<OpenShellPolicy, SandboxError.SandboxError> =>
  Match.value(network).pipe(
    Match.tag("Open", () =>
      Effect.fail(
        unsupported(
          "network.Open",
          "OpenShell denies every destination a policy does not name. Use an allowlist or `policy`, or omit `network`.",
        ),
      ),
    ),
    Match.tag("Blocked", () =>
      providers.length === 0
        ? Effect.succeed(filesystemDefaults)
        : Effect.fail(
            invalid(
              "network",
              "attached `providers` open their own endpoints, so nothing is blocked",
            ),
          ),
    ),
    Match.tag("Allowlist", ({ hosts = [], cidrs = [] }) =>
      Effect.forEach(hosts, checkHost).pipe(
        Effect.andThen(Effect.forEach(cidrs, checkCidr)),
        Effect.as(allowlist(hosts, cidrs)),
      ),
    ),
    Match.exhaustive,
  )

/** `undefined` leaves policy selection to the gateway and the image. */
export const resolvePolicy = (request: {
  readonly network?: NetworkPolicy
  readonly policy?: OpenShellPolicy
  readonly providers?: ReadonlyArray<string>
}): Effect.Effect<OpenShellPolicy | undefined, SandboxError.SandboxError> => {
  if (request.network === undefined) return Effect.succeed(request.policy)
  return request.policy === undefined
    ? fromNetwork(request.network, request.providers ?? [])
    : Effect.fail(invalid("policy", "pass either `network` or `policy`, not both"))
}

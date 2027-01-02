import { SdkError } from "@ai-openshell/sdk"
import * as SandboxError from "@effect-uai/core/SandboxError"
import { Match } from "effect"

export const PROVIDER = "openshell"

// gRPC status numbers, as the SDK reports them on `connectCode`.
const PERMISSION_DENIED = 7
const RESOURCE_EXHAUSTED = 8

type Fallback = (raw: unknown, reason: string) => SandboxError.SandboxError

const reasonOf = (e: unknown) => (e instanceof Error ? e.message : String(e))

const execFailed: Fallback = (raw, reason) =>
  new SandboxError.SandboxExecFailed({ provider: PROVIDER, raw, reason })

const createFailed: Fallback = (raw, reason) =>
  new SandboxError.SandboxCreateFailed({ provider: PROVIDER, raw, reason })

const invalidRequest = (e: SdkError) => {
  const param = e.fieldViolations[0]?.field
  return new SandboxError.SandboxInvalidRequest({
    provider: PROVIDER,
    reason: e.message,
    raw: e,
    ...(param === undefined ? {} : { param }),
  })
}

const mapWith =
  (fallback: Fallback) =>
  (e: unknown): SandboxError.SandboxError =>
    e instanceof SdkError
      ? Match.value(e).pipe(
          Match.when({ code: "auth" }, () => {
            const subtype = e.connectCode === PERMISSION_DENIED ? "permission" : "auth"
            return new SandboxError.SandboxAuthFailed({ provider: PROVIDER, subtype, raw: e })
          }),
          Match.when({ code: "invalid_config" }, () => invalidRequest(e)),
          Match.when(
            { connectCode: RESOURCE_EXHAUSTED },
            () =>
              new SandboxError.SandboxQuotaExceeded({
                provider: PROVIDER,
                reason: e.message,
                raw: e,
              }),
          ),
          Match.orElse(() => fallback(e, e.message)),
        )
      : fallback(e, reasonOf(e))

const hasCode = (e: unknown, code: SdkError["code"]) => e instanceof SdkError && e.code === code

export const mapConnectError = mapWith(createFailed)

export const mapCreateError = (name: string | undefined) => (e: unknown) =>
  hasCode(e, "already_exists")
    ? new SandboxError.SandboxAlreadyExists({ provider: PROVIDER, id: name ?? reasonOf(e) })
    : mapConnectError(e)

export const mapLookupError = (id: string) => (e: unknown) =>
  hasCode(e, "not_found")
    ? new SandboxError.SandboxNotFound({ provider: PROVIDER, id })
    : mapConnectError(e)

export const mapExecError = (id: string) => (e: unknown) =>
  hasCode(e, "not_found")
    ? new SandboxError.SandboxNotFound({ provider: PROVIDER, id })
    : mapWith(execFailed)(e)

export const unsupported = (capability: string, reason: string) =>
  new SandboxError.SandboxUnsupported({ provider: PROVIDER, capability, reason })

export const invalid = (param: string, reason: string) =>
  new SandboxError.SandboxInvalidRequest({ provider: PROVIDER, param, reason })

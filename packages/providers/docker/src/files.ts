import type { FileEntry, FileEntryKind, SandboxFilesystem } from "@effect-uai/core/Sandbox"
import * as SandboxError from "@effect-uai/core/SandboxError"
import { Array as A, Effect, Option } from "effect"

const PROVIDER = "docker"

export type BytesResult = {
  readonly exitCode: number
  readonly stdout: Uint8Array
  readonly stderr: string
}

/** Runs an argv inside the sandbox and returns its raw output. */
export type RunBytes = (
  argv: ReadonlyArray<string>,
  stdin?: Uint8Array,
) => Effect.Effect<BytesResult, SandboxError.SandboxError>

// Paths reach these scripts only as `$1`, never as script text.

// The size check catches input lost to a dropped connection: the SDK never replays sent stdin.
const WRITE = `cat > "$1" || exit 1
[ $(wc -c < "$1") -eq "$2" ] || { echo "incomplete write" >&2; exit 1; }`

const REMOVE = `if [ -d "$1" ] && [ ! -L "$1" ]; then rmdir "$1"
elif [ -e "$1" ] || [ -L "$1" ]; then rm -f "$1"
else echo "no such file or directory" >&2; exit 1; fi`

// NUL-terminated records, because a file name may hold any other byte.
const LIST = `[ -d "$1" ] || { echo "not a directory" >&2; exit 1; }
[ -r "$1" ] && [ -x "$1" ] || { echo "permission denied" >&2; exit 1; }
for f in "$1"/* "$1"/.[!.]* "$1"/..?*; do
  if [ -L "$f" ]; then k=l
  elif [ -d "$f" ]; then k=d
  elif [ -f "$f" ]; then k=f
  elif [ -e "$f" ]; then k=o
  else continue; fi
  printf '%s%s\\000' "$k" "\${f##*/}"
done`

const script = (source: string, ...args: ReadonlyArray<string>) => [
  "sh",
  "-c",
  source,
  "sh",
  ...args,
]

const KINDS: Readonly<Record<string, FileEntryKind>> = {
  l: "symlink",
  d: "directory",
  f: "file",
}

const parseListing = (directory: string, output: Uint8Array): ReadonlyArray<FileEntry> => {
  const base = directory.endsWith("/") ? directory : `${directory}/`
  return new TextDecoder()
    .decode(output)
    .split("\0")
    .slice(0, -1)
    .map((record) => ({
      path: `${base}${record.slice(1)}`,
      kind: KINDS[record.slice(0, 1)] ?? "other",
    }))
}

/** A leading `-` would be read as an option, so such a path gets a `./` prefix. */
const argumentPath = (path: string): Effect.Effect<string, SandboxError.SandboxError> =>
  path === "" || path.includes("\0")
    ? Effect.fail(
        new SandboxError.SandboxInvalidRequest({
          provider: PROVIDER,
          param: "path",
          reason: "a path must be non-empty and hold no NUL byte",
        }),
      )
    : Effect.succeed(path.startsWith("-") ? `./${path}` : path)

const failed = (operation: string, path: string, result: BytesResult) =>
  new SandboxError.SandboxExecFailed({
    provider: PROVIDER,
    reason: `${operation} ${path}: ${Option.getOrElse(
      A.head(
        result.stderr
          .trim()
          .split("\n")
          .filter((line) => line !== ""),
      ),
      () => `exit code ${result.exitCode}`,
    )}`,
    raw: { exitCode: result.exitCode, stderr: result.stderr },
  })

export const makeFiles = (run: RunBytes): SandboxFilesystem => {
  const runOk = (
    operation: string,
    path: string,
    argv: (argument: string) => ReadonlyArray<string>,
    stdin?: Uint8Array,
  ) =>
    argumentPath(path).pipe(
      Effect.flatMap((argument) => run(argv(argument), stdin)),
      Effect.filterOrFail(
        (result) => result.exitCode === 0,
        (result) => failed(operation, path, result),
      ),
    )

  return {
    read: (path) =>
      Effect.map(
        runOk("read", path, (p) => ["cat", p]),
        (result) => result.stdout,
      ),
    write: (path, contents) => {
      const bytes = typeof contents === "string" ? new TextEncoder().encode(contents) : contents
      return Effect.asVoid(
        runOk("write", path, (p) => script(WRITE, p, String(bytes.length)), bytes),
      )
    },
    remove: (path) => Effect.asVoid(runOk("remove", path, (p) => script(REMOVE, p))),
    mkdir: (path) => Effect.asVoid(runOk("mkdir", path, (p) => ["mkdir", "-p", p])),
    list: (path) =>
      Effect.map(
        runOk("list", path, (p) => script(LIST, p)),
        (result) => parseListing(path, result.stdout),
      ),
    exists: (path) =>
      argumentPath(path).pipe(
        Effect.flatMap((p) => run(script('[ -e "$1" ] || [ -L "$1" ]', p))),
        Effect.filterOrFail(
          (result) => result.exitCode === 0 || result.exitCode === 1,
          (result) => failed("exists", path, result),
        ),
        Effect.map((result) => result.exitCode === 0),
      ),
  }
}

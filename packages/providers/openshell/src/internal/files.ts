import type {
  CommonExecRequest,
  FileEntry,
  FileEntryKind,
  SandboxFilesystem,
} from "@effect-uai/core/Sandbox"
import * as SandboxError from "@effect-uai/core/SandboxError"
import { Array as A, Effect, Option, Record } from "effect"
import { PROVIDER } from "./errors.js"
import { chunksOf, type Collected, toBytes } from "./process.js"

type Run = (request: CommonExecRequest) => Effect.Effect<Collected, SandboxError.SandboxError>

// The path is always `$1`, never spliced into the script. POSIX sh and coreutils only.
const READ = `cat < "$1"`
const WRITE = `cat > "$1"`
const APPEND = `cat >> "$1"`
const MKDIR = `mkdir -p -- "$1"`
const REMOVE = `if [ -d "$1" ] && [ ! -L "$1" ]; then rmdir -- "$1"; else rm -- "$1"; fi`

// 1 is also the status of a command that could not start, so absence gets its own.
const ABSENT = 3
const EXISTS = `[ -e "$1" ] || [ -L "$1" ] || exit ${ABSENT}`

// `ls` surfaces an unreadable directory, which a glob silently treats as empty.
// Entries are NUL-terminated, so names may contain newlines.
const LIST = `
if [ ! -d "$1" ] || [ ! -x "$1" ]; then printf '%s: not a readable directory\\n' "$1" >&2; exit 1; fi
names=$(ls -a -- "$1") || exit 1
dir=\${1%/}
for f in "$dir"/* "$dir"/.[!.]* "$dir"/..?*; do
  if [ -L "$f" ]; then kind=l
  elif [ -d "$f" ]; then kind=d
  elif [ -f "$f" ]; then kind=f
  elif [ -e "$f" ]; then kind=o
  else continue
  fi
  printf '%s%s\\000' "$kind" "$f"
done`

/** Half the sandbox's stdin buffer, so a slow disk cannot overflow it. */
export const WRITE_CHUNK = 2 * 1024 * 1024

const KINDS: Readonly<Record<string, FileEntryKind>> = {
  l: "symlink",
  d: "directory",
  f: "file",
}

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

const parseEntries = (stdout: Uint8Array): ReadonlyArray<FileEntry> =>
  A.map(A.dropRight(decode(stdout).split("\0"), 1), (entry) => ({
    path: entry.slice(1),
    kind: Option.getOrElse(Record.get(KINDS, entry.slice(0, 1)), () => "other" as const),
  }))

const failure = ({ exitCode, stderr }: Collected) => {
  const message = decode(stderr).trim()
  return new SandboxError.SandboxExecFailed({
    provider: PROVIDER,
    reason: message === "" ? `file command exited with ${exitCode}` : message,
    raw: { exitCode, stderr: message },
  })
}

export const makeFiles = (run: Run): SandboxFilesystem => {
  const attempt = (script: string, path: string, stdin?: Uint8Array) =>
    run({
      cmd: ["sh", "-c", script, "sh", path],
      ...(stdin === undefined ? {} : { stdin }),
    })

  const script = (source: string, path: string, stdin?: Uint8Array) =>
    attempt(source, path, stdin).pipe(
      Effect.filterOrFail((result) => result.exitCode === 0, failure),
    )

  return {
    read: (path) => Effect.map(script(READ, path), ({ stdout }) => stdout),
    write: (path, contents) =>
      Effect.forEach(
        chunksOf(toBytes(contents), WRITE_CHUNK),
        (chunk, i) => script(i === 0 ? WRITE : APPEND, path, chunk),
        { discard: true },
      ),
    remove: (path) => Effect.asVoid(script(REMOVE, path)),
    mkdir: (path) => Effect.asVoid(script(MKDIR, path)),
    list: (path) => Effect.map(script(LIST, path), ({ stdout }) => parseEntries(stdout)),
    exists: (path) =>
      attempt(EXISTS, path).pipe(
        Effect.filterOrFail(({ exitCode }) => exitCode === 0 || exitCode === ABSENT, failure),
        Effect.map(({ exitCode }) => exitCode === 0),
      ),
  }
}

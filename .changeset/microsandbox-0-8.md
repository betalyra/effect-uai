---
"@effect-uai/microsandbox": minor
---

Move to `microsandbox` 0.8. Versions 0.6 and 0.7 are no longer supported.

What you need to change:

- Install `microsandbox@^0.8.7` and its runtime: call `ensureRuntime()` from `microsandbox` once. Sandbox creation doesn't download the runtime, and there is no `msb server` to start. Upgrade every tool on the machine that uses microsandbox at the same time.
- A `cmd` string now runs through `sh -c`, as documented. It used to be taken as the program name. Use an array to skip the shell.
- Booting from a snapshot with `secrets` or `replace` now fails with `SandboxUnsupported`. Boot from an image when you need secrets, and destroy the old sandbox instead of replacing it.
- Restoring a snapshot needs the source's named volumes in `volumes` again.
- A hostname allowlist now turns on TLS inspection, which 0.8 requires for HTTPS. Tools with their own certificates need the CA at `/.msb/tls/ca.pem`, and non-HTTP protocols need a `cidrs` entry.
- Take snapshots again. Ones taken with 0.6 don't show up in `listSnapshots`.

What got better:

- `snapshot` no longer stops the source sandbox.
- `attach` resumes a paused sandbox, and never stops a sandbox it started.
- Scope close destroys exactly the sandbox it created, not a newer one that took its name.
- An invalid request, such as a secret without hosts, fails with `SandboxCreateFailed` instead of crashing the fiber. Unknown snapshots and volumes fail with `SandboxNotFound`.

---
"@effect-uai/core": minor
---

`@effect-uai/deno` is discontinued: Deno Deploy, which hosts Deno Sandbox, shuts down in April 2027. 0.20.0 is its last version. Move to another sandbox provider such as `@effect-uai/microsandbox`. Code written against the core `Sandbox` service only needs a new layer, unless it uses something that provider doesn't offer, such as `Sandbox.exposePort`.

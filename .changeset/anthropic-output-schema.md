---
"@effect-uai/anthropic": patch
---

Fix: structured output with a `Schema.Int` (or any numeric or length bound) no longer fails with `InvalidRequest`. Anthropic rejects `minimum`, `maximum`, `minLength`, `maxLength`, `maxItems` and `minItems` above 1 in `output_config.format`, so they are left off the wire. The schema's decoder still enforces them on the response.

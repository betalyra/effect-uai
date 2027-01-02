---
"@effect-uai/responses": patch
---

Report OpenAI's `cache_write_tokens` in `usage.input_tokens_details`. The codec decoded only `cached_tokens`, so cache writes were dropped.

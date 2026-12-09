---
"@effect-uai/anthropic": patch
---

`AnthropicModel` lists the current models: `claude-fable-5-2`, `claude-fable-5-1`, `claude-fable-5`, `claude-opus-5-5`, `claude-opus-5`, `claude-opus-4-8`, `claude-sonnet-5-5`, `claude-sonnet-5` and `claude-haiku-5-5` join; the retired `claude-opus-4-1` and `claude-sonnet-4-5` leave. Type only: any model id string was already accepted. The 5.x and Fable models think adaptively by default and reject a `thinking` budget, so leave `thinking` unset for them.

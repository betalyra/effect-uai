---
"@effect-uai/core": minor
"@effect-uai/responses": minor
"@effect-uai/anthropic": minor
---

Content blocks take provider options, so you can mark a prompt cache breakpoint on the block a cached prefix ends on:

```ts
Items.systemText({
  text: longSharedPrompt,
  providerOptions: {
    ...Anthropic.cacheControl({ ttl: "1h" }),
    ...Responses.promptCacheBreakpoint,
  },
})
```

`input_text`, `input_image` and `output_text` get an optional `providerOptions`, keyed by provider. Each provider reads only its own key, so the same history works across a fallback. `userText`, `systemText`, `assistantText` and `text` take a string or `{ text, providerOptions }`; `image` takes a source or `{ source, providerOptions }`; `Items.withOptions` adds options to any block. The new `ProviderOptions.key` declares a provider's options from one Schema; a value that fails to decode, or that a provider can't apply to that block, fails the request with `InvalidRequest`.

- `@effect-uai/responses`: `Responses.promptCacheBreakpoint` sends `prompt_cache_breakpoint` on input blocks. `codec.itemsToInput` now returns a `Result`.
- `@effect-uai/anthropic`: `Anthropic.cacheControl({ ttl })` sends `cache_control` on text and image blocks. A marked system block sends `system` as text blocks. Assistant messages now send one `text` block per `output_text` instead of one joined block, which changes the cached prefix of existing histories once.

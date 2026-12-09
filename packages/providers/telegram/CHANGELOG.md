# @effect-uai/telegram

## 0.20.0

## 0.19.1

## 0.19.0

## 0.18.0

## 0.17.0

## 0.16.0

## 0.15.0

### Minor Changes

- d8337cd: Add the `Messenger` capability and the first provider, `@effect-uai/telegram`.

  **Core** (`@effect-uai/core/Messenger`, `@effect-uai/core/MessengerError`):

  - `Messenger` service tag: one inbound `events` stream (`Message` with an `addressed` flag, `Command`, `Reaction`, `Action`) and five outbound verbs: `post`, `edit`, `react`, `typing` (scoped, kept alive until the scope closes) and `stream` (progressive delivery of a `Stream<string>`; yields the last message id, `None` when the stream had no text).
  - `Outbound` is a body plus envelope: `Messenger.text(body, { replyTo? })`, `Messenger.media(source, { caption?, filename? })` over the core `MediaSource`, and `Messenger.raw(payload)` as the platform escape hatch. Text is sent verbatim; each provider documents the markup it expects.
  - Ambient targeting: `CurrentConversation` is a context tag with no default, established once per fiber with `Messenger.inConversation(ref)`. Posting outside a conversation is a compile error.
  - `stream(deltas, { replyTo? })` quotes the message it answers on its first post, like `post` does. Ids are branded throughout: `ChannelId`, `ThreadId`, `MessageId`, `UserId`. `react` and `Reaction.emoji` use the platform's own spelling; nothing is translated.
  - `@effect-uai/core/MessengerAdapter`, the adapter author's side: `splitForLimit` and `streamViaEdits`, the post-then-edit strategy adapters without native streaming share (coalesces by time and growth, never resends unchanged text, honours `MessengerRateLimited.retryAfter`, rolls over past `limits.maxText`).
  - `MessengerError`: `ConnectFailed`, `TransportClosed`, `RequestFailed`, `RateLimited`, `Unsupported`, with `describe`.
  - `@effect-uai/core/testing/MockMessenger`: scripted events, recorded outbound calls.
  - `@effect-uai/core/Inbox`: `drainBurst(queue, settle)`, the settle-window debounce a long-lived loop reads its input with. Moved out of the agentic-loop recipe so recipes share it instead of each other.

  **Telegram** (`@effect-uai/telegram/Telegram`): `layer({ token, parseMode?, pollTimeout?, stream? })` registers `Telegram` and `Messenger` over one long-poll `getUpdates` loop owned by the layer's scope. Plain `HttpClient`, no SDK. The addressed rule (DM, `@bot` mention, reply to the bot), the offset-0 command rule, `answerCallbackQuery` auto-ack, `retry_after` as `MessengerRateLimited`, media over `sendPhoto` / `sendAudio` / `sendVideo` / `sendDocument`, and a plain-text fallback when Telegram cannot parse the markup.

  Recipe: `recipes/messenger-agent`, the agentic loop living in a Telegram chat, one fiber per conversation. Web search and image generation are flag-gated tools; the image tool posts the picture into the ambient conversation from inside `Toolkit.run`.

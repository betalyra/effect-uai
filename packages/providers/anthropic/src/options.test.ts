import { describe, it } from "@effect/vitest"
import { imageUrl } from "@effect-uai/core/Image"
import * as Items from "@effect-uai/core/Items"
import { Effect, Option } from "effect"
import { expect } from "vitest"
import { buildRequestBody } from "./codec.js"
import { cacheControl } from "./options.js"

const body = (history: ReadonlyArray<Items.HistoryItem>) =>
  Effect.fromResult(
    buildRequestBody({
      model: "claude-sonnet-5-5",
      history,
      maxTokens: 1024,
      temperature: Option.none(),
      topP: Option.none(),
      topK: Option.none(),
      stopSequences: Option.none(),
      thinking: Option.none(),
      tools: Option.none(),
      toolChoice: Option.none(),
      userId: Option.none(),
      outputConfig: Option.none(),
      cacheControl: Option.none(),
    }),
  )

describe("cache_control from block options", () => {
  it.effect("keeps system a string when no system block is marked", () =>
    Effect.gen(function* () {
      const wire = yield* body([
        Items.systemText("a"),
        Items.systemText("b"),
        Items.userText({ text: "hi", providerOptions: cacheControl() }),
      ])
      expect(wire.system).toBe("a\nb")
    }),
  )

  it.effect("sends system as text blocks with cache_control on the marked one only", () =>
    Effect.gen(function* () {
      const wire = yield* body([
        Items.systemText({ text: "shared", providerOptions: cacheControl({ ttl: "1h" }) }),
        Items.systemText("per call"),
        Items.userText("hi"),
      ])
      expect(wire.system).toEqual([
        { type: "text", text: "shared", cache_control: { type: "ephemeral", ttl: "1h" } },
        { type: "text", text: "per call" },
      ])
    }),
  )

  it.effect("keeps a user block's marker when merged with the next user message", () =>
    Effect.gen(function* () {
      const wire = yield* body([
        {
          type: "message",
          role: "user",
          content: [
            Items.text("look"),
            Items.image({ source: imageUrl("https://x/a.png"), providerOptions: cacheControl() }),
          ],
        },
        Items.userText("and this"),
      ])
      expect(wire.messages).toEqual([
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            {
              type: "image",
              source: { type: "url", url: "https://x/a.png" },
              cache_control: { type: "ephemeral" },
            },
            { type: "text", text: "and this" },
          ],
        },
      ])
    }),
  )

  it.effect("encodes assistant text per block so a marker lands where it was placed", () =>
    Effect.gen(function* () {
      const wire = yield* body([
        Items.userText("hi"),
        {
          type: "message",
          role: "assistant",
          content: [
            Items.withOptions({ type: "output_text", text: "first" }, cacheControl()),
            { type: "output_text", text: "" },
            { type: "output_text", text: "second" },
          ],
        },
      ])
      expect(wire.messages.at(-1)).toEqual({
        role: "assistant",
        content: [
          { type: "text", text: "first", cache_control: { type: "ephemeral" } },
          { type: "text", text: "second" },
        ],
      })
    }),
  )

  it.effect("fails with InvalidRequest when its own entry does not decode", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        body([
          Items.userText({
            text: "hi",
            providerOptions: { anthropic: { cacheControl: { ttl: "2h" } } },
          }),
        ]),
      )
      expect(error).toMatchObject({
        _tag: "InvalidRequest",
        provider: "anthropic",
        param: "providerOptions",
      })
    }),
  )
})

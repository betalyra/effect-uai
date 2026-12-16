import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { expect } from "vitest"
import { fileBase64, fileUrl } from "@effect-uai/core/File"
import { imageBytes, imageUrl } from "@effect-uai/core/Image"
import * as Items from "@effect-uai/core/Items"
import type { HistoryItem } from "@effect-uai/core/Items"
import { itemsToInput, wireItemToItem } from "./codec.js"
import { promptCacheBreakpoint } from "./options.js"

const encode = (history: ReadonlyArray<HistoryItem>) => Effect.fromResult(itemsToInput(history))

describe("providerData round-trip", () => {
  it.effect("re-emits a stashed item verbatim, preserving fields our shape drops", () =>
    Effect.gen(function* () {
      // `id` and `encrypted_content` cannot be reconstructed from a Reasoning
      // item, so the round-trip has to go through the stash.
      const items = wireItemToItem({
        type: "reasoning",
        id: "rs_1",
        encrypted_content: "opaque-state",
      })
      expect(yield* encode(items)).toEqual([
        { type: "reasoning", id: "rs_1", encrypted_content: "opaque-state" },
      ])
    }),
  )
})

describe("providerData is a shared slot", () => {
  // Regression: the passthrough used to re-emit the whole `providerData`
  // object as the wire item. An item that had been through another provider
  // first was sent as that provider's data, losing the real content.
  it.effect("ignores another provider's data and encodes the item normally", () =>
    Effect.gen(function* () {
      const history: ReadonlyArray<HistoryItem> = [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "hello world" }],
          providerData: { gemini: { thoughtSignature: "sig-abc" } },
        },
      ]
      expect(yield* encode(history)).toEqual([
        { type: "message", role: "user", content: [{ type: "input_text", text: "hello world" }] },
      ])
    }),
  )

  it.effect("does not send a foreign function_call as junk", () =>
    Effect.gen(function* () {
      const history: ReadonlyArray<HistoryItem> = [
        {
          type: "function_call",
          call_id: "c1",
          name: "get_weather",
          arguments: '{"city":"Lisbon"}',
          providerData: { gemini: { id: "g1", thoughtSignature: "sig-abc" } },
        },
      ]
      expect(yield* encode(history)).toEqual([
        {
          type: "function_call",
          call_id: "c1",
          name: "get_weather",
          arguments: '{"city":"Lisbon"}',
        },
      ])
    }),
  )

  it.effect("re-emits only our key when an item carries several providers' data", () =>
    Effect.gen(function* () {
      const history: ReadonlyArray<HistoryItem> = [
        {
          type: "reasoning",
          signature: "opaque-state",
          providerData: {
            responses: { type: "reasoning", id: "rs_1", encrypted_content: "opaque-state" },
            gemini: { thoughtSignature: "sig-abc" },
          },
        },
      ]
      expect(yield* encode(history)).toEqual([
        { type: "reasoning", id: "rs_1", encrypted_content: "opaque-state" },
      ])
    }),
  )

  it.effect("falls back to a normal encode when the stashed value is not one of ours", () =>
    Effect.gen(function* () {
      const history: ReadonlyArray<HistoryItem> = [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "hi" }],
          providerData: { responses: { type: "not_an_item_we_model" } },
        },
      ]
      expect(yield* encode(history)).toEqual([
        { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
      ])
    }),
  )
})

describe("tool output", () => {
  const output = (parts: Items.ToolCallOutput["output"], isError?: boolean) =>
    encode([
      {
        type: "function_call_output",
        call_id: "c1",
        output: parts,
        ...(isError !== undefined && { isError }),
      },
    ])

  it.effect("sends text and JSON as one string, JSON serialized once", () =>
    Effect.gen(function* () {
      expect(
        yield* output(
          [Items.text("found 2"), Items.json({ hits: [1, 2], note: 'a "quote"' })],
          true,
        ),
      ).toEqual([
        {
          type: "function_call_output",
          call_id: "c1",
          output: 'found 2\n{"hits":[1,2],"note":"a \\"quote\\""}',
        },
      ])
    }),
  )

  it.effect(
    "sends media as native parts: images as image_url, files as file_data or file_url",
    () =>
      Effect.gen(function* () {
        expect(
          yield* output([
            Items.json({ title: "Home" }),
            Items.image(imageBytes(new Uint8Array([1, 2, 3]), "image/png")),
            Items.file(fileBase64("JVBE", "application/pdf"), "report.pdf"),
            Items.file(fileUrl("https://x/a.pdf")),
          ]),
        ).toEqual([
          {
            type: "function_call_output",
            call_id: "c1",
            output: [
              { type: "input_text", text: '{"title":"Home"}' },
              { type: "input_image", image_url: "data:image/png;base64,AQID" },
              {
                type: "input_file",
                file_data: "data:application/pdf;base64,JVBE",
                filename: "report.pdf",
              },
              { type: "input_file", file_url: "https://x/a.pdf" },
            ],
          },
        ])
      }),
  )
})

describe("prompt cache breakpoint", () => {
  it.effect("lands on the marked input block only", () =>
    Effect.gen(function* () {
      const history: ReadonlyArray<HistoryItem> = [
        Items.systemText({ text: "shared prompt", providerOptions: promptCacheBreakpoint }),
        {
          type: "message",
          role: "user",
          content: [
            Items.text("what is this?"),
            Items.image({
              source: imageUrl("https://x/a.png"),
              providerOptions: promptCacheBreakpoint,
            }),
          ],
        },
      ]
      expect(yield* encode(history)).toEqual([
        {
          type: "message",
          role: "system",
          content: [
            {
              type: "input_text",
              text: "shared prompt",
              prompt_cache_breakpoint: { mode: "explicit" },
            },
          ],
        },
        {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "what is this?" },
            {
              type: "input_image",
              image_url: "https://x/a.png",
              prompt_cache_breakpoint: { mode: "explicit" },
            },
          ],
        },
      ])
    }),
  )

  it.effect("leaves the wire unchanged for another provider's options", () =>
    Effect.gen(function* () {
      const history = [
        Items.userText({ text: "hi", providerOptions: { anthropic: { cacheControl: {} } } }),
      ]
      expect(yield* encode(history)).toEqual([
        { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
      ])
    }),
  )

  it.effect("fails on an output block, even one re-sent from a stored item", () =>
    Effect.gen(function* () {
      const [stored] = wireItemToItem({
        type: "message",
        id: "msg_1",
        role: "assistant",
        content: [{ type: "output_text", text: "earlier answer" }],
      })
      const marked: HistoryItem =
        stored?.type === "message"
          ? {
              ...stored,
              content: stored.content.map((b) =>
                b.type === "output_text" ? Items.withOptions(b, promptCacheBreakpoint) : b,
              ),
            }
          : Items.assistantText("unreachable")
      const error = yield* Effect.flip(encode([marked]))
      expect(error).toMatchObject({ _tag: "InvalidRequest", provider: "responses" })
    }),
  )

  it.effect("fails when its own entry does not decode", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        encode([
          Items.userText({
            text: "hi",
            providerOptions: { responses: { promptCacheBreakpoint: "yes" } },
          }),
        ]),
      )
      expect(error).toMatchObject({ _tag: "InvalidRequest", param: "providerOptions" })
    }),
  )
})

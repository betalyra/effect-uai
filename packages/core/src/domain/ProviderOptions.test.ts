import { describe, it } from "@effect/vitest"
import { Effect, Option, Schema, pipe } from "effect"
import { expect, expectTypeOf } from "vitest"
import { imageUrl } from "./Image.js"
import * as Items from "./Items.js"
import * as ProviderOptions from "./ProviderOptions.js"

const acme = ProviderOptions.key(
  "acme",
  Schema.Struct({ ttl: Schema.optionalKey(Schema.Literals(["5m", "1h"])) }),
)

const read = (block: Items.InputText) => Effect.fromResult(acme.read(block))

describe("ProviderOptions.key", () => {
  it("types the builder from the provider's schema", () => {
    expectTypeOf(acme.make).parameter(0).toEqualTypeOf<{ readonly ttl?: "5m" | "1h" }>()
  })

  it.effect("reads back what the builder wrote", () =>
    Effect.gen(function* () {
      const value = yield* read(
        Items.text({ text: "x", providerOptions: acme.make({ ttl: "1h" }) }),
      )
      expect(value).toEqual(Option.some({ ttl: "1h" }))
    }),
  )

  it.effect("ignores another provider's entry", () =>
    Effect.gen(function* () {
      const value = yield* read(Items.text({ text: "x", providerOptions: { other: { ttl: 3 } } }))
      expect(value).toEqual(Option.none())
    }),
  )

  it.effect("fails with InvalidRequest when its own entry does not decode", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        read(Items.text({ text: "x", providerOptions: { acme: { ttl: "2h" } } })),
      )
      expect(error._tag).toBe("InvalidRequest")
      expect(error.provider).toBe("acme")
    }),
  )
})

describe("Items constructors", () => {
  it("stay usable point-free", () => {
    expectTypeOf(["a", "b"].map(Items.userText)).toEqualTypeOf<Array<Items.Message>>()
    expectTypeOf([imageUrl("https://x/a.png")].map(Items.image)).toEqualTypeOf<
      Array<Items.InputImage>
    >()
  })

  it("tell an image source apart from an image with options", () => {
    const source = imageUrl("https://x/a.png")
    expect(Items.image(source)).toEqual({ type: "input_image", source })
    expect(Items.image({ source, providerOptions: { acme: {} } })).toEqual({
      type: "input_image",
      source,
      providerOptions: { acme: {} },
    })
  })
})

describe("Items.withOptions", () => {
  it("merges by provider key, the new entry wins", () => {
    const block = pipe(
      Items.text({ text: "x", providerOptions: { acme: { ttl: "5m" }, other: true } }),
      Items.withOptions({ acme: { ttl: "1h" } }),
    )
    expect(block.providerOptions).toEqual({ acme: { ttl: "1h" }, other: true })
  })
})

import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import { WireResponseCompleted, turnFromCompleted } from "./codec.js"

const usageOf = (input_tokens_details: unknown) =>
  turnFromCompleted(
    Schema.decodeUnknownSync(WireResponseCompleted)({
      id: "resp_1",
      output: [],
      usage: { input_tokens: 2006, output_tokens: 300, total_tokens: 2306, input_tokens_details },
    }),
  ).usage

describe("turnFromCompleted usage", () => {
  it("keeps cache writes beside cache reads", () => {
    expect(usageOf({ cached_tokens: 1920, cache_write_tokens: 86 }).input_tokens_details).toEqual({
      cached_tokens: 1920,
      cache_write_tokens: 86,
    })
  })

  it("leaves out a count the response doesn't report", () => {
    expect(usageOf({ cached_tokens: 1920 }).input_tokens_details).toEqual({ cached_tokens: 1920 })
    expect(usageOf(null).input_tokens_details).toBeUndefined()
  })
})

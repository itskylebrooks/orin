import { describe, expect, it } from "vitest";
import { computeCharge, monthKey, usd } from "../src/core/cost.js";

const M = 1_000_000;

describe("computeCharge", () => {
  it("prices input, output, cache reads and cache writes for each model", () => {
    const usage = { input_tokens: M, output_tokens: M, cache_read_input_tokens: M, cache_creation_input_tokens: M };
    // input + output + cache read + 5-minute cache write, per million tokens
    expect(computeCharge("claude-sonnet-5-5", usage).costUsd).toBeCloseTo(2 + 10 + 0.1 + 2.5, 9);
    expect(computeCharge("claude-opus-5-5", usage).costUsd).toBeCloseTo(4 + 20 + 0.2 + 5, 9);
  });

  it("doubles every rate for a call that ran in fast mode", () => {
    const usage = { input_tokens: M, output_tokens: M, cache_read_input_tokens: M, cache_creation_input_tokens: M };
    expect(computeCharge("claude-opus-5-5", { ...usage, speed: "fast" }).costUsd).toBeCloseTo(2 * (4 + 20 + 0.2 + 5), 9);
    expect(computeCharge("claude-opus-5-5", { ...usage, speed: "standard" }).costUsd).toBeCloseTo(4 + 20 + 0.2 + 5, 9);
  });

  it("reports the token counts it billed", () => {
    expect(computeCharge("claude-sonnet-5-5", { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40 })).toMatchObject({
      inputTokens: 10,
      outputTokens: 20,
      cacheReadTokens: 30,
      cacheWriteTokens: 40,
      webSearches: 0,
    });
  });

  it("prices a realistic chat turn", () => {
    // 1,200 new input tokens, 800 output, 20,000 read from cache, 1,500 written to it
    const charge = computeCharge("claude-sonnet-5-5", { input_tokens: 1200, output_tokens: 800, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 1500 });
    expect(charge.costUsd).toBeCloseTo(0.0024 + 0.008 + 0.002 + 0.00375, 9);
  });

  it("prices 1-hour cache writes at their own rate", () => {
    const usage = { cache_creation_input_tokens: 3 * M, cache_creation: { ephemeral_5m_input_tokens: M, ephemeral_1h_input_tokens: 2 * M } };
    expect(computeCharge("claude-sonnet-5-5", usage).costUsd).toBeCloseTo(2.5 + 2 * 4, 9);
  });

  it("uses Haiku's higher rates only when the whole prompt exceeds 100K tokens", () => {
    const small = { input_tokens: 50_000, cache_read_input_tokens: 50_000, output_tokens: 1000 };
    expect(computeCharge("claude-haiku-5-5", small).costUsd).toBeCloseTo((50_000 * 0.1 + 50_000 * 0.01 + 1000 * 0.5) / M, 9);
    // One more token of prompt, counted across input and cache, crosses the line.
    const large = { input_tokens: 50_001, cache_read_input_tokens: 50_000, output_tokens: 1000 };
    expect(computeCharge("claude-haiku-5-5", large).costUsd).toBeCloseTo((50_001 * 0.5 + 50_000 * 0.05 + 1000 * 2.5) / M, 9);
  });

  it("adds web searches at $10 per 1,000", () => {
    const charge = computeCharge("claude-sonnet-5-5", { input_tokens: 0, output_tokens: 0, server_tool_use: { web_search_requests: 3 } });
    expect(charge).toMatchObject({ webSearches: 3 });
    expect(charge.costUsd).toBeCloseTo(0.03, 9);
  });

  it("bills the compaction step that the top-level counts leave out", () => {
    const usage = {
      input_tokens: 23_000,
      output_tokens: 1000,
      iterations: [
        { type: "compaction", input_tokens: 180_000, output_tokens: 3500 },
        { type: "message", model: "claude-sonnet-5-5", input_tokens: 23_000, output_tokens: 1000 },
      ],
    };
    const charge = computeCharge("claude-sonnet-5-5", usage);
    expect(charge.costUsd).toBeCloseTo((203_000 * 2 + 4500 * 10) / M, 9);
    expect(charge).toMatchObject({ inputTokens: 203_000, outputTokens: 4500 });
  });

  it("prices a fallback step at the model that served it, or flags a model it has no price for", () => {
    const step = { type: "fallback_message", input_tokens: M, output_tokens: 0 };
    expect(computeCharge("claude-sonnet-5-5", { iterations: [{ ...step, model: "claude-opus-5-5" }] }).costUsd).toBeCloseTo(4, 9);
    const unknown = computeCharge("claude-sonnet-5-5", { iterations: [{ ...step, model: "some-future-model" }] });
    expect(unknown.costUsd).toBeCloseTo(2, 9);
    expect(unknown.unknownModels).toEqual(["some-future-model"]);
  });

  it("handles a cut-off call that reported only its input", () => {
    expect(computeCharge("claude-opus-5-5", { input_tokens: 1000, output_tokens: null, cache_read_input_tokens: null }).costUsd).toBeCloseTo(0.004, 9);
  });
});

describe("monthKey", () => {
  it("uses the calendar month in the given time zone", () => {
    // 23:30 UTC on 31 December is already January in Berlin.
    const date = new Date("2026-12-31T23:30:00Z");
    expect(monthKey(date, "Europe/Berlin")).toBe("2027-01");
    expect(monthKey(date, "UTC")).toBe("2026-12");
    // Summer time: 22:30 UTC on 30 June is 00:30 on 1 July in Berlin.
    expect(monthKey(new Date("2026-06-30T22:30:00Z"), "Europe/Berlin")).toBe("2026-07");
    expect(monthKey(new Date("2026-06-30T21:30:00Z"), "Europe/Berlin")).toBe("2026-06");
  });
});

describe("usd", () => {
  it("formats amounts", () => {
    expect(usd(0)).toBe("$0.00");
    expect(usd(12.345)).toBe("$12.35");
  });
});

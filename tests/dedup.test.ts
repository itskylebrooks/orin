import { describe, expect, it } from "vitest";
import { LIMITS } from "../src/config/limits.js";
import { MemoryStore } from "../src/core/store.js";

describe("update deduplication", () => {
  it("accepts an update once and rejects Telegram's retries", async () => {
    const store = new MemoryStore();
    expect(await store.claimUpdate(1)).toBe(true);
    expect(await store.claimUpdate(1)).toBe(false);
    expect(await store.claimUpdate(1)).toBe(false);
    expect(await store.claimUpdate(2)).toBe(true);
  });

  it("lets only one of several concurrent deliveries through", async () => {
    const store = new MemoryStore();
    const results = await Promise.all(Array.from({ length: 5 }, () => store.claimUpdate(7)));
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("forgets update IDs after the retention window", async () => {
    let now = 0;
    const store = new MemoryStore(() => now);
    expect(await store.claimUpdate(1)).toBe(true);
    now += LIMITS.dedupTtlMs + 1;
    expect(await store.claimUpdate(2)).toBe(true);
    expect(await store.claimUpdate(1)).toBe(true);
  });
});

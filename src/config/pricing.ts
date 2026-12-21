// Prices in USD per million tokens.
// Source: https://platform.claude.com/docs/en/about-claude/pricing (read 2026-12-19).
// Check that page when a model is added to models.ts or a price changes.

export interface Rates {
  input: number;
  output: number;
  cacheRead: number;
  /** Cache writes with the default 5-minute lifetime. */
  cacheWrite5m: number;
  /** Cache writes with a 1-hour lifetime. */
  cacheWrite1h: number;
}

export interface ModelPrice extends Rates {
  /** Some models charge more for a request whose whole prompt exceeds a size. */
  longPrompt?: { aboveTokens: number } & Rates;
}

export const PRICING: Record<string, ModelPrice> = {
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 },
  "claude-haiku-5-5": {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    cacheWrite5m: 0.125,
    cacheWrite1h: 0.2,
    // Prompt length counts all input, including cache reads and writes.
    longPrompt: { aboveTokens: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite5m: 0.625, cacheWrite1h: 1 },
  },
};

/** Web search: $10 per 1,000 searches, on top of token costs. */
export const WEB_SEARCH_USD = 0.01;

/**
 * Fast mode costs this multiple of every token rate above.
 * Source: https://platform.claude.com/docs/en/build-with-claude/fast-mode (read 2026-12-21).
 */
export const FAST_MODE_MULTIPLIER = 2;

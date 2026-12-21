import { FAST_MODE_MULTIPLIER, PRICING, type Rates, WEB_SEARCH_USD } from "../config/pricing.js";

/** The parts of an API usage report that cost money. Matches the SDK's usage objects. */
export interface TokenCounts {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_creation?: { ephemeral_5m_input_tokens?: number | null; ephemeral_1h_input_tokens?: number | null } | null;
}

export interface UsageLike extends TokenCounts {
  /** One entry per sampling step: the answer, a compaction summary, a fallback model. */
  iterations?: Array<TokenCounts & { type?: string; model?: string | null }> | null;
  server_tool_use?: { web_search_requests?: number | null } | null;
  /** "fast" when the call ran in fast mode, which costs a multiple of the normal rates. */
  speed?: string | null;
}

export interface Charge {
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  webSearches: number;
  costUsd: number;
  /** Models that are not in the price list and were billed at the requested model's rates. */
  unknownModels: string[];
}

const n = (value: number | null | undefined) => value ?? 0;

function tokensCost(modelId: string, counts: TokenCounts): number {
  const price = PRICING[modelId];
  if (!price) throw new Error(`No price for model ${modelId}`);
  const cacheWrite = n(counts.cache_creation_input_tokens);
  const write1h = n(counts.cache_creation?.ephemeral_1h_input_tokens);
  // Without a breakdown, every cache write is the default 5-minute kind.
  const write5m = counts.cache_creation ? n(counts.cache_creation.ephemeral_5m_input_tokens) : cacheWrite;
  const prompt = n(counts.input_tokens) + n(counts.cache_read_input_tokens) + cacheWrite;
  const rates: Rates = price.longPrompt && prompt > price.longPrompt.aboveTokens ? price.longPrompt : price;
  return (
    (n(counts.input_tokens) * rates.input +
      n(counts.output_tokens) * rates.output +
      n(counts.cache_read_input_tokens) * rates.cacheRead +
      write5m * rates.cacheWrite5m +
      write1h * rates.cacheWrite1h) /
    1_000_000
  );
}

/**
 * What one API call cost. `requestedModel` is the model ID that was asked for;
 * a step served by another model (a refusal fallback) is priced at that
 * model's rates when they are known.
 */
export function computeCharge(requestedModel: string, usage: UsageLike): Charge {
  // With iterations present, the top-level counts leave out compaction steps,
  // so the iterations are the full bill.
  const steps = usage.iterations?.length ? usage.iterations : [usage];
  const charge: Charge = { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, webSearches: 0, costUsd: 0, unknownModels: [] };
  for (const step of steps) {
    const stepModel = "model" in step && step.model ? step.model : requestedModel;
    const known = stepModel in PRICING;
    if (!known && !charge.unknownModels.includes(stepModel)) charge.unknownModels.push(stepModel);
    charge.costUsd += tokensCost(known ? stepModel : requestedModel, step) * (usage.speed === "fast" ? FAST_MODE_MULTIPLIER : 1);
    charge.inputTokens += n(step.input_tokens);
    charge.outputTokens += n(step.output_tokens);
    charge.cacheWriteTokens += n(step.cache_creation_input_tokens);
    charge.cacheReadTokens += n(step.cache_read_input_tokens);
  }
  charge.webSearches = n(usage.server_tool_use?.web_search_requests);
  charge.costUsd += charge.webSearches * WEB_SEARCH_USD;
  return charge;
}

/** The calendar month of `date` in `timeZone`, as "YYYY-MM". */
export function monthKey(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit" }).formatToParts(date);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}`;
}

export const usd = (amount: number): string => `$${amount.toFixed(2)}`;

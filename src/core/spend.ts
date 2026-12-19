import { LIMITS } from "../config/limits.js";
import { computeCharge, monthKey, type UsageLike } from "./cost.js";
import { log } from "./log.js";
import type { Store } from "./store.js";

export interface Budget {
  month: string;
  spentUsd: number;
  capUsd: number;
  exhausted: boolean;
}

export const currentMonth = (): string => monthKey(new Date(), LIMITS.timeZone);

/** What the user has spent this month against their cap. The owner has a cap like everyone else. */
export async function budgetOf(store: Store, userId: number): Promise<Budget> {
  const month = currentMonth();
  const [user, spentUsd] = await Promise.all([store.getUser(userId), store.monthSpend(userId, month)]);
  const capUsd = user?.capUsd ?? LIMITS.defaultCapUsd;
  return { month, spentUsd, capUsd, exhausted: spentUsd >= capUsd };
}

/** Records what one API call cost. Called after every call that reported usage, whatever its outcome. */
export async function recordCharge(store: Store, userId: number, modelId: string, usage: UsageLike | null): Promise<void> {
  if (!usage) return;
  const charge = computeCharge(modelId, usage);
  if (charge.unknownModels.length) log("price_unknown_model", { models: charge.unknownModels.join(","), billed_as: modelId });
  await store.recordUsage({
    userId,
    month: currentMonth(),
    model: modelId,
    inputTokens: charge.inputTokens,
    outputTokens: charge.outputTokens,
    cacheWriteTokens: charge.cacheWriteTokens,
    cacheReadTokens: charge.cacheReadTokens,
    webSearches: charge.webSearches,
    costUsd: charge.costUsd,
  });
  log("usage", {
    user_id: userId,
    model: modelId,
    input_tokens: charge.inputTokens,
    output_tokens: charge.outputTokens,
    cache_write_tokens: charge.cacheWriteTokens,
    cache_read_tokens: charge.cacheReadTokens,
    web_searches: charge.webSearches,
    cost_usd: Number(charge.costUsd.toFixed(6)),
  });
}

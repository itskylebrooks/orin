// Model IDs from https://platform.claude.com/docs/en/about-claude/models/overview
// `serverFallback`: whether the server-side refusal fallback supports the model.
// `fast`: whether the model has fast mode (same model, faster output, twice the price).
export const MODELS = {
  sonnet: { id: "claude-sonnet-5-5", label: "Sonnet 5.5", serverFallback: true, fast: false },
  opus: { id: "claude-opus-5-5", label: "Opus 5.5", serverFallback: true, fast: true },
  haiku: { id: "claude-haiku-5-5", label: "Haiku 5.5", serverFallback: false, fast: false },
} as const;

export type ModelKey = keyof typeof MODELS;

export const DEFAULT_MODEL: ModelKey = "opus";

export function isModelKey(value: string): value is ModelKey {
  // Own keys only: `in` would also accept inherited names such as "constructor".
  return Object.hasOwn(MODELS, value);
}

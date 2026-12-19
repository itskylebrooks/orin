// Model IDs from https://platform.claude.com/docs/en/about-claude/models/overview
// `serverFallback`: whether the server-side refusal fallback supports the model.
export const MODELS = {
  sonnet: { id: "claude-sonnet-5-5", label: "Sonnet 5.5", serverFallback: true },
  opus: { id: "claude-opus-5-5", label: "Opus 5.5", serverFallback: true },
  haiku: { id: "claude-haiku-5-5", label: "Haiku 5.5", serverFallback: false },
} as const;

export type ModelKey = keyof typeof MODELS;

export const DEFAULT_MODEL: ModelKey = "opus";

export function isModelKey(value: string): value is ModelKey {
  // Own keys only: `in` would also accept inherited names such as "constructor".
  return Object.hasOwn(MODELS, value);
}

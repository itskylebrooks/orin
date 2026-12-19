export const LIMITS = {
  /** Stop a job cleanly this long after the update arrived (Vercel kills it at 300s). */
  jobBudgetMs: 270_000,
  /** Capped below the 64K streaming default because every user draws on one credit pool. */
  maxOutputTokens: 32_000,
  /** Thinking cannot be turned off on the current models; low effort keeps chat cheap. */
  effort: "low" as const,
  /** Markdown chunk size; Telegram's limit is 4096 characters after formatting. */
  splitChars: 4000,
  // Rich messages take up to 32,768 characters and 500 blocks; this stays well inside both.
  richChars: 16_000,
  /** Minimum gap between live draft updates. */
  draftMinIntervalMs: 1000,
  /** Drafts are a 30-second preview, so an unchanged draft is re-sent this often. */
  draftRefreshMs: 20_000,
  /** A chat action lasts about 5 seconds. */
  typingIntervalMs: 4500,
  /** Processed update IDs are remembered this long. */
  dedupTtlMs: 24 * 60 * 60 * 1000,
  /** Monthly spending cap per user in USD, unless /setcap set another one. */
  defaultCapUsd: 100,
  /** Spending is counted per calendar month in this time zone. */
  timeZone: "Europe/Berlin",
  /**
   * When a conversation's input reaches this many tokens, the API summarizes
   * the older turns (server-side compaction). The API's minimum is 50,000.
   */
  compactTriggerTokens: 60_000,
  /** A conversation lock expires after this long if its job died. */
  lockTtlSeconds: 300,
  /** How long a message waits for the previous answer in the same conversation. */
  lockWaitMs: 90_000,
  /** How often a running answer checks whether the user pressed Stop. */
  stopPollMs: 2000,
  /** The owner is told about exhausted credits at most this often. */
  creditsNoticeIntervalSeconds: 24 * 60 * 60,
  /** Access requests from strangers that reach the owner in one clock hour. The rest wait in /users. */
  accessRequestsPerHour: 5,
  /** Web searches the model may run for one answer ($0.01 each). */
  maxWebSearches: 5,
  /** Pages or PDFs the model may open for one answer (no fee beyond their tokens). */
  maxWebFetches: 5,
  /** A fetched page is cut to about this many tokens, so one long page cannot eat the budget. PDFs are not cut. */
  webFetchMaxTokens: 25_000,
  /** A long tool-using answer can pause; it is resumed at most this many times. */
  maxContinuations: 5,
  /** Source links shown under an answer that used web search. */
  maxSources: 6,
  /** Telegram lets bots download files up to this size. */
  telegramDownloadBytes: 20 * 1024 * 1024,
  /** The API's size limit for one image. */
  imageBytes: 5 * 1024 * 1024,
  /** Photos sent as one album arrive as separate updates; the answer waits this long for the rest. */
  albumWaitMs: 3000,
  /** Telegram lets bots send files up to this size. */
  telegramUploadBytes: 50 * 1024 * 1024,
  /** Files delivered from one answer. */
  maxGeneratedFiles: 5,
};

export const ALLOWED_UPDATES = ["message", "callback_query", "stopped_message_generation"] as const;

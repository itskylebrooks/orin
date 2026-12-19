import type { Api, Transformer } from "grammy";
import { GrammyError } from "grammy";
import { LIMITS } from "../../config/limits.js";
import { errorDetail, errorName, log } from "../log.js";
import { markdownToTelegramHtml } from "./format.js";
import { toRichMarkdown } from "./rich.js";
import { splitMarkdown } from "./split.js";

export interface Target {
  chatId: number;
  /** Topic thread, when the chat has one. */
  threadId?: number;
}

export function isParseError(err: unknown): boolean {
  return err instanceof GrammyError && err.error_code === 400 && /can't parse|unsupported start tag|entit/i.test(err.description);
}

/** Any 400: for a rich message, a reason to fall back to the older format. */
export function isBadRequest(err: unknown): boolean {
  return err instanceof GrammyError && err.error_code === 400;
}

/**
 * A message can name a topic that cannot be written to: a reply outside any topic
 * carries a thread ID too, and a topic can be deleted while the answer is being
 * written. Telegram then refuses the send, so it is repeated once without the topic
 * and lands in the main chat instead of being lost.
 */
export const withoutMissingThread: Transformer = async (prev, method, payload, signal) => {
  const result = await prev(method, payload, signal);
  const threaded = payload && typeof payload === "object" && "message_thread_id" in payload && payload.message_thread_id !== undefined;
  if (result.ok || !threaded || result.error_code !== 400 || !/thread not found|topic.*(not found|deleted|closed)/i.test(result.description)) return result;
  log("thread_missing", { method });
  return prev(method, { ...payload, message_thread_id: undefined }, signal);
};

export function retryAfterMs(err: unknown): number | null {
  if (err instanceof GrammyError && err.error_code === 429) return ((err.parameters.retry_after ?? 1) + 0.5) * 1000;
  return null;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs a Telegram call, waiting out a 429 up to twice. */
export async function withFloodRetry<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (err) {
      const wait = retryAfterMs(err);
      if (wait === null || attempt >= 2 || wait > 30_000) throw err;
      await sleep(wait);
    }
  }
}

/** Sends one short notice as plain text. */
export async function sendPlain(api: Api, target: Target, text: string): Promise<void> {
  await withFloodRetry(() => api.sendMessage(target.chatId, text, { message_thread_id: target.threadId }));
}

/**
 * Sends a Markdown answer as rich messages, which show tables, headings and
 * formulas. If Telegram rejects one, that part goes out in the older
 * formatted-text form instead, so an answer is never lost to formatting.
 */
export async function sendAnswer(api: Api, target: Target, markdown: string): Promise<number> {
  let sent = 0;
  for (const chunk of splitMarkdown(markdown, LIMITS.richChars)) {
    try {
      await withFloodRetry(() =>
        api.raw.sendRichMessage({ chat_id: target.chatId, message_thread_id: target.threadId, rich_message: { markdown: toRichMarkdown(chunk) } }),
      );
      sent++;
    } catch (err) {
      if (!isBadRequest(err)) throw err;
      log("rich_fallback", { chat_id: target.chatId, error: errorName(err), detail: errorDetail(err) });
      sent += await sendFormatted(api, target, chunk);
    }
  }
  return sent;
}

/**
 * Sends Markdown as one or more formatted text messages. If Telegram rejects
 * the formatting of a chunk, that chunk is sent again as plain text.
 */
export async function sendFormatted(api: Api, target: Target, markdown: string): Promise<number> {
  const chunks = splitMarkdown(markdown);
  for (const chunk of chunks) {
    const options = { message_thread_id: target.threadId, link_preview_options: { is_disabled: true } };
    try {
      await withFloodRetry(() => api.sendMessage(target.chatId, markdownToTelegramHtml(chunk), { ...options, parse_mode: "HTML" }));
    } catch (err) {
      if (!isParseError(err)) throw err;
      log("format_fallback", { chat_id: target.chatId, error: errorName(err), detail: errorDetail(err) });
      await withFloodRetry(() => api.sendMessage(target.chatId, chunk, options));
    }
  }
  return chunks.length;
}

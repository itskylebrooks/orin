import { waitUntil } from "@vercel/functions";
import type { Update } from "grammy/types";
import { timingSafeEqual } from "node:crypto";
import { LIMITS } from "../src/config/limits.js";
import { log } from "../src/core/log.js";
import { getRuntime } from "../src/runtime.js";

// Thin Vercel adapter. Everything else lives in src/core and does not know about Vercel.

const ATTEMPT_HEADER = "x-attempt";

function secretMatches(given: string | null, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function POST(request: Request): Promise<Response> {
  const received = Date.now();
  const { config, store, handle } = getRuntime();

  if (!secretMatches(request.headers.get("x-telegram-bot-api-secret-token"), config.webhookSecret)) {
    return new Response("forbidden", { status: 403 });
  }

  let update: Update;
  try {
    update = (await request.json()) as Update;
  } catch {
    return new Response("bad request", { status: 400 });
  }
  if (typeof update?.update_id !== "number") return new Response("bad request", { status: 400 });

  // A message that ran out of time is sent here once more by this function itself (see below).
  const fast = request.headers.get(ATTEMPT_HEADER) === "fast";

  // Telegram retries when it does not get a fast 200; a retry must not answer twice.
  if (!fast && !(await store.claimUpdate(update.update_id))) {
    log("update_duplicate", { update_id: update.update_id });
    return new Response("ok");
  }

  // Answer Telegram now and keep working in the background.
  // A function run ends after 300 seconds. A second attempt therefore runs as a
  // new request to this same URL, with a time budget of its own.
  const url = request.url;
  const retryFast = async () => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": config.webhookSecret, [ATTEMPT_HEADER]: "fast" },
      body: JSON.stringify(update),
    });
    return response.ok;
  };
  waitUntil(handle(update, received + LIMITS.jobBudgetMs, fast ? { fast: true } : { retryFast }));
  return new Response("ok");
}

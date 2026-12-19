import { waitUntil } from "@vercel/functions";
import type { Update } from "grammy/types";
import { timingSafeEqual } from "node:crypto";
import { LIMITS } from "../src/config/limits.js";
import { log } from "../src/core/log.js";
import { getRuntime } from "../src/runtime.js";

// Thin Vercel adapter. Everything else lives in src/core and does not know about Vercel.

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

  // Telegram retries when it does not get a fast 200; a retry must not answer twice.
  if (!(await store.claimUpdate(update.update_id))) {
    log("update_duplicate", { update_id: update.update_id });
    return new Response("ok");
  }

  // Answer Telegram now and keep working in the background.
  waitUntil(handle(update, received + LIMITS.jobBudgetMs));
  return new Response("ok");
}

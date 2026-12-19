import { GrammyError } from "grammy";
import { describe, expect, it, vi } from "vitest";
import { errorDetail } from "../src/core/log.js";
import { withoutMissingThread } from "../src/core/telegram/send.js";

const missing = { ok: false as const, error_code: 400, description: "Bad Request: message thread not found" };
const sent = { ok: true as const, result: true };

describe("a send to a topic that is gone", () => {
  it("is repeated once without the topic", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const calls: unknown[] = [];
    const prev = async (_method: string, payload: { message_thread_id?: number }) => {
      calls.push(payload.message_thread_id);
      return payload.message_thread_id ? missing : sent;
    };
    const result = await withoutMissingThread(prev as never, "sendMessage", { chat_id: 1, text: "hi", message_thread_id: 7 } as never, undefined);
    expect(result).toEqual(sent);
    expect(calls).toEqual([7, undefined]);
  });

  it("leaves other errors and topic-less sends alone", async () => {
    const parse = { ok: false as const, error_code: 400, description: "Bad Request: can't parse entities" };
    let count = 0;
    const prev = async () => (count++, parse);
    expect(await withoutMissingThread(prev as never, "sendMessage", { chat_id: 1, text: "hi", message_thread_id: 7 } as never, undefined)).toEqual(parse);
    const prevMissing = async () => (count++, missing);
    expect(await withoutMissingThread(prevMissing as never, "sendMessage", { chat_id: 1, text: "hi" } as never, undefined)).toEqual(missing);
    expect(count).toBe(2);
  });
});

describe("errorDetail", () => {
  it("gives Telegram's reason without quoted text", () => {
    const err = new GrammyError("x", { ok: false, error_code: 400, description: 'Bad Request: unsupported start tag "secret" at byte offset 3' }, "sendMessage", {});
    expect(errorDetail(err)).toBe('400 Bad Request: unsupported start tag "…" at byte offset 3');
    expect(errorDetail(new Error("plain"))).toBeUndefined();
  });
});

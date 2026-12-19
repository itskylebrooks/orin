import { GrammyError } from "grammy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveDraft } from "../src/core/telegram/draft.js";

function telegramError(code: number, description: string, retryAfter?: number) {
  return new GrammyError("failed", { ok: false, error_code: code, description, parameters: retryAfter ? { retry_after: retryAfter } : {} }, "sendMessageDraft", {});
}

describe("LiveDraft", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("throttles updates and always delivers the latest text", async () => {
    const drafts: string[] = [];
    const draft = new LiveDraft({ sendDraft: async (text) => void drafts.push(text), sendChatAction: async () => {} }, { drafts: true, minIntervalMs: 1000 });
    draft.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(drafts).toEqual([""]); // the "Thinking…" placeholder

    for (let i = 1; i <= 20; i++) {
      draft.update("word ".repeat(i).trim());
      await vi.advanceTimersByTimeAsync(100);
    }
    await vi.advanceTimersByTimeAsync(1000);
    draft.stop();

    // 2 seconds of typing at 1 update per second: far fewer sends than updates.
    expect(drafts.length).toBeLessThanOrEqual(5);
    expect(drafts.at(-1)).toBe("word ".repeat(20).trim());
  });

  it("backs off after a 429 for at least retry_after", async () => {
    const calls: number[] = [];
    let fail = true;
    const draft = new LiveDraft(
      {
        sendDraft: async () => {
          calls.push(Date.now());
          if (fail) {
            fail = false;
            throw telegramError(429, "Too Many Requests", 5);
          }
        },
        sendChatAction: async () => {},
      },
      { drafts: true, minIntervalMs: 1000, tickMs: 60_000 },
    );
    draft.start();
    await vi.advanceTimersByTimeAsync(0);
    draft.update("hello");
    await vi.advanceTimersByTimeAsync(4900);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(2);
    expect((calls[1] ?? 0) - (calls[0] ?? 0)).toBeGreaterThanOrEqual(5000);
    draft.stop();
  });

  it("falls back from rich to formatted to plain text when Telegram rejects a draft, and stays off rich after that", async () => {
    const sent: Array<[string, string]> = [];
    const draft = new LiveDraft(
      {
        sendDraft: async (text, mode) => {
          sent.push([text, mode]);
          if (mode === "rich") throw telegramError(400, "Bad Request: RICH_MESSAGE_MARKDOWN_INVALID");
          if (mode === "html" && text.includes("<b>")) throw telegramError(400, "Bad Request: can't parse entities");
        },
        sendChatAction: async () => {},
      },
      { drafts: true, minIntervalMs: 0 },
    );
    draft.update("**bold**");
    await vi.advanceTimersByTimeAsync(10);
    draft.update("**bold** and more");
    await vi.advanceTimersByTimeAsync(10);
    draft.stop();
    expect(sent).toEqual([
      ["**bold**", "rich"],
      ["<b>bold</b>", "html"],
      ["**bold**", "plain"],
      ["<b>bold</b> and more", "html"],
      ["**bold** and more", "plain"],
    ]);
  });

  it("previews as a rich draft, and shows the placeholder before any text", async () => {
    const sent: Array<[string, string]> = [];
    const draft = new LiveDraft({ sendDraft: async (text, mode) => void sent.push([text, mode]), sendChatAction: async () => {} }, { drafts: true, minIntervalMs: 0, tickMs: 60_000 });
    draft.start();
    await vi.advanceTimersByTimeAsync(0);
    draft.update("| a | b |\n|---|---|");
    await vi.advanceTimersByTimeAsync(10);
    draft.stop();
    expect(sent).toEqual([
      ["", "html"],
      ["| a | b |\n|---|---|", "rich"],
    ]);
  });

  it("sends only chat actions outside private chats, and never throws", async () => {
    const actions: string[] = [];
    const sendDraft = vi.fn();
    const draft = new LiveDraft(
      {
        sendDraft,
        sendChatAction: async (action) => {
          actions.push(action);
          throw new Error("network");
        },
      },
      { drafts: false, tickMs: 4500 },
    );
    draft.start();
    draft.update("text");
    await vi.advanceTimersByTimeAsync(9100);
    draft.stop();
    expect(sendDraft).not.toHaveBeenCalled();
    expect(actions).toEqual(["typing", "typing", "typing"]);
  });
});

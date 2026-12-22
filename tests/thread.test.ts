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

import { withDate, withoutFiles, withoutThinking } from "../src/core/chat.js";

describe("the date note", () => {
  const noon = new Date("2026-12-21T12:00:00Z");
  const note = (day: string) => ({ type: "text" as const, text: `[Automatic note, not written by the user: today's date is ${day}.]` });

  it("is added to the first message of a day and not repeated", () => {
    const first = withDate("hello", [], noon);
    expect(first).toEqual([note("2026-12-21"), { type: "text", text: "hello" }]);
    const history = [{ role: "user" as const, content: first }];
    expect(withDate("again", history, noon)).toBe("again");
  });

  it("is added again when the day has changed", () => {
    const history = [{ role: "user" as const, content: [note("2026-12-20"), { type: "text" as const, text: "hello" }] }];
    expect(withDate("next day", history, noon)).toEqual([note("2026-12-21"), { type: "text", text: "next day" }]);
  });
});

describe("withoutThinking", () => {
  it("removes thinking from assistant turns and leaves the rest", () => {
    const user = { role: "user" as const, content: "hi" };
    const assistant = { role: "assistant" as const, content: [{ type: "thinking" as const, thinking: "", signature: "s" }, { type: "text" as const, text: "Hello." }] };
    expect(withoutThinking([user, assistant])).toEqual([user, { role: "assistant", content: [{ type: "text", text: "Hello." }] }]);
  });
});

describe("withoutFiles", () => {
  const history = [
    { role: "user" as const, content: [{ type: "image" as const, source: { type: "file" as const, file_id: "file_photo" } }, { type: "text" as const, text: "look" }] },
    {
      role: "assistant" as const,
      content: [
        { type: "code_execution_tool_result", tool_use_id: "t1", content: { type: "code_execution_result", stdout: "ok", stderr: "", return_code: 0, content: [{ type: "code_execution_output", file_id: "file_made" }] } },
        { type: "text", text: "done" },
      ] as never,
    },
  ];

  it("removes only the named file when the history has it", () => {
    const text = JSON.stringify(withoutFiles(history, "file_photo"));
    expect(text).not.toContain("file_photo");
    expect(text).toContain("no longer available");
    expect(text).toContain("file_made");
  });

  it("removes the files that code runs produced when no file is named or the named one is not there", () => {
    for (const id of [undefined, "file_unknown"]) {
      const text = JSON.stringify(withoutFiles(history, id));
      expect(text).not.toContain("file_made");
      expect(text).toContain("file_photo");
      expect(text).toContain('"stdout":"ok"');
    }
  });
});

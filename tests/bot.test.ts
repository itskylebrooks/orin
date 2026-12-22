import Anthropic from "@anthropic-ai/sdk";
import type { Update } from "grammy/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../src/config/env.js";
import { allowUser } from "../src/core/access.js";
import { type BotRuntime, createBot } from "../src/core/bot.js";
import { classifyError } from "../src/core/chat.js";
import { LIMITS } from "../src/config/limits.js";
import { currentMonth } from "../src/core/spend.js";
import { MemoryStore } from "../src/core/store.js";

// These tests check billing with Sonnet prices, so they pin the default model
// instead of following whatever the deployment's default is.
vi.mock("../src/config/models.js", async (original) => ({
  ...(await original<typeof import("../src/config/models.js")>()),
  DEFAULT_MODEL: "sonnet",
}));

const OWNER = 1000;
const FRIEND = 2000;
const BOT_ID = 42;

const config: Config = {
  telegramToken: "test-token",
  webhookSecret: "test-secret",
  ownerId: OWNER,
  anthropicApiKey: "test-key",
  botName: "TestBot",
  systemPrompt: "You are TestBot.",
};

interface Call {
  method: string;
  payload: Record<string, unknown>;
}

/** Messages as the user wrote them: without the automatic date note the bot adds. */
function plain<T>(messages: T): T {
  if (!Array.isArray(messages)) return messages;
  return messages.map((message: { role: string; content: unknown }) => {
    if (message.role !== "user" || !Array.isArray(message.content)) return message;
    const rest = message.content.filter((block: { type: string; text?: string }) => !(block.type === "text" && block.text?.startsWith("[Automatic note, not written by the user: today's date")));
    const only = rest.length === 1 && rest[0].type === "text" && rest.length !== message.content.length ? rest[0].text : rest;
    return { ...message, content: only };
  }) as T;
}

/** A stand-in for the Anthropic stream: emits `deltas`, then resolves (or hangs until aborted). */
interface Script {
  deltas: string[];
  hang?: boolean;
  /** Raw stream events emitted before the text. */
  events?: object[];
  stopReason?: string;
  /** Content blocks of the final message; defaults to one text block. */
  content?: unknown[];
  usage?: object;
  error?: Error;
  container?: { id: string };
}

/** Scripts are used in order, one per model call; the last one repeats. */
function fakeAnthropic(scripts: Script | Script[]) {
  const requests: Array<Record<string, unknown>> = [];
  const uploads: Array<{ name: string; type: string; size: number }> = [];
  const deleted: string[] = [];
  /** Files the model "generated": id -> name and size. */
  const generated = new Map<string, { filename: string; size: number }>();
  const list = Array.isArray(scripts) ? scripts : [scripts];
  const client = {
    files: {
      async upload({ file }: { file: File }) {
        uploads.push({ name: file.name, type: file.type, size: file.size });
        return { id: `file_${uploads.length}` };
      },
      async retrieveMetadata(id: string) {
        const file = generated.get(id);
        if (!file) throw new Error("not found");
        return { id, filename: file.filename, size_bytes: file.size, mime_type: "application/octet-stream", type: "file" };
      },
      async download(id: string) {
        return new Response(new TextEncoder().encode(`bytes of ${id}`));
      },
      async delete(id: string) {
        deleted.push(id);
        return { id };
      },
    },
    beta: {
      messages: {
        stream(params: Record<string, unknown>) {
          const script = list[Math.min(requests.length, list.length - 1)] as Script;
          requests.push(structuredClone(params));
          const handlers: Record<string, Array<(...args: unknown[]) => void>> = {};
          let abort: (() => void) | undefined;
          return {
            on(event: string, handler: (...args: unknown[]) => void) {
              (handlers[event] ??= []).push(handler);
              return this;
            },
            abort: () => abort?.(),
            async finalMessage() {
              if (script.error) throw script.error;
              for (const handler of handlers.streamEvent ?? []) handler({ type: "message_start", message: { usage: { input_tokens: 1000, output_tokens: 1 } } });
              for (const event of script.events ?? []) for (const handler of handlers.streamEvent ?? []) handler(event);
              for (const delta of script.deltas) for (const handler of handlers.text ?? []) handler(delta);
              if (script.hang) await new Promise((_resolve, reject) => (abort = () => reject(new Error("aborted"))));
              return {
                model: params.model,
                stop_reason: script.stopReason ?? "end_turn",
                container: script.container ?? null,
                content: script.content ?? [{ type: "text", text: script.deltas.join("") }],
                usage: script.usage ?? { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
              };
            },
          };
        },
      },
    },
  };
  return { client: client as unknown as Anthropic, requests, uploads, deleted, generated };
}

function setup(script: Script | Script[] = { deltas: ["Hello ", "**there**"] }) {
  const store = new MemoryStore();
  const { client, requests, uploads, deleted, generated } = fakeAnthropic(script);
  const downloads: string[] = [];
  const downloadFile = async (telegramFileId: string) => {
    downloads.push(telegramFileId);
    if (telegramFileId === "broken") throw new Error("network");
    return new Uint8Array([1, 2, 3]);
  };
  const runtime: BotRuntime = createBot({ config, store, anthropic: client, downloadFile });
  const calls: Call[] = [];
  runtime.bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    const result =
      method === "getMe"
        ? { id: BOT_ID, is_bot: true, first_name: "TestBot", username: "test_bot" }
        : method === "createForumTopic"
          ? { message_thread_id: 77, name: "t", icon_color: 0 }
          : true;
    return { ok: true, result } as never;
  });
  const sent = (method: string) => calls.filter((call) => call.method === method).map((call) => call.payload);
  // Answers go out as rich messages and notices as plain ones; tests read both in order, as the user would.
  const outbox = () =>
    calls
      .filter((call) => call.method === "sendMessage" || call.method === "sendRichMessage")
      .map(({ payload }) => {
        const rich = payload.rich_message as { markdown: string } | undefined;
        if (!rich) return payload;
        const { rich_message: _, ...rest } = payload;
        return { ...rest, text: rich.markdown };
      });
  return { store, runtime, calls, sent, outbox, requests, uploads, deleted, downloads, generated };
}

let updateId = 0;
function message(fromId: number, text: string | undefined, chat: { id: number; type: "private" | "supergroup" } = { id: fromId, type: "private" }, extra: object = {}): Update {
  return {
    update_id: ++updateId,
    message: {
      message_id: updateId,
      date: 0,
      chat: chat.type === "private" ? { id: chat.id, type: "private", first_name: "U" } : { id: chat.id, type: "supergroup", title: "G" },
      from: { id: fromId, is_bot: false, first_name: "Test", username: "tester", language_code: "en" },
      ...(text === undefined ? {} : { text }),
      ...(text?.startsWith("/") ? { entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]?.length ?? 0 }] } : {}),
      ...extra,
    },
  } as Update;
}

const lowBalance = () =>
  Anthropic.APIError.generate(
    400,
    { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." } },
    "Your credit balance is too low to access the Anthropic API.",
    new Headers(),
  );

const photo = (caption?: string, extra: object = {}) => ({
  photo: [
    { file_id: "small", file_unique_id: "s", width: 90, height: 90, file_size: 1000 },
    { file_id: "large", file_unique_id: "l", width: 1280, height: 1280, file_size: 200_000 },
  ],
  ...(caption ? { caption } : {}),
  ...extra,
});
const doc = (name: string, mime: string, size = 1000, id = "doc") => ({ document: { file_id: id, file_unique_id: id, file_name: name, mime_type: mime, file_size: size } });
const priv = (id: number) => ({ id, type: "private" as const });

describe("document generation", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  const bash = (id: string, fileIds: string[]) => [
    { type: "server_tool_use", id, name: "bash_code_execution", input: { command: "python make.py" } },
    {
      type: "bash_code_execution_tool_result",
      tool_use_id: id,
      content: { type: "bash_code_execution_result", stdout: "", stderr: "", return_code: 0, content: fileIds.map((file_id) => ({ type: "bash_code_execution_output", file_id })) },
    },
  ];

  it("sends a generated file as a document after the answer, and keeps it for as long as the conversation exists", async () => {
    const content = [...bash("t1", ["file_gen1"]), { type: "text", text: "Your letter is attached." }];
    const { runtime, store, sent, calls, deleted, generated, outbox } = setup({ deltas: ["Your letter is attached."], content, container: { id: "container_9" } });
    generated.set("file_gen1", { filename: "letter.docx", size: 1234 });
    await runtime.handle(message(OWNER, "write a letter to my landlord", priv(OWNER), { message_thread_id: 4 }));

    const order = calls.map((call) => call.method).filter((method) => method === "sendRichMessage" || method === "sendDocument");
    expect(order).toEqual(["sendRichMessage", "sendDocument"]);
    const document = sent("sendDocument")[0];
    expect(document).toMatchObject({ chat_id: OWNER, message_thread_id: 4, caption: "Here is your file." });
    expect((document?.document as { filename?: string }).filename).toBe("letter.docx");
    expect(sent("sendChatAction").some((action) => action.action === "upload_document")).toBe(true);
    // The history refers to the file, so it stays until the conversation is deleted.
    expect(deleted).toEqual([]);

    // The container is kept, so the next message can revise the same document.
    const conversation = await store.getOrCreateConversation({ chatId: OWNER, threadId: 4 }, OWNER);
    expect(conversation.containerId).toBe("container_9");
    expect((await store.getMessages(conversation.id))[1]).toEqual({ role: "assistant", content });
    expect(await store.deleteConversation({ chatId: OWNER, threadId: 4 })).toEqual(["file_gen1"]);
  });

  it("goes on without a file the API no longer has, and stores the history that way", async () => {
    const gone = Anthropic.APIError.generate(404, { type: "error", error: { type: "not_found_error", message: "File not found: file_gen1" } }, "File not found: file_gen1", new Headers());
    const content = [...bash("t1", ["file_gen1"]), { type: "text", text: "Attached." }];
    const { runtime, store, requests, generated, outbox } = setup([{ deltas: ["Attached."], content }, { deltas: [], error: gone }, { deltas: ["Changed."] }]);
    generated.set("file_gen1", { filename: "slides.pptx", size: 10 });
    await runtime.handle(message(OWNER, "make slides"));
    await runtime.handle(message(OWNER, "add a slide"));
    expect(requests).toHaveLength(3);
    expect(JSON.stringify(requests[1]?.messages)).toContain("file_gen1");
    expect(JSON.stringify(requests[2]?.messages)).not.toContain("file_gen1");
    expect(outbox().at(-1)?.text).toBe("Changed.");
    const conversation = await store.getOrCreateConversation({ chatId: OWNER, threadId: 0 }, OWNER);
    const stored = await store.getMessages(conversation.id);
    expect(stored).toHaveLength(4);
    expect(JSON.stringify(stored)).not.toContain("file_gen1");
  });

  it("sends a file that was rewritten under the same name once, in its last version", async () => {
    const content = [...bash("t1", ["file_v1"]), ...bash("t2", ["file_v2", "file_other"]), { type: "text", text: "Done." }];
    const { runtime, sent, deleted, generated, outbox } = setup({ deltas: ["Done."], content });
    generated.set("file_v1", { filename: "report.pdf", size: 10 });
    generated.set("file_v2", { filename: "report.pdf", size: 20 });
    generated.set("file_other", { filename: "notes.docx", size: 5 });
    await runtime.handle(message(OWNER, "make a report"));
    expect(sent("sendDocument").map((d) => (d.document as { filename?: string }).filename)).toEqual(["report.pdf", "notes.docx"]);
    expect(deleted).toEqual([]);
  });

  it("tells the user when a generated file is too large for Telegram, and still keeps track of it", async () => {
    const { runtime, store, sent, generated, outbox } = setup({ deltas: ["Done."], content: [...bash("t1", ["file_big"]), { type: "text", text: "Done." }] });
    generated.set("file_big", { filename: "huge.pdf", size: 51 * 1024 * 1024 });
    await runtime.handle(message(OWNER, "make a huge file"));
    expect(sent("sendDocument")).toHaveLength(0);
    expect(outbox().map((m) => m.text)).toEqual(["Done.", "The file I created is over 50 MB, which is more than Telegram lets bots send."]);
    expect(await store.deleteConversation({ chatId: OWNER, threadId: 0 })).toEqual(["file_big"]);
  });

  it("does nothing extra for an answer without files", async () => {
    const { runtime, sent, deleted, outbox } = setup();
    await runtime.handle(message(OWNER, "hello"));
    expect(sent("sendDocument")).toHaveLength(0);
    expect(deleted).toEqual([]);
  });
});

describe("web search and uploads", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("offers web search, web fetch and code execution on every request, with today's date", async () => {
    const { runtime, requests, outbox } = setup();
    await runtime.handle(message(OWNER, "what's new?"));
    expect(requests[0]?.tools).toEqual([
      { type: "web_search_20260318", name: "web_search", max_uses: LIMITS.maxWebSearches },
      { type: "web_fetch_20260318", name: "web_fetch", max_uses: LIMITS.maxWebFetches, max_content_tokens: LIMITS.webFetchMaxTokens },
      { type: "code_execution_20260521", name: "code_execution" },
    ]);
    expect(JSON.stringify(requests[0]?.system)).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(JSON.stringify(requests[0]?.messages)).toMatch(/today's date is \d{4}-\d{2}-\d{2}/);
  });

  it("adds compact source links under an answer that cited the web, without storing them", async () => {
    const cite = (url: string) => ({ type: "web_search_result_location", url, title: "T", cited_text: "c", encrypted_index: "e" });
    const content = [
      { type: "server_tool_use", id: "s1", name: "web_search", input: { query: "q" } },
      { type: "web_search_tool_result", tool_use_id: "s1", content: [] },
      { type: "text", text: "Fact one. ", citations: [cite("https://www.example.com/a_(b)"), cite("https://news.example.org/x")] },
      { type: "text", text: "Fact two.", citations: [cite("https://www.example.com/a_(b)"), cite("javascript:alert(1)")] },
    ];
    const { runtime, store, sent, outbox } = setup({
      deltas: ["Fact one. ", "Fact two."],
      content,
      usage: { input_tokens: 1000, output_tokens: 500, server_tool_use: { web_search_requests: 2 } },
    });
    await runtime.handle(message(OWNER, "search please"));
    expect(outbox()[0]?.text).toBe(
      'Fact one. Fact two.\n\nSources: [example.com](https://www.example.com/a_%28b%29) · [news.example.org](https://news.example.org/x)',
    );
    const conversation = await store.getOrCreateConversation({ chatId: OWNER, threadId: 0 }, OWNER);
    expect((await store.getMessages(conversation.id))[1]).toEqual({ role: "assistant", content });
    // Tokens plus two searches at $0.01.
    expect(await store.monthSpend(OWNER, currentMonth())).toBeCloseTo(0.007 + 0.02, 9);
  });

  it("resumes an answer that paused during tool use and stores every part", async () => {
    const part1 = [{ type: "server_tool_use", id: "s1", name: "web_search", input: {} }];
    const part2 = [{ type: "text", text: "and the rest." }];
    const { runtime, store, sent, requests, outbox } = setup([
      { deltas: ["First part, "], content: part1, stopReason: "pause_turn" },
      { deltas: ["and the rest."], content: part2 },
    ]);
    await runtime.handle(message(OWNER, "long research"));
    expect(requests).toHaveLength(2);
    expect(plain(requests[1]?.messages)).toEqual([
      { role: "user", content: "long research" },
      { role: "assistant", content: part1 },
    ]);
    expect(outbox().map((m) => m.text)).toEqual(["First part, and the rest."]);
    const conversation = await store.getOrCreateConversation({ chatId: OWNER, threadId: 0 }, OWNER);
    expect(plain(await store.getMessages(conversation.id))).toEqual([
      { role: "user", content: "long research" },
      { role: "assistant", content: part1 },
      { role: "assistant", content: part2 },
    ]);
    // Both calls are billed.
    expect(await store.monthSpend(OWNER, currentMonth())).toBeCloseTo(0.014, 9);
  });

  it("answers without earlier thinking when the API no longer accepts it, and stores the history that way", async () => {
    const stale = Anthropic.APIError.generate(400, { type: "error", error: { type: "invalid_request_error", message: "thinking block is bound to a different conversation" } }, "bound to a different conversation", new Headers());
    const thought = [{ type: "thinking", thinking: "", signature: "sig" }, { type: "text", text: "one" }];
    const { runtime, store, requests, outbox } = setup([{ deltas: ["one"], content: thought }, { deltas: [], error: stale }, { deltas: ["two"] }, { deltas: ["three"] }]);
    await runtime.handle(message(OWNER, "first"));
    await runtime.handle(message(OWNER, "second"));
    expect(requests).toHaveLength(3);
    expect(JSON.stringify(requests[1]?.messages)).toContain('"thinking"');
    expect(JSON.stringify(requests[2]?.messages)).not.toContain('"thinking"');
    expect(outbox().map((m) => m.text)).toEqual(["one", "two"]);
    const conversation = await store.getOrCreateConversation({ chatId: OWNER, threadId: 0 }, OWNER);
    const stored = await store.getMessages(conversation.id);
    expect(stored).toHaveLength(4);
    expect(JSON.stringify(stored)).not.toContain('"thinking"');
    // The next message goes through at the first attempt.
    await runtime.handle(message(OWNER, "third"));
    expect(requests).toHaveLength(4);
    expect(outbox().at(-1)?.text).toBe("three");
  });

  it("reuses the code execution container, and starts a new one when it has expired", async () => {
    const expired = Anthropic.APIError.generate(400, { type: "error", error: { type: "invalid_request_error", message: "container not found or expired" } }, "container not found or expired", new Headers());
    const { runtime, store, requests, sent, outbox } = setup([
      { deltas: ["one"], container: { id: "container_1" } },
      { deltas: [], error: expired },
      { deltas: ["three"], container: { id: "container_2" } },
    ]);
    await runtime.handle(message(OWNER, "first"));
    const skills = [
      { type: "anthropic", skill_id: "docx", version: "latest" },
      { type: "anthropic", skill_id: "pdf", version: "latest" },
    ];
    expect(requests[0]?.container).toEqual({ skills });
    await runtime.handle(message(OWNER, "second"));
    expect(requests[1]?.container).toEqual({ id: "container_1", skills });
    expect(requests[2]?.container).toEqual({ skills });
    expect(outbox().map((m) => m.text)).toEqual(["one", "three"]);
    expect((await store.getOrCreateConversation({ chatId: OWNER, threadId: 0 }, OWNER)).containerId).toBe("container_2");
  });

  it("sends a photo as an image with its caption as the text", async () => {
    const { runtime, requests, uploads, downloads, outbox } = setup();
    await runtime.handle(message(OWNER, undefined, priv(OWNER), photo("What is this?")));
    expect(downloads).toEqual(["large"]);
    expect(uploads).toEqual([{ name: "photo.jpg", type: "image/jpeg", size: 3 }]);
    expect(plain(requests[0]?.messages)).toEqual([
      {
        role: "user",
        content: [
          { type: "image", source: { type: "file", file_id: "file_1" } },
          { type: "text", text: "What is this?" },
        ],
      },
    ]);
  });

  it("sends a PDF as a document, and other files into the code execution container", async () => {
    const { runtime, requests, outbox } = setup();
    await runtime.handle(message(OWNER, undefined, priv(OWNER), doc("report.pdf", "application/pdf")));
    expect(plain(requests[0]?.messages)).toEqual([{ role: "user", content: [{ type: "document", source: { type: "file", file_id: "file_1" } }] }]);

    await runtime.handle(message(OWNER, "/new"));
    await runtime.handle(message(OWNER, undefined, priv(OWNER), { ...doc("data.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"), caption: "Sum column B" }));
    expect(plain(requests[1]?.messages)).toEqual([
      {
        role: "user",
        content: [
          { type: "container_upload", file_id: "file_2" },
          { type: "text", text: "Attached file: data.xlsx" },
          { type: "text", text: "Sum column B" },
        ],
      },
    ]);
  });

  it("puts an image too large for the image limit into the container instead of rejecting it", async () => {
    const { runtime, requests, outbox } = setup();
    await runtime.handle(message(OWNER, undefined, priv(OWNER), doc("scan.png", "image/png", 8 * 1024 * 1024)));
    expect(JSON.stringify(requests[0]?.messages)).toContain("container_upload");
  });

  it("says clearly when a file is over Telegram's download limit, without downloading or calling the model", async () => {
    const { runtime, sent, requests, downloads, outbox } = setup();
    await runtime.handle(message(OWNER, undefined, priv(OWNER), doc("video.zip", "application/zip", 21 * 1024 * 1024)));
    expect(outbox().map((m) => m.text)).toEqual(["That file is too large. Telegram lets bots download files of up to 20 MB."]);
    expect(downloads).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });

  it("reports a failed download and an unsupported kind of message", async () => {
    const { runtime, sent, requests, outbox } = setup();
    await runtime.handle(message(OWNER, undefined, priv(OWNER), doc("x.pdf", "application/pdf", 10, "broken")));
    await runtime.handle(message(OWNER, undefined, priv(OWNER), { sticker: { file_id: "s", file_unique_id: "s", type: "regular", width: 1, height: 1, is_animated: false, is_video: false } }));
    expect(outbox().map((m) => m.text)).toEqual([
      "I couldn't read that file. Please try sending it again.",
      "I can read text, photos and files, but not this kind of message.",
    ]);
    expect(requests).toHaveLength(0);
  });

  it("deletes uploaded files from the Files API when the conversation is deleted", async () => {
    const { runtime, deleted, outbox } = setup();
    await runtime.handle(message(OWNER, undefined, priv(OWNER), photo("one")));
    await runtime.handle(message(OWNER, undefined, priv(OWNER), doc("a.pdf", "application/pdf")));
    expect(deleted).toEqual([]);
    await runtime.handle(press(OWNER, "fg:chat"));
    expect(deleted.sort()).toEqual(["file_1", "file_2"]);

    await runtime.handle(message(OWNER, undefined, priv(OWNER), photo("two")));
    await runtime.handle(press(OWNER, "fg:all_yes"));
    expect(deleted).toContain("file_3");
  });

  it("does not keep an upload when the user is over their cap", async () => {
    const { runtime, store, deleted, requests, outbox } = setup();
    await store.upsertUser({ telegramId: OWNER, name: "Owner", status: "allowed", lang: "en", capUsd: 0 });
    await runtime.handle(message(OWNER, undefined, priv(OWNER), photo("hi")));
    expect(requests).toHaveLength(0);
    expect(deleted).toEqual(["file_1"]);
  });

  it("answers an album of photos once, seeing all of them", async () => {
    const waitMs = LIMITS.albumWaitMs;
    LIMITS.albumWaitMs = 40;
    try {
      const { runtime, requests, sent, outbox } = setup();
      const album = { media_group_id: "g1" };
      await Promise.all([
        runtime.handle(message(OWNER, undefined, priv(OWNER), photo("Compare these", album))),
        new Promise((resolve) => setTimeout(resolve, 5)).then(() => runtime.handle(message(OWNER, undefined, priv(OWNER), photo(undefined, album)))),
      ]);
      expect(requests).toHaveLength(1);
      expect(outbox()).toHaveLength(1);
      const images = JSON.stringify(requests[0]?.messages).match(/"type":"image"/g) ?? [];
      expect(images).toHaveLength(2);
      expect(JSON.stringify(requests[0]?.messages)).toContain("Compare these");
    } finally {
      LIMITS.albumWaitMs = waitMs;
    }
  });

  it("reads a photo in a group only when the caption addresses the bot", async () => {
    const { runtime, requests, uploads, outbox } = setup();
    const group = { id: -500, type: "supergroup" as const };
    await runtime.handle(message(OWNER, undefined, group, photo("nice view")));
    expect(uploads).toHaveLength(0);
    await runtime.handle(message(OWNER, undefined, group, photo("@test_bot what is this?")));
    expect(JSON.stringify(requests[0]?.messages)).toContain('"text":"what is this?"');
  });
});

describe("spending, limits and bounded context", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("records the cost of every answer against the user and the month", async () => {
    const { runtime, store, requests, outbox } = setup();
    await runtime.handle(press(OWNER, "model:opus"));
    await runtime.handle(message(OWNER, "question"));
    // 1,000 input and 500 output tokens on Opus: $0.004 + $0.01
    expect(await store.monthSpend(OWNER, currentMonth())).toBeCloseTo(0.014, 9);
    expect(await store.usageByModel(currentMonth())).toEqual([{ model: "claude-opus-5-5", costUsd: expect.closeTo(0.014, 9) }]);
    expect(requests[0]).toMatchObject({
      context_management: { edits: [{ type: "compact_20260112", trigger: { type: "input_tokens", value: LIMITS.compactTriggerTokens } }] },
      betas: ["compact-2026-01-12", "server-side-fallback-2026-07-01"],
    });
  });

  it("stops answering at the cap without calling the model, until the cap is raised", async () => {
    const { runtime, store, sent, requests, outbox } = setup();
    await allowUser(store, FRIEND);
    await runtime.handle(message(OWNER, `/setcap ${FRIEND} 0.01`));
    await runtime.handle(message(FRIEND, "one")); // costs $0.007
    await runtime.handle(message(FRIEND, "two")); // $0.014 in total: over the cap now
    await runtime.handle(message(FRIEND, "three"));
    expect(requests).toHaveLength(2);
    expect(outbox().at(-1)).toMatchObject({ chat_id: FRIEND, text: "You have reached this month's limit of $0.01. It resets on the 1st." });

    // Other users are unaffected, and raising the cap lets the user back in.
    await runtime.handle(message(OWNER, "hello"));
    await runtime.handle(message(OWNER, `/setcap ${FRIEND} 5`));
    await runtime.handle(message(FRIEND, "four"));
    expect(requests).toHaveLength(4);
  });

  it("shows users their own spending, and the owner the totals", async () => {
    const { runtime, store, sent, outbox } = setup();
    await allowUser(store, FRIEND, "Friend");
    await runtime.handle(message(FRIEND, "question"));
    await runtime.handle(message(FRIEND, "/usage"));
    expect(outbox().at(-1)?.text).toBe("This month: $0.01 of $100.00 used, $99.99 left.");

    await runtime.handle(message(OWNER, "/usage"));
    const report = String(outbox().at(-1)?.text);
    expect(report).toContain("This month: $0.00 of $100.00 used, $100.00 left.");
    expect(report).toContain("Friend: $0.01");
    expect(report).toContain("claude-sonnet-5-5: $0.01");

    await runtime.handle(message(OWNER, "/users"));
    expect(JSON.stringify(outbox().at(-1)?.reply_markup)).toContain("Friend · $0.01");
  });

  it("rejects bad /setcap input and keeps it from other users", async () => {
    const { runtime, store, sent, outbox } = setup();
    await allowUser(store, FRIEND);
    await runtime.handle(message(FRIEND, `/setcap ${FRIEND} 1000`));
    expect((await store.getUser(FRIEND))?.capUsd).toBeUndefined();
    for (const bad of ["/setcap", `/setcap ${FRIEND}`, `/setcap ${FRIEND} lots`, `/setcap ${FRIEND} -5`]) await runtime.handle(message(OWNER, bad));
    expect(outbox().map((m) => m.text)).toEqual(Array(4).fill("Usage: /setcap <id> <usd>"));
    await runtime.handle(message(OWNER, "/setcap 9999 5"));
    expect(outbox().at(-1)?.text).toContain("not a known user");
  });

  it("tells users when credits run out and notifies the owner only once", async () => {
    const { runtime, store, sent, outbox } = setup({ deltas: [], error: lowBalance() });
    await allowUser(store, FRIEND);
    await runtime.handle(message(FRIEND, "one"));
    await runtime.handle(message(FRIEND, "two"));
    const messages = outbox();
    expect(messages.filter((m) => m.chat_id === FRIEND).map((m) => m.text)).toEqual(Array(2).fill("TestBot is out of credits for this month."));
    expect(messages.filter((m) => m.chat_id === OWNER)).toHaveLength(1);
    expect(messages.find((m) => m.chat_id === OWNER)?.text).toContain("out of API credits");
    expect(await store.monthSpend(FRIEND, currentMonth())).toBe(0);
  });

  it("shrinks the stored history to the summary when the API compacts the conversation", async () => {
    const compaction = { type: "compaction", content: "Summary of the earlier conversation." };
    const answer = { type: "text", text: "Answer after compaction" };
    const { runtime, store, requests, outbox } = setup({ deltas: ["Answer after compaction"], content: [compaction, answer] });
    const conversation = await store.getOrCreateConversation({ chatId: OWNER, threadId: 0 }, OWNER);
    await store.appendMessages(conversation.id, [
      { role: "user", content: "old question" },
      { role: "assistant", content: "old answer" },
    ]);

    await runtime.handle(message(OWNER, "new question"));
    expect((requests[0]?.messages as unknown[]).length).toBe(3);
    expect(plain(await store.getMessages(conversation.id))).toEqual([{ role: "assistant", content: [compaction, answer] }]);

    // The next request starts from the summary instead of the full history.
    await runtime.handle(message(OWNER, "follow-up"));
    expect(plain(requests[1]?.messages)).toEqual([
      { role: "assistant", content: [compaction, answer] },
      { role: "user", content: "follow-up" },
    ]);
  });

  it("keeps the full history when compaction produced no summary", async () => {
    const answer = { type: "text", text: "Answer" };
    const { runtime, store, outbox } = setup({ deltas: ["Answer"], content: [{ type: "compaction", content: null }, answer] });
    await runtime.handle(message(OWNER, "question"));
    const conversation = await store.getOrCreateConversation({ chatId: OWNER, threadId: 0 }, OWNER);
    expect(plain(await store.getMessages(conversation.id))).toEqual([
      { role: "user", content: "question" },
      { role: "assistant", content: [answer] },
    ]);
  });

  it("stops when the user presses Stop, keeps the partial answer and still bills the call", async () => {
    const pollMs = LIMITS.stopPollMs;
    LIMITS.stopPollMs = 10;
    try {
      const { runtime, store, sent, outbox } = setup({ deltas: ["Partial answer"], hang: true });
      const running = runtime.handle(message(OWNER, "write a book", { id: OWNER, type: "private" }, { message_thread_id: 3 }));
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(sent("sendMessageDraft")[0]).toMatchObject({ can_stop: true });
      await runtime.handle({ update_id: ++updateId, stopped_message_generation: { chat: { id: OWNER, type: "private", first_name: "O" }, message_thread_id: 3, draft_id: 1 } } as Update);
      await running;

      expect(outbox().map((m) => m.text)).toEqual(["Partial answer"]);
      // Only the input was reported before the cut: 1,000 tokens on Sonnet.
      expect(await store.monthSpend(OWNER, currentMonth())).toBeCloseTo(0.00201, 5);
      // The lock is released, so the next message is answered.
      expect(await store.acquireLock(`${OWNER}:3`, 60)).toBe(true);
    } finally {
      LIMITS.stopPollMs = pollMs;
    }
  });

  it("ignores a Stop from someone who is not allowed", async () => {
    const { runtime, store, outbox } = setup();
    await store.acquireLock(`${FRIEND}:0`, 60);
    await runtime.handle({ update_id: ++updateId, stopped_message_generation: { chat: { id: FRIEND, type: "private", first_name: "X" }, draft_id: 1 } } as Update);
    expect(await store.isStopRequested(`${FRIEND}:0`)).toBe(false);
  });

  it("asks the user to resend when another instance is still answering", async () => {
    const waitMs = LIMITS.lockWaitMs;
    LIMITS.lockWaitMs = 0;
    try {
      const { runtime, store, sent, requests, outbox } = setup();
      await store.acquireLock(`${OWNER}:0`, 60);
      await runtime.handle(message(OWNER, "second message"));
      expect(requests).toHaveLength(0);
      expect(outbox().map((m) => m.text)).toEqual(["I'm still answering your previous message. Please send this again when it's done."]);
    } finally {
      LIMITS.lockWaitMs = waitMs;
    }
  });

  it("broadcasts to allowed users only, and only for the owner", async () => {
    const { runtime, store, sent, outbox } = setup();
    await allowUser(store, FRIEND);
    await allowUser(store, 3000);
    await store.upsertUser({ telegramId: 4000, name: "Pending", status: "pending", lang: "en" });
    await runtime.handle(message(FRIEND, "/broadcast hi all"));
    expect(outbox()).toHaveLength(0);

    await runtime.handle(message(OWNER, "/broadcast Maintenance tonight"));
    const messages = outbox();
    expect(messages.filter((m) => m.text === "Maintenance tonight").map((m) => m.chat_id)).toEqual([FRIEND, 3000]);
    expect(messages.at(-1)).toMatchObject({ chat_id: OWNER, text: "Sent to 2 of 2 users." });
  });

  it("sends the owner at most a few access requests an hour", async () => {
    const { runtime, store, outbox } = setup();
    for (let id = 9001; id <= 9008; id++) await runtime.handle(message(id, "hi"));
    const toOwner = outbox().filter((m) => m.chat_id === OWNER).map((m) => String(m.text));
    expect(toOwner.filter((text) => text.startsWith("Access request"))).toHaveLength(LIMITS.accessRequestsPerHour);
    expect(toOwner.filter((text) => text.startsWith("More people asked"))).toHaveLength(1);
    // Everyone still got the one reply and waits in the people menu.
    expect(outbox().filter((m) => m.text === "This is a private bot.")).toHaveLength(8);
    expect((await store.getUser(9008))?.status).toBe("pending");
  });

  it("runs owner commands only in the owner's private chat", async () => {
    const { runtime, store, outbox } = setup();
    const group = { id: -500, type: "supergroup" as const };
    await runtime.handle(message(OWNER, "/adduser 3000 Sam", group));
    await runtime.handle(message(OWNER, "/broadcast hi", group));
    expect(await store.getUser(3000)).toBeNull();
    expect(outbox()).toHaveLength(0);
  });

  it("ignores a model button that names something other than a model", async () => {
    const { runtime, store, sent } = setup();
    const before = (await store.getOrCreateConversation({ chatId: OWNER, threadId: 0 }, OWNER)).model;
    await runtime.handle(press(OWNER, "model:constructor"));
    await runtime.handle(press(OWNER, "model:toString"));
    expect(sent("editMessageText")).toHaveLength(0);
    expect((await store.getOrCreateConversation({ chatId: OWNER, threadId: 0 }, OWNER)).model).toBe(before);
  });

  it("puts a broadcast in its own topic, where the model knows about it", async () => {
    const { runtime, store, sent, outbox, requests } = setup();
    await allowUser(store, FRIEND);
    await runtime.handle(message(OWNER, "/broadcast Maintenance tonight at nine, expect an hour of downtime"));
    expect(sent("createForumTopic")).toEqual([{ chat_id: FRIEND, name: "Maintenance tonight at nine, expect an…" }]);
    expect(outbox().find((m) => m.chat_id === FRIEND)?.message_thread_id).toBe(77);

    await runtime.handle(message(FRIEND, "what is this about?", priv(FRIEND), { message_thread_id: 77 }));
    const history = requests[0]?.messages as { role: string; content: unknown }[];
    expect(history.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(JSON.stringify(history[0]?.content)).toContain("the owner of this bot sent the next message");
    expect(JSON.stringify(history[1]?.content)).toContain("Maintenance tonight at nine");

    // Another chat of the same person does not get it.
    await runtime.handle(message(FRIEND, "hello", priv(FRIEND), { message_thread_id: 5 }));
    expect((requests[1]?.messages as unknown[]).length).toBe(1);
  });
});

describe("bot", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("gives a stranger one neutral reply and notifies the owner once", async () => {
    const { runtime, sent, requests, store, outbox } = setup();
    await runtime.handle(message(FRIEND, "hi"));
    await runtime.handle(message(FRIEND, "hello??"));

    const messages = outbox();
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ chat_id: FRIEND, text: "This is a private bot." });
    expect(messages[1]).toMatchObject({ chat_id: OWNER });
    expect(messages[1]?.text).toContain(`ID: ${FRIEND}`);
    expect(JSON.stringify(messages[1]?.reply_markup)).toContain(`allow:${FRIEND}`);
    expect(requests).toHaveLength(0);
    expect((await store.getUser(FRIEND))?.status).toBe("pending");
  });

  it("asks the owner once when a stranger's first messages arrive together", async () => {
    const { runtime, sent, outbox } = setup();
    await Promise.all([runtime.handle(message(FRIEND, "hi")), runtime.handle(message(FRIEND, "anyone there?"))]);
    expect(outbox().filter((m) => m.chat_id === OWNER)).toHaveLength(1);
    expect(outbox().filter((m) => m.chat_id === FRIEND)).toHaveLength(1);
  });

  it("stays silent on Telegram's service messages, such as a new topic", async () => {
    const { runtime, sent, requests, outbox } = setup();
    await runtime.handle(message(OWNER, undefined, undefined, { message_thread_id: 7, forum_topic_created: { name: "Hi", icon_color: 7322096 } }));
    await runtime.handle(message(FRIEND, undefined, undefined, { pinned_message: { message_id: 1 } }));
    expect(outbox()).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });

  it("ignores strangers in groups entirely", async () => {
    const { runtime, calls, requests, outbox } = setup();
    await runtime.handle(message(FRIEND, "@test_bot hi", { id: -500, type: "supergroup" }));
    expect(calls.filter((call) => call.method !== "getMe")).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });

  it("lets only the owner press Allow", async () => {
    const { runtime, store, sent, outbox } = setup();
    await runtime.handle(message(FRIEND, "hi"));
    const press = (fromId: number): Update =>
      ({
        update_id: ++updateId,
        callback_query: {
          id: "cb",
          chat_instance: "x",
          from: { id: fromId, is_bot: false, first_name: "X" },
          data: `allow:${FRIEND}`,
          message: { message_id: 1, date: 0, chat: { id: OWNER, type: "private", first_name: "O" } },
        },
      }) as Update;

    await runtime.handle(press(FRIEND));
    expect((await store.getUser(FRIEND))?.status).toBe("pending");

    await runtime.handle(press(OWNER));
    expect((await store.getUser(FRIEND))?.status).toBe("allowed");
    expect(outbox().at(-1)).toMatchObject({ chat_id: FRIEND, text: "You now have access. Send a message to start." });
  });

  it("answers an allowed user with a live draft, a formatted message and stored history", async () => {
    const { runtime, store, sent, requests, outbox } = setup();
    await allowUser(store, FRIEND);
    await runtime.handle(message(FRIEND, "first question", { id: FRIEND, type: "private" }, { message_thread_id: 7 }));

    expect(sent("sendMessageDraft")[0]).toMatchObject({ chat_id: FRIEND, message_thread_id: 7 });
    expect(outbox()).toEqual([
      expect.objectContaining({ chat_id: FRIEND, message_thread_id: 7, text: "Hello **there**" }),
    ]);
    expect({ ...requests[0], messages: plain(requests[0]?.messages) }).toMatchObject({ model: "claude-sonnet-5-5", messages: [{ role: "user", content: "first question" }] });

    // Same topic: history is replayed. Another topic: a separate conversation.
    await runtime.handle(message(FRIEND, "second", { id: FRIEND, type: "private" }, { message_thread_id: 7 }));
    expect((requests[1]?.messages as unknown[]).length).toBe(3);
    await runtime.handle(message(FRIEND, "elsewhere", { id: FRIEND, type: "private" }, { message_thread_id: 8 }));
    expect((requests[2]?.messages as unknown[]).length).toBe(1);
  });

  it("tells the model who it is talking with, outside the cached prompt", async () => {
    const { runtime, store, requests, outbox } = setup();
    await allowUser(store, FRIEND, "Sam");
    await runtime.handle(message(FRIEND, "hi"));
    await runtime.handle(message(OWNER, "hi"));
    const system = (index: number) => (requests[index]?.system as { text: string; cache_control?: object }[]) ?? [];
    expect(system(0)[1]?.text).toContain("You are talking with Sam.");
    expect(system(0)[1]?.cache_control).toBeUndefined();
    expect(system(0)[0]?.text).not.toContain("Sam");
    // The owner is not on the list, so the name comes from their Telegram profile.
    expect(system(1)[1]?.text).toMatch(/You are talking with \S+/);
    expect(system(1)[0]?.text).toBe(system(0)[0]?.text);
  });

  it("sends the answer as formatted text when Telegram rejects the rich message", async () => {
    const { runtime, calls, outbox } = setup();
    runtime.bot.api.config.use(async (prev, method, payload, signal) => {
      if (method === "sendRichMessage") return { ok: false, error_code: 400, description: "Bad Request: RICH_MESSAGE_MARKDOWN_INVALID" } as never;
      return prev(method, payload, signal);
    });
    await runtime.handle(message(OWNER, "hi"));
    expect(calls.filter((call) => call.method === "sendRichMessage")).toHaveLength(0);
    expect(outbox()).toEqual([expect.objectContaining({ chat_id: OWNER, text: "Hello <b>there</b>", parse_mode: "HTML" })]);
  });

  it("remembers the model per conversation and starts fresh on /new", async () => {
    const { runtime, sent, requests, outbox } = setup();
    await runtime.handle(press(OWNER, "model:opus"));
    await runtime.handle(message(OWNER, "question"));
    expect(requests[0]?.model).toBe("claude-opus-5-5");
    expect(requests[0]).toHaveProperty("fallbacks", "default");

    await runtime.handle(message(OWNER, "/new"));
    await runtime.handle(message(OWNER, "again"));
    expect({ ...requests[1], messages: plain(requests[1]?.messages) }).toMatchObject({ model: "claude-sonnet-5-5", messages: [{ role: "user", content: "again" }] });
    expect(outbox().map((m) => m.text)).toContain("Started a new conversation.");
  });

  it("answers in groups only when addressed, without drafts", async () => {
    const { runtime, sent, requests, outbox } = setup();
    const group = { id: -500, type: "supergroup" as const };
    await runtime.handle(message(OWNER, "just chatting", group));
    expect(requests).toHaveLength(0);

    await runtime.handle(message(OWNER, "@test_bot what is 2+2?", group));
    expect({ ...requests[0], messages: plain(requests[0]?.messages) }).toMatchObject({ messages: [{ role: "user", content: "what is 2+2?" }] });
    expect(sent("sendMessageDraft")).toHaveLength(0);
    expect(sent("sendChatAction")[0]).toMatchObject({ chat_id: -500, action: "typing" });
    expect(outbox()).toHaveLength(1);
  });

  it("keeps owner commands from other users", async () => {
    const { runtime, store, sent, outbox } = setup();
    await allowUser(store, FRIEND);
    await runtime.handle(message(FRIEND, "/adduser 3000 Mallory"));
    expect(await store.getUser(3000)).toBeNull();
    expect(outbox()).toHaveLength(0);

    await runtime.handle(message(OWNER, "/adduser 3000 Friend"));
    expect((await store.getUser(3000))?.status).toBe("allowed");
    await runtime.handle(message(OWNER, "/removeuser 3000"));
    expect((await store.getUser(3000))?.status).toBe("removed");
  });

  it("stops at the deadline, sends what exists and asks the user to split the request", async () => {
    const { runtime, sent, outbox } = setup({ deltas: ["Partial answer"], hang: true });
    await runtime.handle(message(OWNER, "write a book"), Date.now() + 50);
    const texts = outbox().map((m) => m.text);
    expect(texts).toEqual(["Partial answer", "That request took too long, so I stopped here. Please split it into smaller parts."]);
  });

  it("starts a second attempt in fast mode when the first runs out of time", async () => {
    const { runtime, store, requests, outbox } = setup([{ deltas: ["Partial answer"], hang: true }, { deltas: ["Full answer"], usage: { input_tokens: 1000, output_tokens: 500, speed: "fast" } }]);
    await runtime.handle(press(OWNER, "model:opus"));
    const update = message(OWNER, "write a long file");
    let retries = 0;
    await runtime.handle(update, Date.now() + 50, { retryFast: async () => ++retries > 0 });
    expect(retries).toBe(1);
    expect(requests[0]?.speed).toBeUndefined();
    // The first attempt sends only the notice, and stores nothing.
    expect(outbox().map((m) => m.text)).toEqual(["This is taking longer than usual. I'm trying once more at a higher speed."]);
    const conversation = await store.getOrCreateConversation({ chatId: OWNER, threadId: 0 }, OWNER);
    expect(await store.getMessages(conversation.id)).toHaveLength(0);

    // The second attempt is the same update again, marked as fast.
    await runtime.handle(update, undefined, { fast: true });
    expect(requests[1]?.speed).toBe("fast");
    expect(outbox().at(-1)?.text).toBe("Full answer");
    expect(await store.getMessages(conversation.id)).toHaveLength(2);
    // 1000 input and 500 output tokens on Opus at twice the normal rates, plus the cut-off first attempt.
    expect(await store.monthSpend(OWNER, currentMonth())).toBeCloseTo(2 * (0.004 + 0.01) + 0.00402, 9);
  });

  it("gives up with the usual message when the second attempt also runs out of time, or cannot be started", async () => {
    const second = setup({ deltas: [], hang: true });
    await second.runtime.handle(press(OWNER, "model:opus"));
    await second.runtime.handle(message(OWNER, "x"), Date.now() + 50, { fast: true });
    expect(second.requests[0]?.speed).toBe("fast");
    expect(second.outbox().map((m) => m.text)).toEqual(["That request took too long, so I stopped here. Please split it into smaller parts."]);

    const unstarted = setup({ deltas: [], hang: true });
    await unstarted.runtime.handle(press(OWNER, "model:opus"));
    await unstarted.runtime.handle(message(OWNER, "x"), Date.now() + 50, { retryFast: async () => false });
    expect(unstarted.outbox().map((m) => m.text)).toEqual(["That request took too long, so I stopped here. Please split it into smaller parts."]);
  });

  it("goes on at normal speed when fast mode is not available", async () => {
    const limited = Anthropic.APIError.generate(429, { type: "error", error: { type: "rate_limit_error", message: "fast mode rate limit" } }, "fast mode rate limit", new Headers());
    const { runtime, requests, outbox } = setup([{ deltas: [], error: limited }, { deltas: ["Answer"] }]);
    await runtime.handle(press(OWNER, "model:opus"));
    await runtime.handle(message(OWNER, "x"), undefined, { fast: true });
    expect(requests.map((r) => r.speed)).toEqual(["fast", undefined]);
    expect(outbox().map((m) => m.text)).toEqual(["Answer"]);
  });

  it("does not try a second time on a model without fast mode", async () => {
    const { runtime, outbox } = setup({ deltas: [], hang: true });
    let retries = 0;
    await runtime.handle(message(OWNER, "x"), Date.now() + 50, { retryFast: async () => ++retries > 0 });
    expect(retries).toBe(0);
    expect(outbox().map((m) => m.text)).toEqual(["That request took too long, so I stopped here. Please split it into smaller parts."]);
  });

  it("logs what the reply consisted of when it runs out of time, without its content", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    const events = [
      { type: "content_block_start", index: 0, content_block: { type: "thinking" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "server_tool_use", name: "bash_code_execution" } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"command":"secret"' } },
    ];
    const { runtime } = setup({ deltas: [], hang: true, events });
    await runtime.handle(message(OWNER, "x"), Date.now() + 50);
    const line = lines.find((l) => l.includes("model_timeout")) ?? "";
    expect(JSON.parse(line)).toMatchObject({ blocks: "thinking,server_tool_use", writing: "server_tool_use", tool_input_chars: 19 });
    expect(line).not.toContain("secret");
  });

  it("tells the user when a request is refused", async () => {
    const refused = setup({ deltas: [], stopReason: "refusal" });
    await refused.runtime.handle(message(OWNER, "x"));
    expect(refused.outbox().map((m) => m.text)).toEqual(["I can't help with that request."]);
  });

  it("recognises an exhausted credit balance, rate limits and outages", () => {
    const apiError = (status: number, message: string) =>
      Anthropic.APIError.generate(status, { type: "error", error: { type: "x", message } }, message, new Headers());
    const lowBalance = "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.";
    expect(classifyError(apiError(400, lowBalance))).toBe("credits");
    expect(classifyError(apiError(429, "rate limited"))).toBe("busy");
    expect(classifyError(apiError(529, "overloaded"))).toBe("busy");
    expect(classifyError(apiError(400, "bad request"))).toBe("error");
    expect(classifyError(new Error("boom"))).toBe("error");
  });
});

const press = (fromId: number, data: string, chat: { id: number; type: "private" | "supergroup" } = priv(fromId), extra: object = {}): Update =>
  ({
    update_id: ++updateId,
    callback_query: {
      id: "cb",
      chat_instance: "x",
      from: { id: fromId, is_bot: false, first_name: "X" },
      data,
      message: { message_id: 1, date: 0, chat: chat.type === "private" ? { ...chat, first_name: "X" } : { ...chat, title: "G" }, ...extra },
    },
  }) as Update;

const buttons = (markup: unknown): Array<{ text: string; callback_data?: string }> =>
  ((markup as { inline_keyboard?: Array<Array<{ text: string; callback_data?: string }>> } | undefined)?.inline_keyboard ?? []).flat();

describe("people menu", () => {
  beforeEach(() => vi.spyOn(console, "log").mockImplementation(() => {}));
  afterEach(() => vi.restoreAllMocks());

  it("lists people as buttons and opens a card with what can be done", async () => {
    const { runtime, store, sent, outbox } = setup();
    await allowUser(store, FRIEND, "Friend");
    await runtime.handle(message(OWNER, "/users"));
    const list = buttons(outbox().at(-1)?.reply_markup);
    expect(list.map((b) => b.text)).toEqual(["You · $0.00", "Friend · $0.00", "➕ Add person"]);

    await runtime.handle(press(OWNER, `adm:u:${FRIEND}`));
    const card = sent("editMessageText").at(-1);
    expect(card?.text).toContain("Friend");
    expect(card?.text).toContain("This month: $0.00 of $100.00");
    expect(buttons(card?.reply_markup).map((b) => b.text)).toEqual(["✏️ Rename", "💰 Monthly cap", "🗑 Remove", "« All people"]);
  });

  it("renames someone through a reply to the bot's question", async () => {
    const { runtime, store, outbox } = setup();
    await allowUser(store, FRIEND, "Ex");
    await runtime.handle(press(OWNER, `adm:rn:${FRIEND}`));
    const question = outbox().at(-1);
    expect(question?.reply_markup).toMatchObject({ force_reply: true });

    const reply = message(OWNER, "  Robin  ", priv(OWNER), {
      reply_to_message: { message_id: 5, date: 0, chat: priv(OWNER), from: { id: BOT_ID, is_bot: true, first_name: "TestBot" }, text: question?.text },
    });
    await runtime.handle(reply);
    expect((await store.getUser(FRIEND))?.name).toBe("Robin");
    expect(outbox().at(-1)?.text).toContain("Robin");
  });

  it("sets a cap from a preset or a typed amount, also for the owner", async () => {
    const { runtime, store, outbox } = setup();
    await allowUser(store, FRIEND);
    await runtime.handle(press(OWNER, `adm:cs:${FRIEND}:25`));
    expect((await store.getUser(FRIEND))?.capUsd).toBe(25);

    await runtime.handle(press(OWNER, `adm:co:${OWNER}`));
    const reply = message(OWNER, "$12,5", priv(OWNER), {
      reply_to_message: { message_id: 5, date: 0, chat: priv(OWNER), from: { id: BOT_ID, is_bot: true, first_name: "TestBot" }, text: outbox().at(-1)?.text },
    });
    await runtime.handle(reply);
    expect((await store.getUser(OWNER))?.capUsd).toBe(12.5);
  });

  it("removes someone only after confirming", async () => {
    const { runtime, store, sent } = setup();
    await allowUser(store, FRIEND);
    await runtime.handle(press(OWNER, `adm:rm:${FRIEND}`));
    expect((await store.getUser(FRIEND))?.status).toBe("allowed");
    expect(buttons(sent("editMessageText").at(-1)?.reply_markup).map((b) => b.text)).toEqual(["Yes, remove", "Cancel"]);
    await runtime.handle(press(OWNER, `adm:ry:${FRIEND}`));
    expect((await store.getUser(FRIEND))?.status).toBe("removed");
  });

  it("adds people chosen in Telegram's contact picker, with their names", async () => {
    const { runtime, store, outbox } = setup();
    await runtime.handle(press(OWNER, "adm:add"));
    expect(JSON.stringify(outbox().at(-1)?.reply_markup)).toContain("request_users");

    const shared = message(OWNER, undefined, priv(OWNER), {
      users_shared: { request_id: 1, users: [{ user_id: 3000, first_name: "New", last_name: "Person", username: "newp" }] },
    });
    await runtime.handle(shared);
    expect(await store.getUser(3000)).toMatchObject({ name: "New Person", status: "allowed", username: "newp" });
    expect(outbox().map((m) => m.text)).toContain("Added: New Person.");
  });

  it("ignores menu buttons pressed by anyone but the owner", async () => {
    const { runtime, store } = setup();
    await allowUser(store, FRIEND);
    await runtime.handle(press(FRIEND, `adm:ry:${FRIEND}`));
    await runtime.handle(press(FRIEND, `adm:cs:${FRIEND}:1000`));
    expect(await store.getUser(FRIEND)).toMatchObject({ status: "allowed" });
    expect((await store.getUser(FRIEND))?.capUsd).toBeUndefined();
  });
});

describe("model buttons", () => {
  beforeEach(() => vi.spyOn(console, "log").mockImplementation(() => {}));
  afterEach(() => vi.restoreAllMocks());

  it("shows the models as buttons and switches the conversation when one is pressed", async () => {
    const { runtime, store, outbox, sent } = setup();
    await runtime.handle(message(OWNER, "/model", priv(OWNER), { message_thread_id: 4 }));
    expect(buttons(outbox().at(-1)?.reply_markup).map((b) => b.callback_data)).toEqual(["model:sonnet", "model:opus", "model:haiku"]);

    await runtime.handle(press(OWNER, "model:haiku", priv(OWNER), { message_thread_id: 4 }));
    const conversation = await store.getOrCreateConversation({ chatId: OWNER, threadId: 4 }, OWNER);
    expect(conversation.model).toBe("haiku");
    expect(buttons(sent("editMessageText").at(-1)?.reply_markup).find((b) => b.text.startsWith("✓"))?.callback_data).toBe("model:haiku");
  });

  it("does not let a stranger switch models", async () => {
    const { runtime, store } = setup();
    await runtime.handle(press(FRIEND, "model:haiku"));
    const conversation = await store.getOrCreateConversation({ chatId: FRIEND, threadId: 0 }, FRIEND);
    expect(conversation.model).toBe("sonnet");
  });
});

describe("memory", () => {
  beforeEach(() => vi.spyOn(console, "log").mockImplementation(() => {}));
  afterEach(() => vi.restoreAllMocks());

  const fromBot = (text: string | undefined) => ({
    reply_to_message: { message_id: 5, date: 0, chat: priv(OWNER), from: { id: BOT_ID, is_bot: true, first_name: "TestBot" }, text },
  });

  it("shows an empty note with a button that asks the person about themselves", async () => {
    const { runtime, outbox } = setup();
    await runtime.handle(message(OWNER, "/memory"));
    expect(outbox().at(-1)?.text).toContain("I don't know anything about you yet");
    expect(buttons(outbox().at(-1)?.reply_markup).map((b) => b.callback_data)).toEqual(["mem:ask"]);

    await runtime.handle(press(OWNER, "mem:ask"));
    expect(outbox().at(-1)).toMatchObject({ reply_markup: { force_reply: true } });
    expect(outbox().at(-1)?.text).toMatch(/^Tell me about yourself/);
  });

  it("turns an answer into a short note with a small model, and stores it only on Save", async () => {
    const { runtime, store, outbox, requests, sent } = setup({ deltas: ["Lives in Berlin.\nStudies medicine."] });
    await runtime.handle(press(OWNER, "mem:ask"));
    const question = String(outbox().at(-1)?.text);
    await runtime.handle(message(OWNER, "so um I live in Berlin and study medicine, it's raining today", priv(OWNER), fromBot(question)));

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ model: "claude-haiku-5-5" });
    expect(JSON.stringify(requests[0]?.messages)).toContain("<current_note>\\n(empty)");
    const proposal = outbox().at(-1);
    expect(proposal?.text).toBe("Here's what I'd remember:\n\nLives in Berlin.\nStudies medicine.");
    expect(await store.getMemory(OWNER)).toBeNull();
    expect(await store.monthSpend(OWNER, currentMonth())).toBeGreaterThan(0);

    await runtime.handle(press(OWNER, "mem:save", priv(OWNER), { text: proposal?.text }));
    expect(await store.getMemory(OWNER)).toBe("Lives in Berlin.\nStudies medicine.");
    expect(sent("editMessageText").at(-1)?.text).toMatch(/^Saved\./);
  });

  it("takes the next message as the answer even when it is not a reply, as in a new topic", async () => {
    const { runtime, outbox, requests } = setup({ deltas: ["Lives in Berlin."] });
    await runtime.handle(press(OWNER, "mem:ask"));
    await runtime.handle(message(OWNER, "I live in Berlin", priv(OWNER), { message_thread_id: 99 }));
    expect(requests[0]).toMatchObject({ model: "claude-haiku-5-5" });
    expect(outbox().at(-1)).toMatchObject({ text: "Here's what I'd remember:\n\nLives in Berlin.", message_thread_id: 99 });

    // Only the one answer: the next message is an ordinary chat message again.
    await runtime.handle(message(OWNER, "what's the weather?"));
    expect(requests[1]?.model).not.toBe("claude-haiku-5-5");
  });

  it("stops waiting for the answer when a command comes instead", async () => {
    const { runtime, requests } = setup();
    await runtime.handle(press(OWNER, "mem:ask"));
    await runtime.handle(message(OWNER, "/usage"));
    await runtime.handle(message(OWNER, "hello"));
    expect(requests.map((r) => r.model)).not.toContain("claude-haiku-5-5");
  });

  it("merges /remember into the existing note, and says so when there is nothing to add", async () => {
    const { runtime, store, outbox, requests } = setup([{ deltas: ["NOTHING_TO_ADD"] }]);
    await store.setMemory(OWNER, "Lives in Berlin.");
    await runtime.handle(message(OWNER, "/remember it's sunny"));
    expect(JSON.stringify(requests[0]?.messages)).toContain("Lives in Berlin.");
    expect(outbox().at(-1)?.text).toBe("I didn't find anything new to remember there.");
    expect(await store.getMemory(OWNER)).toBe("Lives in Berlin.");
  });

  it("saves a hand-edited note as written, and clears only after confirming", async () => {
    const { runtime, store, outbox, sent } = setup();
    await runtime.handle(press(OWNER, "mem:edit"));
    await runtime.handle(message(OWNER, "  Prefers short answers.  ", priv(OWNER), fromBot(String(outbox().at(-1)?.text))));
    expect(await store.getMemory(OWNER)).toBe("Prefers short answers.");

    await runtime.handle(press(OWNER, "mem:clear"));
    expect(await store.getMemory(OWNER)).toBe("Prefers short answers.");
    expect(buttons(sent("editMessageText").at(-1)?.reply_markup).map((b) => b.callback_data)).toEqual(["mem:clear_yes", "mem:card"]);
    await runtime.handle(press(OWNER, "mem:clear_yes"));
    expect(await store.getMemory(OWNER)).toBeNull();
  });

  it("gives the note to the model in private chats only, after the cached prompt", async () => {
    const { runtime, store, requests } = setup();
    await allowUser(store, FRIEND);
    await store.setMemory(FRIEND, "Lives in Berlin.");
    await runtime.handle(message(FRIEND, "weather?"));
    const system = requests[0]?.system as Array<{ text: string; cache_control?: unknown }>;
    expect(system).toHaveLength(3);
    expect(system[0]?.cache_control).toBeDefined();
    expect(system[1]?.text).toContain("Lives in Berlin.");

    await runtime.handle(message(FRIEND, "@test_bot weather?", { id: -500, type: "supergroup" }));
    expect(JSON.stringify(requests[1]?.system)).not.toContain("Lives in Berlin.");
  });

  it("ignores memory buttons outside the person's own private chat", async () => {
    const { runtime, store, outbox } = setup();
    await allowUser(store, FRIEND);
    await store.setMemory(FRIEND, "Lives in Berlin.");
    await runtime.handle(press(FRIEND, "mem:clear_yes", { id: -500, type: "supergroup" }));
    await runtime.handle(press(FRIEND, "mem:save", priv(OWNER), { text: "Header\n\nInjected" }));
    expect(await store.getMemory(FRIEND)).toBe("Lives in Berlin.");
    expect(await store.getMemory(OWNER)).toBeNull();

    expect(outbox()).toHaveLength(0);
  });

  it("/forget offers this chat, all chats and memory, and asks before the last two", async () => {
    const { runtime, store, outbox, sent } = setup();
    const edits = () => sent("editMessageText");
    await allowUser(store, FRIEND);
    await store.setMemory(FRIEND, "Lives in Berlin.");
    await runtime.handle(message(FRIEND, "hello"));

    await runtime.handle(message(FRIEND, "/forget"));
    expect(outbox().at(-1)?.text).toBe("What should I forget?");
    expect(buttons(outbox().at(-1)?.reply_markup).map((b) => b.callback_data)).toEqual(["fg:chat", "fg:all", "fg:mem"]);

    // All chats asks first, then leaves the note alone.
    await runtime.handle(press(FRIEND, "fg:all"));
    expect(edits().at(-1)?.text).toBe("Delete all your conversations? What I remember about you stays.");
    await runtime.handle(press(FRIEND, "fg:cancel"));
    expect(edits().at(-1)?.text).toBe("Nothing was deleted.");
    await runtime.handle(press(FRIEND, "fg:all_yes"));
    expect(edits().at(-1)?.text).toBe("All your conversations have been deleted.");
    expect(await store.getMemory(FRIEND)).toBe("Lives in Berlin.");

    // Memory asks with the same confirm as the memory card.
    await runtime.handle(press(FRIEND, "fg:mem"));
    expect(buttons(edits().at(-1)?.reply_markup).map((b) => b.callback_data)).toEqual(["mem:clear_yes", "fg:cancel"]);
    expect(await store.getMemory(FRIEND)).toBe("Lives in Berlin.");
    await runtime.handle(press(FRIEND, "mem:clear_yes"));
    expect(await store.getMemory(FRIEND)).toBeNull();
    await runtime.handle(press(FRIEND, "fg:mem"));
    expect(edits().at(-1)?.text).toBe("I don't remember anything about you, so there is nothing to clear.");
  });

  it("/forget deletes the private chat's topics in Telegram too", async () => {
    const { runtime, sent, outbox } = setup();
    await runtime.handle(message(OWNER, "one", priv(OWNER), { message_thread_id: 7 }));
    await runtime.handle(message(OWNER, "two", priv(OWNER), { message_thread_id: 9 }));
    await runtime.handle(message(OWNER, "main", priv(OWNER)));

    // This chat, pressed inside topic 5: the topic goes, and with it the message, so no edit.
    await runtime.handle(press(OWNER, "fg:chat", priv(OWNER), { message_thread_id: 5 }));
    expect(sent("deleteForumTopic")).toEqual([{ chat_id: OWNER, message_thread_id: 5 }]);
    expect(sent("editMessageText")).toHaveLength(0);

    // All chats, pressed inside topic 7: both topics go, and the answer moves to the main chat.
    await runtime.handle(press(OWNER, "fg:all_yes", priv(OWNER), { message_thread_id: 7 }));
    expect(sent("deleteForumTopic").slice(1).map((c) => c.message_thread_id).sort()).toEqual([7, 9]);
    expect(outbox().at(-1)).toMatchObject({ chat_id: OWNER, text: "All your conversations have been deleted." });
    expect(outbox().at(-1)?.message_thread_id).toBeUndefined();
  });

  it("/forget in a group has no memory button, and strangers' presses do nothing", async () => {
    const { runtime, store, outbox, sent } = setup();
    const GROUP = { id: -500, type: "supergroup" as const };
    await allowUser(store, FRIEND);
    await store.setMemory(FRIEND, "Lives in Berlin.");
    await runtime.handle(message(FRIEND, "/forget", GROUP));
    expect(buttons(outbox().at(-1)?.reply_markup).map((b) => b.callback_data)).toEqual(["fg:chat", "fg:all"]);
    await runtime.handle(press(FRIEND, "fg:mem", GROUP));
    expect(await store.getMemory(FRIEND)).toBe("Lives in Berlin.");
    await runtime.handle(press(3000, "fg:all_yes", GROUP));
    expect(sent("editMessageText")).toHaveLength(0);
  });
});

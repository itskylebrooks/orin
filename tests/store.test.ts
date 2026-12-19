import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_MODEL } from "../src/config/models.js";
import { SqlStore } from "../src/core/sql-store.js";
import { MemoryStore, type Store } from "../src/core/store.js";
import { createDatabase } from "./helpers/pg.js";

let db: PGlite;
let sql: SqlStore;

beforeAll(async () => {
  const created = await createDatabase();
  db = created.db;
  sql = new SqlStore(created.rpc);
});
afterAll(() => db.close());

// The same behaviour is required of the in-memory store and the Postgres one.
// IDs differ per implementation so the shared database needs no reset.
describe.each([
  ["MemoryStore", () => new MemoryStore() as Store, 0],
  ["SqlStore on Postgres", () => sql as Store, 500_000],
])("%s", (_name, make, base) => {
  let store: Store;
  beforeAll(() => {
    store = make();
  });
  const key = { chatId: base + 1, threadId: 7 };

  it("stores and updates users", async () => {
    expect(await store.getUser(base + 1)).toBeNull();
    await store.upsertUser({ telegramId: base + 1, name: "Test User", username: "tester", status: "pending", lang: "ru" });
    expect(await store.getUser(base + 1)).toEqual({ telegramId: base + 1, name: "Test User", username: "tester", status: "pending", lang: "ru", capUsd: undefined });
    await store.upsertUser({ telegramId: base + 1, name: "Test User", status: "allowed", lang: "ru", capUsd: 12.5 });
    expect(await store.getUser(base + 1)).toMatchObject({ status: "allowed", capUsd: 12.5 });
    expect((await store.listUsers()).some((user) => user.telegramId === base + 1)).toBe(true);
  });

  it("accepts an update once", async () => {
    expect(await store.claimUpdate(base + 1)).toBe(true);
    expect(await store.claimUpdate(base + 1)).toBe(false);
    const racing = await Promise.all(Array.from({ length: 5 }, () => store.claimUpdate(base + 2)));
    expect(racing.filter(Boolean)).toHaveLength(1);
  });

  it("keeps one conversation per chat and thread, with its model and ordered messages", async () => {
    const first = await store.getOrCreateConversation(key, base + 1);
    expect(first).toMatchObject({ ...key, userId: base + 1, model: DEFAULT_MODEL });
    expect((await store.getOrCreateConversation(key, base + 2)).id).toBe(first.id);
    expect((await store.getOrCreateConversation({ ...key, threadId: 8 }, base + 1)).id).not.toBe(first.id);

    await store.setModel(first.id, "opus");
    expect((await store.getOrCreateConversation(key, base + 1)).model).toBe("opus");

    const blocks = [{ type: "text" as const, text: "Привет <b> & 'quotes'" }];
    await store.appendMessages(first.id, [
      { role: "user", content: "one" },
      { role: "assistant", content: blocks },
    ]);
    await store.appendMessages(first.id, [{ role: "user", content: "two" }]);
    expect(await store.getMessages(first.id)).toEqual([
      { role: "user", content: "one" },
      { role: "assistant", content: blocks },
      { role: "user", content: "two" },
    ]);
  });

  it("replaces history after compaction", async () => {
    const conversation = await store.getOrCreateConversation(key, base + 1);
    await store.replaceMessages(conversation.id, [{ role: "assistant", content: [{ type: "compaction", content: "summary" }] }]);
    expect(await store.getMessages(conversation.id)).toEqual([{ role: "assistant", content: [{ type: "compaction", content: "summary" }] }]);
  });

  it("deletes one conversation, or all of a user's, with their messages", async () => {
    const conversation = await store.getOrCreateConversation(key, base + 1);
    await store.addFiles(conversation.id, [`file_a${base}`, `file_b${base}`]);
    expect((await store.deleteConversation(key)).sort()).toEqual([`file_a${base}`, `file_b${base}`]);
    expect(await store.deleteConversation(key)).toEqual([]);
    expect(await store.getMessages(conversation.id)).toEqual([]);
    // Files uploaded for a conversation that is gone are not tracked.
    await store.addFiles(conversation.id, [`file_late${base}`]);
    // An answer that finishes after /forget must not bring the conversation back.
    await store.appendMessages(conversation.id, [{ role: "user", content: "late" }]);
    expect(await store.getMessages(conversation.id)).toEqual([]);
    expect((await store.getOrCreateConversation(key, base + 1)).id).not.toBe(conversation.id);

    const again = await store.getOrCreateConversation(key, base + 1);
    await store.addFiles(again.id, [`file_c${base}`]);
    // A topic of the user's own private chat is returned, so the bot can delete it in Telegram.
    await store.getOrCreateConversation({ chatId: base + 1, threadId: 4 }, base + 1);
    await store.getOrCreateConversation({ chatId: base + 9, threadId: 0 }, base + 3);
    const all = await store.deleteConversationsOfUser(base + 1);
    expect(all.fileIds).toEqual([`file_c${base}`]);
    // Topics 7 and 4 of the user's own chat; other tests may have left more of theirs.
    expect(all.topics).toEqual(expect.arrayContaining([7, 4]));
    expect(all.topics).toHaveLength(all.count);
    expect(await store.deleteConversationsOfUser(base + 1)).toEqual({ count: 0, fileIds: [], topics: [] });
    expect(await store.deleteConversationsOfUser(base + 3)).toEqual({ count: 1, fileIds: [], topics: [] });
  });

  it("remembers the code execution container of a conversation", async () => {
    const container = { chatId: base + 20, threadId: 0 };
    const conversation = await store.getOrCreateConversation(container, base + 1);
    expect(conversation.containerId).toBeUndefined();
    await store.setContainer(conversation.id, "container_1");
    expect((await store.getOrCreateConversation(container, base + 1)).containerId).toBe("container_1");
    await store.setContainer(conversation.id, null);
    expect((await store.getOrCreateConversation(container, base + 1)).containerId).toBeUndefined();
  });

  it("adds up spending per user, per month and per model", async () => {
    const record = { inputTokens: 1, outputTokens: 2, cacheWriteTokens: 3, cacheReadTokens: 4, webSearches: 0 };
    const month = `m${base}`; // unique per implementation
    await store.recordUsage({ ...record, userId: base + 1, month, model: "claude-sonnet-5-5", costUsd: 0.25 });
    await store.recordUsage({ ...record, userId: base + 1, month, model: "claude-opus-5-5", costUsd: 1.5 });
    await store.recordUsage({ ...record, userId: base + 2, month, model: "claude-sonnet-5-5", costUsd: 0.000123 });
    await store.recordUsage({ ...record, userId: base + 1, month: "other", model: "claude-sonnet-5-5", costUsd: 99 });

    expect(await store.monthSpend(base + 1, month)).toBeCloseTo(1.75, 6);
    expect(await store.monthSpend(base + 2, month)).toBeCloseTo(0.000123, 6);
    expect(await store.monthSpend(base + 3, month)).toBe(0);
    expect((await store.usageByUser(month)).map((row) => row.userId)).toEqual([base + 1, base + 2]);
    const byModel = await store.usageByModel(month);
    expect(byModel.map((row) => row.model)).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
    expect(byModel[1]?.costUsd).toBeCloseTo(0.250123, 6);
  });

  it("locks a conversation for one job at a time and carries the stop flag", async () => {
    const lock = `lock-${base}`;
    expect(await store.requestStop(lock)).toBe(false);
    expect(await store.acquireLock(lock, 60)).toBe(true);
    expect(await store.acquireLock(lock, 60)).toBe(false);
    expect(await store.isStopRequested(lock)).toBe(false);
    expect(await store.requestStop(lock)).toBe(true);
    expect(await store.isStopRequested(lock)).toBe(true);
    await store.releaseLock(lock);
    // A new job starts without the previous job's stop flag.
    expect(await store.acquireLock(lock, 60)).toBe(true);
    expect(await store.isStopRequested(lock)).toBe(false);
    await store.releaseLock(lock);
  });

  it("saves, replaces and deletes a person's memory note", async () => {
    const id = base + 77;
    expect(await store.getMemory(id)).toBeNull();
    await store.setMemory(id, "Lives in Berlin.");
    await store.setMemory(id, "Lives in Berlin.\nStudies medicine.");
    expect(await store.getMemory(id)).toBe("Lives in Berlin.\nStudies medicine.");
    await store.setMemory(id, null);
    expect(await store.getMemory(id)).toBeNull();
  });

  it("waits for one reply of a kind, and forgets it once taken", async () => {
    const id = base + 78;
    expect(await store.takePending(id)).toBeNull();
    await store.setPending(id, "memory_question", 600);
    await store.setPending(id, "memory_edit_prompt", 600);
    expect(await store.takePending(id)).toBe("memory_edit_prompt");
    expect(await store.takePending(id)).toBeNull();
  });

  it("allows a notice once per interval", async () => {
    expect(await store.claimNotice(`notice-${base}`, 3600)).toBe(true);
    expect(await store.claimNotice(`notice-${base}`, 3600)).toBe(false);
    expect(await store.claimNotice(`other-${base}`, 3600)).toBe(true);
  });
});

describe("Postgres specifics", () => {
  it("takes over a lock whose job died", async () => {
    expect(await sql.acquireLock("dead", 60)).toBe(true);
    await db.exec("update public.locks set expires_at = now() - interval '1 second', stop_requested = true where key = 'dead'");
    expect(await sql.requestStop("dead")).toBe(false);
    expect(await sql.acquireLock("dead", 60)).toBe(true);
    expect(await sql.isStopRequested("dead")).toBe(false);
  });

  it("repeats a notice after the interval and prunes expired rows", async () => {
    await sql.claimNotice("old", 3600);
    await db.exec("update public.notices set sent_at = now() - interval '2 hours' where key = 'old'");
    expect(await sql.claimNotice("old", 3600)).toBe(true);

    await sql.claimUpdate(900_001);
    await sql.claimUpdate(900_002);
    await db.exec("update public.processed_updates set created_at = now() - interval '2 days' where update_id = 900001");
    await db.exec("update public.locks set expires_at = now() - interval '1 second' where key = 'dead'");
    await sql.prune();
    expect(await sql.claimUpdate(900_001)).toBe(true);
    expect(await sql.claimUpdate(900_002)).toBe(false);
    expect((await db.query("select 1 from public.locks where key = 'dead'")).rows).toHaveLength(0);
  });

  it("has row level security on every table and lets the public roles do nothing", async () => {
    await db.exec("reset role");
    const tables = await db.query<{ relname: string; relrowsecurity: boolean }>(
      "select relname, relrowsecurity from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r'",
    );
    expect(tables.rows.length).toBe(10);
    expect(tables.rows.filter((table) => !table.relrowsecurity)).toEqual([]);
    expect((await db.query("select 1 from pg_policies where schemaname = 'public'")).rows).toHaveLength(0);

    for (const role of ["anon", "authenticated"]) {
      await db.exec(`set role ${role}`);
      await expect(db.query("select * from public.users")).rejects.toThrow(/permission denied/);
      await expect(db.query("select * from public.messages")).rejects.toThrow(/permission denied/);
      await expect(db.query("select * from public.files")).rejects.toThrow(/permission denied/);
      await expect(db.query("select public.delete_conversation(1, 0)")).rejects.toThrow(/permission denied/);
      await expect(db.query("insert into public.users (telegram_id, name, status) values (1, 'x', 'allowed')")).rejects.toThrow(/permission denied/);
      await expect(db.query("select public.list_users()")).rejects.toThrow(/permission denied/);
      await expect(db.query("select * from public.memories")).rejects.toThrow(/permission denied/);
      await expect(db.query("select * from public.pending_inputs")).rejects.toThrow(/permission denied/);
      await expect(db.query("select public.take_pending(1)")).rejects.toThrow(/permission denied/);
      await expect(db.query("select public.get_memory(1)")).rejects.toThrow(/permission denied/);
      await expect(db.query("select public.set_memory(1, 'x')")).rejects.toThrow(/permission denied/);
      await expect(db.query("select public.upsert_user(1, 'x', null, 'allowed', 'en', null)")).rejects.toThrow(/permission denied/);
      await db.exec("reset role");
    }
    await db.exec("set role service_role");
  });
});

import { LIMITS } from "../config/limits.js";
import { DEFAULT_MODEL, isModelKey, type ModelKey } from "../config/models.js";
import type { Lang } from "./i18n.js";
import type { Conversation, ConversationKey, Store, StoredMessage, UsageRecord, UserRecord, UserStatus } from "./store.js";

/**
 * Calls one of the SQL functions in supabase/migrations by name with named
 * arguments and returns its JSON result. Supabase's client does this in
 * production; the tests do it against an in-process Postgres.
 */
export type Rpc = (fn: string, args: Record<string, unknown>) => Promise<unknown>;

interface UserRow {
  telegram_id: number;
  name: string;
  username: string | null;
  status: UserStatus;
  lang: string;
  cap_usd: number | null;
}

interface ConversationRow {
  id: string;
  chat_id: number;
  thread_id: number;
  user_id: number;
  model: string;
  container_id: string | null;
}

const toUser = (row: UserRow): UserRecord => ({
  telegramId: Number(row.telegram_id),
  name: row.name,
  username: row.username ?? undefined,
  status: row.status,
  lang: (row.lang === "ru" ? "ru" : "en") satisfies Lang,
  capUsd: row.cap_usd === null ? undefined : Number(row.cap_usd),
});

/** The production store: Postgres, reached only through the migration's functions. */
export class SqlStore implements Store {
  constructor(private readonly rpc: Rpc) {}

  async getUser(telegramId: number) {
    const row = (await this.rpc("get_user", { p_telegram_id: telegramId })) as UserRow | null;
    return row ? toUser(row) : null;
  }

  async upsertUser(user: UserRecord) {
    await this.rpc("upsert_user", {
      p_telegram_id: user.telegramId,
      p_name: user.name,
      p_username: user.username ?? null,
      p_status: user.status,
      p_lang: user.lang,
      p_cap_usd: user.capUsd ?? null,
    });
  }

  async listUsers() {
    return ((await this.rpc("list_users", {})) as UserRow[]).map(toUser);
  }

  async claimUpdate(updateId: number) {
    return (await this.rpc("claim_update", { p_update_id: updateId })) === true;
  }

  async getOrCreateConversation(key: ConversationKey, userId: number): Promise<Conversation> {
    const row = (await this.rpc("get_or_create_conversation", {
      p_chat_id: key.chatId,
      p_thread_id: key.threadId,
      p_user_id: userId,
      p_model: DEFAULT_MODEL,
    })) as ConversationRow;
    return {
      id: row.id,
      chatId: Number(row.chat_id),
      threadId: Number(row.thread_id),
      userId: Number(row.user_id),
      model: isModelKey(row.model) ? row.model : DEFAULT_MODEL,
      containerId: row.container_id ?? undefined,
    };
  }

  async setModel(conversationId: string, model: ModelKey) {
    await this.rpc("set_model", { p_conversation_id: conversationId, p_model: model });
  }

  async getMessages(conversationId: string) {
    return (await this.rpc("get_messages", { p_conversation_id: conversationId })) as StoredMessage[];
  }

  async appendMessages(conversationId: string, messages: StoredMessage[]) {
    if (messages.length) await this.rpc("append_messages", { p_conversation_id: conversationId, p_messages: messages });
  }

  async replaceMessages(conversationId: string, messages: StoredMessage[]) {
    await this.rpc("replace_messages", { p_conversation_id: conversationId, p_messages: messages });
  }

  async setContainer(conversationId: string, containerId: string | null) {
    await this.rpc("set_container", { p_conversation_id: conversationId, p_container_id: containerId });
  }

  async addFiles(conversationId: string, fileIds: string[]) {
    if (fileIds.length) await this.rpc("add_files", { p_conversation_id: conversationId, p_file_ids: fileIds });
  }

  async deleteConversation(key: ConversationKey) {
    return ((await this.rpc("delete_conversation", { p_chat_id: key.chatId, p_thread_id: key.threadId })) ?? []) as string[];
  }

  async deleteConversationsOfUser(userId: number) {
    const result = (await this.rpc("delete_conversations_of_user", { p_user_id: userId })) as { count: number; file_ids: string[]; topics?: number[] };
    return { count: Number(result.count), fileIds: result.file_ids, topics: (result.topics ?? []).map(Number) };
  }

  async getMemory(telegramId: number) {
    const note = await this.rpc("get_memory", { p_telegram_id: telegramId });
    return typeof note === "string" ? note : null;
  }

  async setMemory(telegramId: number, note: string | null) {
    if (note === null) await this.rpc("delete_memory", { p_telegram_id: telegramId });
    else await this.rpc("set_memory", { p_telegram_id: telegramId, p_note: note });
  }

  async setPending(telegramId: number, kind: string, ttlSeconds: number) {
    await this.rpc("set_pending", { p_telegram_id: telegramId, p_kind: kind, p_ttl_seconds: ttlSeconds });
  }

  async takePending(telegramId: number) {
    const kind = await this.rpc("take_pending", { p_telegram_id: telegramId });
    return typeof kind === "string" ? kind : null;
  }

  async recordUsage(record: UsageRecord) {
    await this.rpc("record_usage", {
      p_user_id: record.userId,
      p_month: record.month,
      p_model: record.model,
      p_input_tokens: record.inputTokens,
      p_output_tokens: record.outputTokens,
      p_cache_write_tokens: record.cacheWriteTokens,
      p_cache_read_tokens: record.cacheReadTokens,
      p_web_searches: record.webSearches,
      p_cost_usd: Number(record.costUsd.toFixed(6)),
    });
  }

  async monthSpend(userId: number, month: string) {
    return Number(await this.rpc("month_spend", { p_user_id: userId, p_month: month }));
  }

  async usageByUser(month: string) {
    const rows = (await this.rpc("usage_by_user", { p_month: month })) as Array<{ user_id: number; cost_usd: number }>;
    return rows.map((row) => ({ userId: Number(row.user_id), costUsd: Number(row.cost_usd) }));
  }

  async usageByModel(month: string) {
    const rows = (await this.rpc("usage_by_model", { p_month: month })) as Array<{ model: string; cost_usd: number }>;
    return rows.map((row) => ({ model: row.model, costUsd: Number(row.cost_usd) }));
  }

  async acquireLock(key: string, ttlSeconds: number) {
    return (await this.rpc("acquire_lock", { p_key: key, p_ttl_seconds: ttlSeconds })) === true;
  }

  async releaseLock(key: string) {
    await this.rpc("release_lock", { p_key: key });
  }

  async requestStop(key: string) {
    return (await this.rpc("request_stop", { p_key: key })) === true;
  }

  async isStopRequested(key: string) {
    return (await this.rpc("stop_requested", { p_key: key })) === true;
  }

  async claimNotice(key: string, minIntervalSeconds: number) {
    return (await this.rpc("claim_notice", { p_key: key, p_min_interval_seconds: minIntervalSeconds })) === true;
  }

  async prune() {
    await this.rpc("prune", { p_update_ttl_seconds: Math.round(LIMITS.dedupTtlMs / 1000) });
  }
}

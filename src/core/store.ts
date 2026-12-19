import type Anthropic from "@anthropic-ai/sdk";
import { randomUUID } from "node:crypto";
import { LIMITS } from "../config/limits.js";
import { DEFAULT_MODEL, type ModelKey } from "../config/models.js";
import type { Lang } from "./i18n.js";

export type UserStatus = "pending" | "allowed" | "removed";

export interface UserRecord {
  telegramId: number;
  name: string;
  username?: string;
  status: UserStatus;
  /** Language for fixed bot messages sent outside a chat turn ("ru" or "en"). */
  lang: Lang;
  /** Monthly cap in USD; unset means the default cap. */
  capUsd?: number;
}

/** A conversation is one topic thread, or the whole chat when it has no threads. */
export interface ConversationKey {
  chatId: number;
  threadId: number;
}

export interface Conversation extends ConversationKey {
  id: string;
  userId: number;
  model: ModelKey;
  /** The code execution container to reuse, once a turn has created one. */
  containerId?: string;
}

export type StoredMessage = Anthropic.Beta.BetaMessageParam;

/** One model call's token counts and cost. Never holds message content. */
export interface UsageRecord {
  userId: number;
  /** "YYYY-MM" in the configured time zone. */
  month: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  webSearches: number;
  costUsd: number;
}

/** Everything that must survive between calls. Implemented in memory here and by Supabase in production. */
export interface Store {
  getUser(telegramId: number): Promise<UserRecord | null>;
  upsertUser(user: UserRecord): Promise<void>;
  listUsers(): Promise<UserRecord[]>;

  /** Records an update ID. Returns false if it was already seen (a Telegram retry). */
  claimUpdate(updateId: number): Promise<boolean>;

  getOrCreateConversation(key: ConversationKey, userId: number): Promise<Conversation>;
  setModel(conversationId: string, model: ModelKey): Promise<void>;
  getMessages(conversationId: string): Promise<StoredMessage[]>;
  appendMessages(conversationId: string, messages: StoredMessage[]): Promise<void>;
  /** Swaps the stored history for a shorter one, after the API compacted it. */
  replaceMessages(conversationId: string, messages: StoredMessage[]): Promise<void>;
  setContainer(conversationId: string, containerId: string | null): Promise<void>;
  /** Remembers Files API uploads so they are deleted with the conversation. */
  addFiles(conversationId: string, fileIds: string[]): Promise<void>;
  /** /new and /forget: deletes the conversation and its messages. Returns its uploaded file IDs. */
  deleteConversation(key: ConversationKey): Promise<string[]>;
  /** /forgetchats: deletes every conversation the user started. */
  /** Also returns the topic IDs of the user's private chat, so the bot can delete those topics. */
  deleteConversationsOfUser(userId: number): Promise<{ count: number; fileIds: string[]; topics: number[] }>;

  /** The note a person saved with /memory, or null. */
  getMemory(telegramId: number): Promise<string | null>;
  /** Saves the note, or deletes it when `note` is null. */
  setMemory(telegramId: number, note: string | null): Promise<void>;

  /** Remembers that the bot is waiting for a reply of this kind from the person. */
  setPending(telegramId: number, kind: string, ttlSeconds: number): Promise<void>;
  /** Returns what the bot was waiting for and forgets it; null if nothing or expired. */
  takePending(telegramId: number): Promise<string | null>;

  recordUsage(record: UsageRecord): Promise<void>;
  monthSpend(userId: number, month: string): Promise<number>;
  usageByUser(month: string): Promise<Array<{ userId: number; costUsd: number }>>;
  usageByModel(month: string): Promise<Array<{ model: string; costUsd: number }>>;

  /** Takes the lock unless another job holds it. An unreleased lock expires after `ttlSeconds`. */
  acquireLock(key: string, ttlSeconds: number): Promise<boolean>;
  releaseLock(key: string): Promise<void>;
  /** Marks the job holding the lock as stopped by the user. False if nothing is running. */
  requestStop(key: string): Promise<boolean>;
  isStopRequested(key: string): Promise<boolean>;

  /** True if no notice with this key was sent in the last `minIntervalSeconds`; records this one. */
  claimNotice(key: string, minIntervalSeconds: number): Promise<boolean>;
  /** Deletes expired update IDs and locks. */
  prune(): Promise<void>;
}

export const conversationKeyString = (key: ConversationKey): string => `${key.chatId}:${key.threadId}`;

interface MemoryConversation extends Conversation {
  messages: StoredMessage[];
  fileIds: string[];
}

/** For tests and local development. State is lost on restart. */
export class MemoryStore implements Store {
  private users = new Map<number, UserRecord>();
  private updates = new Map<number, number>();
  private conversations = new Map<string, MemoryConversation>();
  private usage: UsageRecord[] = [];
  private locks = new Map<string, { expiresAt: number; stop: boolean }>();
  private notices = new Map<string, number>();
  private memories = new Map<number, string>();
  private pending = new Map<number, { kind: string; expiresAt: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  async getUser(telegramId: number) {
    return this.users.get(telegramId) ?? null;
  }

  async upsertUser(user: UserRecord) {
    this.users.set(user.telegramId, { ...user });
  }

  async listUsers() {
    return [...this.users.values()];
  }

  async claimUpdate(updateId: number) {
    const now = this.now();
    for (const [id, seenAt] of this.updates) if (now - seenAt > LIMITS.dedupTtlMs) this.updates.delete(id);
    if (this.updates.has(updateId)) return false;
    this.updates.set(updateId, now);
    return true;
  }

  private active(key: ConversationKey): MemoryConversation | undefined {
    for (const conversation of this.conversations.values()) {
      if (conversation.chatId === key.chatId && conversation.threadId === key.threadId) return conversation;
    }
    return undefined;
  }

  async getOrCreateConversation(key: ConversationKey, userId: number) {
    const existing = this.active(key);
    if (existing) return existing;
    const created: MemoryConversation = { id: randomUUID(), ...key, userId, model: DEFAULT_MODEL, messages: [], fileIds: [] };
    this.conversations.set(created.id, created);
    return created;
  }

  async setModel(conversationId: string, model: ModelKey) {
    const conversation = this.conversations.get(conversationId);
    if (conversation) conversation.model = model;
  }

  async getMessages(conversationId: string) {
    return [...(this.conversations.get(conversationId)?.messages ?? [])];
  }

  async appendMessages(conversationId: string, messages: StoredMessage[]) {
    this.conversations.get(conversationId)?.messages.push(...messages);
  }

  async replaceMessages(conversationId: string, messages: StoredMessage[]) {
    const conversation = this.conversations.get(conversationId);
    if (conversation) conversation.messages = [...messages];
  }

  async setContainer(conversationId: string, containerId: string | null) {
    const conversation = this.conversations.get(conversationId);
    if (conversation) conversation.containerId = containerId ?? undefined;
  }

  async addFiles(conversationId: string, fileIds: string[]) {
    this.conversations.get(conversationId)?.fileIds.push(...fileIds);
  }

  async deleteConversation(key: ConversationKey) {
    const conversation = this.active(key);
    if (!conversation) return [];
    this.conversations.delete(conversation.id);
    return conversation.fileIds;
  }

  async getMemory(telegramId: number) {
    return this.memories.get(telegramId) ?? null;
  }

  async setMemory(telegramId: number, note: string | null) {
    if (note === null) this.memories.delete(telegramId);
    else this.memories.set(telegramId, note);
  }

  async setPending(telegramId: number, kind: string, ttlSeconds: number) {
    this.pending.set(telegramId, { kind, expiresAt: this.now() + ttlSeconds * 1000 });
  }

  async takePending(telegramId: number) {
    const entry = this.pending.get(telegramId);
    this.pending.delete(telegramId);
    return entry && entry.expiresAt >= this.now() ? entry.kind : null;
  }

  async deleteConversationsOfUser(userId: number) {
    const result = { count: 0, fileIds: [] as string[], topics: [] as number[] };
    for (const [id, conversation] of this.conversations) {
      if (conversation.userId !== userId) continue;
      this.conversations.delete(id);
      result.count++;
      result.fileIds.push(...conversation.fileIds);
      if (conversation.chatId === userId && conversation.threadId !== 0) result.topics.push(conversation.threadId);
    }
    return result;
  }

  async recordUsage(record: UsageRecord) {
    this.usage.push({ ...record });
  }

  async monthSpend(userId: number, month: string) {
    return this.usage.filter((u) => u.userId === userId && u.month === month).reduce((sum, u) => sum + u.costUsd, 0);
  }

  private totals<K extends "userId" | "model">(month: string, by: K): Array<[UsageRecord[K], number]> {
    const totals = new Map<UsageRecord[K], number>();
    for (const u of this.usage) if (u.month === month) totals.set(u[by], (totals.get(u[by]) ?? 0) + u.costUsd);
    return [...totals].sort((a, b) => b[1] - a[1]);
  }

  async usageByUser(month: string) {
    return this.totals(month, "userId").map(([userId, costUsd]) => ({ userId, costUsd }));
  }

  async usageByModel(month: string) {
    return this.totals(month, "model").map(([model, costUsd]) => ({ model, costUsd }));
  }

  async acquireLock(key: string, ttlSeconds: number) {
    const held = this.locks.get(key);
    if (held && held.expiresAt >= this.now()) return false;
    this.locks.set(key, { expiresAt: this.now() + ttlSeconds * 1000, stop: false });
    return true;
  }

  async releaseLock(key: string) {
    this.locks.delete(key);
  }

  async requestStop(key: string) {
    const held = this.locks.get(key);
    if (!held || held.expiresAt < this.now()) return false;
    held.stop = true;
    return true;
  }

  async isStopRequested(key: string) {
    return this.locks.get(key)?.stop ?? false;
  }

  async claimNotice(key: string, minIntervalSeconds: number) {
    const last = this.notices.get(key);
    if (last !== undefined && this.now() - last <= minIntervalSeconds * 1000) return false;
    this.notices.set(key, this.now());
    return true;
  }

  async prune() {
    const now = this.now();
    for (const [id, seenAt] of this.updates) if (now - seenAt > LIMITS.dedupTtlMs) this.updates.delete(id);
    for (const [key, lock] of this.locks) if (lock.expiresAt < now) this.locks.delete(key);
  }
}

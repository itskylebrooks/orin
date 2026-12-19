import { langOf } from "./i18n.js";
import type { Store, UserRecord } from "./store.js";

export interface Sender {
  id: number;
  first_name: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

export const displayName = (sender: Sender): string => [sender.first_name, sender.last_name].filter(Boolean).join(" ");

/** The owner is always allowed; everyone else must be on the allowlist. */
export async function isAllowed(store: Store, ownerId: number, userId: number): Promise<boolean> {
  if (userId === ownerId) return true;
  return (await store.getUser(userId))?.status === "allowed";
}

/**
 * Records a stranger's first contact. Returns true only the first time, which
 * is the one time they get a reply and the owner gets a notification.
 */
export async function registerFirstContact(store: Store, sender: Sender): Promise<boolean> {
  if (await store.getUser(sender.id)) return false;
  await store.upsertUser({ telegramId: sender.id, name: displayName(sender), username: sender.username, status: "pending", lang: langOf(sender.language_code) });
  return true;
}

export async function allowUser(store: Store, telegramId: number, name?: string): Promise<UserRecord> {
  const existing = await store.getUser(telegramId);
  const user: UserRecord = { telegramId, name: name || existing?.name || String(telegramId), username: existing?.username, status: "allowed", lang: existing?.lang ?? "en" };
  await store.upsertUser(user);
  return user;
}

/** Returns false if the user was not on the allowlist. */
export async function removeUser(store: Store, telegramId: number): Promise<boolean> {
  const existing = await store.getUser(telegramId);
  if (!existing || existing.status !== "allowed") return false;
  await store.upsertUser({ ...existing, status: "removed" });
  return true;
}

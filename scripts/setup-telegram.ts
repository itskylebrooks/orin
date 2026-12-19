import { Api } from "grammy";
import type { BotCommand } from "grammy/types";
import { ALLOWED_UPDATES } from "../src/config/limits.js";

// Registers the webhook, the command lists and the bot settings.
// Run with `npm run setup:telegram` after deploying.

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}

const api = new Api(required("TELEGRAM_BOT_TOKEN"));
const ownerId = Number(required("OWNER_TELEGRAM_ID"));
const url = `${required("PUBLIC_URL").replace(/\/+$/, "")}/api/telegram`;

const userCommands: BotCommand[] = [
  { command: "new", description: "Start a fresh conversation" },
  { command: "model", description: "Show or switch the model" },
  { command: "memory", description: "What I remember about you" },
  { command: "remember", description: "Add something to my memory of you" },
  { command: "usage", description: "Your spending this month" },
  { command: "forget", description: "Delete this chat, all chats or memory" },
  { command: "help", description: "Show help" },
];

const userCommandsRu: BotCommand[] = [
  { command: "new", description: "Начать новый разговор" },
  { command: "model", description: "Показать или сменить модель" },
  { command: "memory", description: "Что я о вас помню" },
  { command: "remember", description: "Добавить что-то в память" },
  { command: "usage", description: "Ваши расходы за этот месяц" },
  { command: "forget", description: "Удалить этот чат, все чаты или память" },
  { command: "help", description: "Справка" },
];

const ownerCommands: BotCommand[] = [
  ...userCommands,
  { command: "users", description: "People: add, rename, caps, remove" },
  { command: "adduser", description: "Allow a user: /adduser <id> [name]" },
  { command: "removeuser", description: "Remove a user: /removeuser <id>" },
  { command: "setcap", description: "Set a monthly cap: /setcap <id> <usd>" },
  { command: "broadcast", description: "Message all users: /broadcast <text>" },
];

await api.setWebhook(url, {
  secret_token: required("TELEGRAM_WEBHOOK_SECRET"),
  allowed_updates: [...ALLOWED_UPDATES],
});
console.log(`Webhook set: ${url}`);

await api.setMyCommands(userCommands);
await api.setMyCommands(userCommandsRu, { language_code: "ru" });
await api.setMyCommands(ownerCommands, { scope: { type: "chat", chat_id: ownerId } });
console.log("Command lists set (everyone, Russian, owner).");

// Threaded mode gives the private chat topics, one conversation each.
try {
  await api.raw.setMySettings({ has_topics_enabled: true, allows_users_to_create_topics: true });
  console.log("Threaded mode enabled.");
} catch (err) {
  console.warn(`Could not enable Threaded mode (${err instanceof Error ? err.message : err}). Enable it in @BotFather instead.`);
}

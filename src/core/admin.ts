import { type Bot, type Context, GrammyError, InlineKeyboard, Keyboard } from "grammy";
import { LIMITS } from "../config/limits.js";
import { allowUser, removeUser } from "./access.js";
import { usd } from "./cost.js";
import { t } from "./i18n.js";
import { log } from "./log.js";
import { currentMonth } from "./spend.js";
import type { Store, UserRecord } from "./store.js";

/**
 * The owner's people menu: /users lists everyone as buttons, a button opens a
 * person's card (rename, monthly cap, remove or allow), and "Add person" opens
 * Telegram's own contact picker. Every screen is the same message, edited in
 * place, so the chat does not fill up with menus.
 */

const CAP_PRESETS = [10, 25, 50, 100];
const PICK_REQUEST_ID = 1;
const CANCEL_ADD = "Cancel adding";
// Prompts the owner answers with a reply; the person's ID travels in the prompt itself,
// so no state has to be kept between the two messages.
const RENAME_PROMPT = "Send the new name for";
const CAP_PROMPT = "Send the monthly cap in US dollars for";

interface Screen {
  text: string;
  keyboard: InlineKeyboard;
}

export interface AdminDeps {
  store: Store;
  ownerId: number;
  isOwner: (ctx: Context) => boolean;
}

/** Sets a monthly cap. The owner has no allowlist entry, so one is made to hold the cap. */
export async function setCap(store: Store, ownerId: number, userId: number, cap: number): Promise<UserRecord | null> {
  const existing = await store.getUser(userId);
  if (!existing && userId !== ownerId) return null;
  const user: UserRecord = { ...(existing ?? { telegramId: userId, name: "Owner", status: "allowed", lang: "en" }), capUsd: cap };
  await store.upsertUser(user);
  log("cap_set", { user_id: userId, cap_usd: cap });
  return user;
}

export function installAdmin(bot: Bot, deps: AdminDeps): void {
  const { store, ownerId, isOwner } = deps;
  const ownerOnly = (ctx: Context) => isOwner(ctx) && ctx.chat?.type === "private";

  const spendOf = async () => new Map((await store.usageByUser(currentMonth())).map((row) => [row.userId, row.costUsd]));
  const label = (user: UserRecord, spent: number) => `${user.status === "pending" ? "⏳ " : ""}${user.name} · ${usd(spent)}`;

  async function listScreen(): Promise<Screen> {
    const [users, spend] = await Promise.all([store.listUsers(), spendOf()]);
    const people = users.filter((user) => user.telegramId !== ownerId && user.status !== "removed");
    const keyboard = new InlineKeyboard().text(`You · ${usd(spend.get(ownerId) ?? 0)}`, `adm:u:${ownerId}`).row();
    for (const user of people) keyboard.text(label(user, spend.get(user.telegramId) ?? 0), `adm:u:${user.telegramId}`).row();
    keyboard.text("➕ Add person", "adm:add");
    const waiting = people.some((user) => user.status === "pending") ? "\n⏳ asked for access and is waiting." : "";
    return { text: `People, with spending this month.${waiting}`, keyboard };
  }

  async function cardScreen(userId: number): Promise<Screen | null> {
    const user = await store.getUser(userId);
    const isOwnerCard = userId === ownerId;
    if (!user && !isOwnerCard) return null;
    const spent = (await spendOf()).get(userId) ?? 0;
    const cap = user?.capUsd ?? LIMITS.defaultCapUsd;
    const name = isOwnerCard ? "You (owner)" : `${user?.name}${user?.username ? ` (@${user.username})` : ""}`;
    const status = isOwnerCard ? "always allowed" : user?.status === "pending" ? "asked for access" : (user?.status ?? "");
    const text = [name, `Status: ${status}`, `This month: ${usd(spent)} of ${usd(cap)}`, `ID: ${userId}`].join("\n");
    const keyboard = new InlineKeyboard();
    if (!isOwnerCard) keyboard.text("✏️ Rename", `adm:rn:${userId}`);
    keyboard.text("💰 Monthly cap", `adm:cm:${userId}`).row();
    if (user?.status === "allowed" && !isOwnerCard) keyboard.text("🗑 Remove", `adm:rm:${userId}`).row();
    if (user && user.status !== "allowed" && !isOwnerCard) keyboard.text("✅ Allow", `adm:al:${userId}`).row();
    keyboard.text("« All people", "adm:list");
    return { text, keyboard };
  }

  async function show(ctx: Context, screen: Screen | null): Promise<void> {
    if (!screen) return void (await ctx.answerCallbackQuery({ text: "Not found" }));
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(screen.text, { reply_markup: screen.keyboard }).catch((err) => {
      // Pressing the same button twice changes nothing, which Telegram reports as an error.
      if (!(err instanceof GrammyError && /not modified/i.test(err.description))) throw err;
    });
  }

  const threadOf = (ctx: Context) => ctx.msg?.message_thread_id;
  async function prompt(ctx: Context, text: string, placeholder: string): Promise<void> {
    await ctx.answerCallbackQuery();
    await ctx.api.sendMessage(ctx.chat?.id ?? ownerId, text, {
      message_thread_id: threadOf(ctx),
      reply_markup: { force_reply: true, input_field_placeholder: placeholder },
    });
  }

  // --- Screens ----------------------------------------------------------------
  bot.command("users", async (ctx) => {
    if (!ownerOnly(ctx)) return;
    const screen = await listScreen();
    await ctx.reply(screen.text, { reply_markup: screen.keyboard, message_thread_id: threadOf(ctx) });
  });

  bot.callbackQuery(/^adm:/, async (ctx, next) => {
    if (!isOwner(ctx)) return void (await ctx.answerCallbackQuery());
    return next();
  });

  bot.callbackQuery("adm:list", async (ctx) => show(ctx, await listScreen()));
  bot.callbackQuery(/^adm:u:(\d+)$/, async (ctx) => show(ctx, await cardScreen(Number(ctx.match[1]))));

  bot.callbackQuery(/^adm:cm:(\d+)$/, async (ctx) => {
    const userId = Number(ctx.match[1]);
    const keyboard = new InlineKeyboard();
    for (const amount of CAP_PRESETS) keyboard.text(usd(amount), `adm:cs:${userId}:${amount}`);
    keyboard.row().text("Other amount…", `adm:co:${userId}`).row().text("« Back", `adm:u:${userId}`);
    await show(ctx, { text: "Monthly cap: how much this person can spend per calendar month.", keyboard });
  });

  bot.callbackQuery(/^adm:cs:(\d+):(\d+)$/, async (ctx) => {
    const userId = Number(ctx.match[1]);
    await setCap(store, ownerId, userId, Number(ctx.match[2]));
    await show(ctx, await cardScreen(userId));
  });

  bot.callbackQuery(/^adm:co:(\d+)$/, async (ctx) => {
    const userId = Number(ctx.match[1]);
    const name = userId === ownerId ? "you" : ((await store.getUser(userId))?.name ?? String(userId));
    await prompt(ctx, `${CAP_PROMPT} ${name}, for example 25.\nID: ${userId}`, "25");
  });

  bot.callbackQuery(/^adm:rn:(\d+)$/, async (ctx) => {
    const userId = Number(ctx.match[1]);
    const user = await store.getUser(userId);
    if (!user) return void (await ctx.answerCallbackQuery({ text: "Not found" }));
    await prompt(ctx, `${RENAME_PROMPT} ${user.name}. The bot calls them by this name.\nID: ${userId}`, "Name");
  });

  bot.callbackQuery(/^adm:rm:(\d+)$/, async (ctx) => {
    const userId = Number(ctx.match[1]);
    const user = await store.getUser(userId);
    if (!user) return void (await ctx.answerCallbackQuery({ text: "Not found" }));
    const keyboard = new InlineKeyboard().text("Yes, remove", `adm:ry:${userId}`).text("Cancel", `adm:u:${userId}`);
    await show(ctx, { text: `Remove ${user.name}? They will get "This is a private bot." until you allow them again. Their conversations stay until they delete them.`, keyboard });
  });

  bot.callbackQuery(/^adm:ry:(\d+)$/, async (ctx) => {
    const userId = Number(ctx.match[1]);
    const removed = await removeUser(store, userId);
    log("user_removed", { user_id: userId, removed });
    await show(ctx, await listScreen());
  });

  bot.callbackQuery(/^adm:al:(\d+)$/, async (ctx) => {
    const userId = Number(ctx.match[1]);
    const user = await allowUser(store, userId);
    log("user_allowed", { user_id: userId });
    await show(ctx, await cardScreen(userId));
    await ctx.api.sendMessage(userId, t(user.lang, "access_granted")).catch(() => {});
  });

  // --- Adding someone with Telegram's contact picker ---------------------------
  bot.callbackQuery("adm:add", async (ctx) => {
    await ctx.answerCallbackQuery();
    const keyboard = new Keyboard()
      .requestUsers("Choose people", PICK_REQUEST_ID, { user_is_bot: false, max_quantity: 10, request_name: true, request_username: true })
      .row()
      .text(CANCEL_ADD)
      .resized()
      .oneTime();
    await ctx.api.sendMessage(ctx.chat?.id ?? ownerId, "Choose who should get access. They still need to open the bot and send a message to start.", {
      message_thread_id: threadOf(ctx),
      reply_markup: keyboard,
    });
  });

  // Runs before the access gate, which ignores service messages such as this one.
  bot.on("message:users_shared", async (ctx) => {
    if (!ownerOnly(ctx) || ctx.message.users_shared.request_id !== PICK_REQUEST_ID) return;
    const added: string[] = [];
    for (const shared of ctx.message.users_shared.users) {
      const name = [shared.first_name, shared.last_name].filter(Boolean).join(" ") || shared.username || String(shared.user_id);
      const existing = await store.getUser(shared.user_id);
      const user = await allowUser(store, shared.user_id, existing?.status === "allowed" ? existing.name : name);
      if (shared.username && !user.username) await store.upsertUser({ ...user, username: shared.username });
      log("user_allowed", { user_id: shared.user_id });
      added.push(user.name);
    }
    await ctx.reply(`Added: ${added.join(", ")}.`, { reply_markup: { remove_keyboard: true }, message_thread_id: threadOf(ctx) });
    const screen = await listScreen();
    await ctx.reply(screen.text, { reply_markup: screen.keyboard, message_thread_id: threadOf(ctx) });
  });

  // --- Answers to the rename and cap prompts --------------------------------------
  bot.on("message:text", async (ctx, next) => {
    if (!ownerOnly(ctx)) return next();
    const text = ctx.message.text.trim();
    if (text === CANCEL_ADD) return void (await ctx.reply("OK.", { reply_markup: { remove_keyboard: true }, message_thread_id: threadOf(ctx) }));

    const asked = ctx.message.reply_to_message;
    const question = asked?.from?.id === ctx.me.id ? (asked.text ?? "") : "";
    const userId = Number(/\nID: (\d+)$/.exec(question)?.[1]);
    if (!userId) return next();

    if (question.startsWith(RENAME_PROMPT)) {
      const user = await store.getUser(userId);
      const name = text.replace(/\s+/g, " ").slice(0, 64);
      if (!user || !name) return void (await ctx.reply("Nothing changed."));
      await store.upsertUser({ ...user, name });
      log("user_renamed", { user_id: userId });
    } else if (question.startsWith(CAP_PROMPT)) {
      const cap = Number(text.replace(/^\$/, "").replace(",", "."));
      if (!Number.isFinite(cap) || cap < 0) return void (await ctx.reply("That is not an amount. Press the button again and send a number such as 25."));
      await setCap(store, ownerId, userId, cap);
    } else {
      return next();
    }
    const screen = await cardScreen(userId);
    if (screen) await ctx.reply(screen.text, { reply_markup: screen.keyboard, message_thread_id: threadOf(ctx) });
  });
}

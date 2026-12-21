import { Bot, type Context, InlineKeyboard } from "grammy";
import type { BetaContentBlockParam } from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import type { Update } from "grammy/types";
import { LIMITS } from "../config/limits.js";
import { MODELS, type ModelKey, isModelKey } from "../config/models.js";
import { installAdmin, setCap } from "./admin.js";
import { installMemory } from "./memory.js";
import { allowUser, displayName, isAllowed, registerFirstContact, removeUser } from "./access.js";
import { attachmentOf, buildAttachment, deleteFiles } from "./attachments.js";
import { type ChatDeps, runTurn } from "./chat.js";
import { usd } from "./cost.js";
import { langOf, t } from "./i18n.js";
import { errorDetail, errorName, log } from "./log.js";
import { budgetOf } from "./spend.js";
import { conversationKeyString, type ConversationKey } from "./store.js";
import { sendPlain, type Target, withoutMissingThread } from "./telegram/send.js";

export interface BotRuntime {
  bot: Bot;
  /** Processes one update. `deadline` is the epoch ms by which work must stop. Never throws. */
  handle(update: Update, deadline?: number, attempt?: Attempt): Promise<void>;
}

// Message fields that mark a service message: something Telegram reports about
// the chat rather than something a person wrote.
const SERVICE_FIELDS = [
  "forum_topic_created", "forum_topic_edited", "forum_topic_closed", "forum_topic_reopened",
  "general_forum_topic_hidden", "general_forum_topic_unhidden",
  "new_chat_members", "left_chat_member", "new_chat_title", "new_chat_photo", "delete_chat_photo",
  "group_chat_created", "supergroup_chat_created", "channel_chat_created",
  "message_auto_delete_timer_changed", "migrate_to_chat_id", "migrate_from_chat_id", "pinned_message",
  "video_chat_scheduled", "video_chat_started", "video_chat_ended", "video_chat_participants_invited",
  "write_access_allowed", "users_shared", "chat_shared", "connected_website", "boost_added",
  "chat_background_set", "giveaway_created", "giveaway_completed", "proximity_alert_triggered",
  "successful_payment", "refunded_payment",
] as const;

export function isServiceMessage(message: object): boolean {
  return SERVICE_FIELDS.some((field) => field in message);
}

// Not written by the user: tells the model that the next message is the owner's broadcast.
const BROADCAST_NOTE =
  "[Automatic note, not written by the user: the owner of this bot sent the next message to all its users as an announcement. It appears in this chat as your message. The user's reply follows it.]";

/** A topic title from the start of the broadcast: Telegram allows 1 to 128 characters. */
export const topicName = (text: string) => {
  const line = (text.split("\n")[0] ?? "").trim();
  return line.length > 40 ? `${line.slice(0, 39).trimEnd()}…` : line || "📢";
};

/** Which attempt at an update this is, and how to start the next one. */
export interface Attempt {
  /** True for the second attempt, which runs in fast mode. */
  fast?: boolean;
  /** Starts the second attempt as a new job. Resolves false if it could not be started. */
  retryFast?: () => Promise<boolean>;
}

export function createBot(deps: ChatDeps): BotRuntime {
  const { config, store } = deps;
  const bot = new Bot(config.telegramToken);
  bot.api.config.use(withoutMissingThread);
  const deadlines = new Map<number, number>();
  const attempts = new Map<number, Attempt>();
  const deadlineOf = (ctx: Context) => deadlines.get(ctx.update.update_id) ?? Date.now() + LIMITS.jobBudgetMs;

  const keyOf = (ctx: Context): ConversationKey => {
    const message = ctx.message;
    const threaded = ctx.chat?.type === "private" || message?.is_topic_message;
    return { chatId: ctx.chat?.id ?? 0, threadId: (threaded && message?.message_thread_id) || 0 };
  };
  const targetOf = (ctx: Context): Target => {
    const key = keyOf(ctx);
    return { chatId: key.chatId, threadId: key.threadId || undefined };
  };
  // The conversation a button belongs to: the chat and topic of the message it sits under.
  const keyOfButton = (message: { chat: { id: number; type: string }; message_thread_id?: number; is_topic_message?: boolean }): ConversationKey => {
    const threaded = message.chat.type === "private" || message.is_topic_message;
    return { chatId: message.chat.id, threadId: (threaded && message.message_thread_id) || 0 };
  };
  const say = (ctx: Context, text: string) => sendPlain(ctx.api, targetOf(ctx), text);
  const isOwner = (ctx: Context) => ctx.from?.id === config.ownerId;
  // Owner commands answer with names and IDs, so they work only in the owner's private chat.
  const ownerInPrivate = (ctx: Context) => isOwner(ctx) && ctx.chat?.type === "private";

  // --- Owner presses Allow on an access request -----------------------------
  bot.callbackQuery(/^allow:(\d+)$/, async (ctx) => {
    if (!isOwner(ctx)) return void (await ctx.answerCallbackQuery());
    const user = await allowUser(store, Number(ctx.match[1]));
    log("user_allowed", { user_id: user.telegramId });
    await ctx.answerCallbackQuery({ text: "Allowed" });
    await ctx.editMessageReplyMarkup();
    await ctx.api.sendMessage(user.telegramId, t(user.lang, "access_granted")).catch(() => {});
  });

  // --- The user pressed Stop on a live draft ------------------------------------
  // The answer is being written by another invocation; it sees this flag and stops.
  bot.use(async (ctx, next) => {
    const stopped = ctx.update.stopped_message_generation;
    if (!stopped) return next();
    if (!(await isAllowed(store, config.ownerId, stopped.chat.id))) return;
    const found = await store.requestStop(conversationKeyString({ chatId: stopped.chat.id, threadId: stopped.message_thread_id ?? 0 }));
    log("stop_requested", { chat_id: stopped.chat.id, found });
  });

  // --- The owner's people menu (before the gate: a contact pick is a service message)
  installAdmin(bot, { store, ownerId: config.ownerId, isOwner });

  // --- Model buttons under /model -------------------------------------------------
  const modelKeyboard = (current: ModelKey) => {
    const keyboard = new InlineKeyboard();
    for (const [key, model] of Object.entries(MODELS) as Array<[ModelKey, (typeof MODELS)[ModelKey]]>) {
      keyboard.text(`${key === current ? "✓ " : ""}${model.label}`, `model:${key}`);
    }
    return keyboard;
  };

  bot.callbackQuery(/^model:(\w+)$/, async (ctx) => {
    const model = ctx.match[1] as ModelKey;
    const message = ctx.callbackQuery.message;
    if (!isModelKey(model) || !message || !(await isAllowed(store, config.ownerId, ctx.from.id))) return void (await ctx.answerCallbackQuery());
    const conversation = await store.getOrCreateConversation(keyOfButton(message), ctx.from.id);
    await store.setModel(conversation.id, model);
    await ctx.answerCallbackQuery({ text: MODELS[model].label });
    const text = t(langOf(ctx.from.language_code), "model_switched", { model: MODELS[model].label });
    await ctx.editMessageText(text, { reply_markup: modelKeyboard(model) }).catch(() => {});
  });

  // --- Access gate for everything below --------------------------------------
  bot.on("message", async (ctx, next) => {
    const from = ctx.from;
    if (from.is_bot) return;
    // Telegram's own notices ("topic created", "message pinned", ...) are not for the bot.
    if (isServiceMessage(ctx.message)) return;
    if (await isAllowed(store, config.ownerId, from.id)) {
      // To learn when a thread ID in a private chat is a real topic: no content, only shape.
      if (ctx.chat.type === "private") {
        log("private_message", {
          user_id: from.id,
          thread: ctx.message.message_thread_id ?? null,
          topic_flag: ctx.message.is_topic_message ?? false,
          is_reply: Boolean(ctx.message.reply_to_message),
        });
      }
      return next();
    }
    // Strangers get one neutral reply in private, and silence everywhere else.
    if (ctx.chat.type !== "private" || !(await registerFirstContact(store, from))) return;
    // Two first messages can arrive at the same moment; only one of them asks.
    if (!(await store.claimNotice(`access:${from.id}`, 3600))) return;
    await say(ctx, t("en", "private_bot"));
    // The owner gets a few requests an hour at most; later ones wait in /users.
    const hour = Math.floor(Date.now() / 3_600_000);
    let slot = false;
    for (let i = 0; i < LIMITS.accessRequestsPerHour && !slot; i++) slot = await store.claimNotice(`access_slot:${hour}:${i}`, 2 * 3600);
    log("access_request", { user_id: from.id, notified: slot });
    if (!slot) {
      if (await store.claimNotice(`access_overflow:${hour}`, 2 * 3600)) {
        await ctx.api.sendMessage(config.ownerId, "More people asked for access this hour. They are waiting in /users.").catch(() => {});
      }
      return;
    }
    const lines = ["Access request", `Name: ${displayName(from)}`, `Username: ${from.username ? `@${from.username}` : "none"}`, `ID: ${from.id}`];
    await ctx.api
      .sendMessage(config.ownerId, lines.join("\n"), { reply_markup: new InlineKeyboard().text("Allow", `allow:${from.id}`) })
      .catch((err) => log("owner_notify_failed", { error: errorName(err) }));
  });

  // --- Memory: /memory, /remember and the answers to Orin's question ----------------
  installMemory(bot, { ...deps, isAllowed: (userId) => isAllowed(store, config.ownerId, userId) });

  // The name the owner gave with /adduser wins over the one in the person's Telegram profile.
  const nameOf = async (from: { id: number; first_name: string }) => (await store.getUser(from.id))?.name || from.first_name;

  // --- Commands for every allowed user ---------------------------------------
  const lang = (ctx: Context) => langOf(ctx.from?.language_code);

  bot.command(["start", "help"], (ctx) => say(ctx, t(lang(ctx), "help")));

  bot.command("new", async (ctx) => {
    await deleteFiles(deps, await store.deleteConversation(keyOf(ctx)));
    await say(ctx, t(lang(ctx), "new_conversation"));
  });

  bot.command("model", async (ctx) => {
    const conversation = await store.getOrCreateConversation(keyOf(ctx), ctx.from?.id ?? 0);
    await ctx.reply(t(lang(ctx), "model_current", { model: MODELS[conversation.model].label }), {
      message_thread_id: targetOf(ctx).threadId,
      reply_markup: modelKeyboard(conversation.model),
    });
  });


  // One command, then a button: this chat, all chats, or (in the private chat) the memory note.
  bot.command("forget", async (ctx) => {
    const l = lang(ctx);
    const keyboard = new InlineKeyboard().text(t(l, "forget_btn_chat"), "fg:chat").text(t(l, "forget_btn_all"), "fg:all");
    if (ctx.chat.type === "private") keyboard.text(t(l, "forget_btn_memory"), "fg:mem");
    await ctx.reply(t(l, "forget_ask"), { message_thread_id: targetOf(ctx).threadId, reply_markup: keyboard });
  });

  const isPrivateTopic = (key: ConversationKey) => key.chatId > 0 && key.threadId !== 0;
  // Deletes topics of a private chat with all their messages; returns how many went.
  const deleteTopics = async (chatId: number, topics: number[]) => {
    let removed = 0;
    for (const topic of topics) {
      await bot.api.deleteForumTopic(chatId, topic).then(() => removed++, (err) => log("topic_delete_failed", { chat_id: chatId, error: errorName(err) }));
    }
    return removed;
  };

  // Each button acts on the data of the person who presses it.
  bot.callbackQuery(/^fg:(chat|all|all_yes|mem|cancel)$/, async (ctx) => {
    const message = ctx.callbackQuery.message;
    await ctx.answerCallbackQuery();
    if (!message || !(await isAllowed(store, config.ownerId, ctx.from.id))) return;
    const l = langOf(ctx.from.language_code);
    const show = (text: string, keyboard?: InlineKeyboard) => ctx.editMessageText(text, { reply_markup: keyboard }).catch(() => {});
    const cancel = (yes: string, data: string) => new InlineKeyboard().text(yes, data).text(t(l, "memory_btn_cancel"), "fg:cancel");
    switch (ctx.match[1]) {
      case "chat": {
        const key = keyOfButton(message);
        await deleteFiles(deps, await store.deleteConversation(key));
        // A topic of the private chat goes away in Telegram too, with this message in it.
        if (isPrivateTopic(key) && (await deleteTopics(key.chatId, [key.threadId]))) return;
        return show(t(l, "forgot"));
      }
      case "all":
        return show(t(l, "forget_all_confirm"), cancel(t(l, "forget_btn_all_yes"), "fg:all_yes"));
      case "all_yes": {
        const deleted = await store.deleteConversationsOfUser(ctx.from.id);
        await deleteFiles(deps, deleted.fileIds);
        const key = keyOfButton(message);
        const topics = isPrivateTopic(key) && !deleted.topics.includes(key.threadId) ? [...deleted.topics, key.threadId] : deleted.topics;
        const removed = await deleteTopics(ctx.from.id, topics);
        log("forget_all", { user_id: ctx.from.id, conversations: deleted.count, topics: removed });
        // If this message sat in one of the deleted topics, say it in the main chat instead.
        if (topics.includes(key.threadId) && key.threadId !== 0) return void (await ctx.api.sendMessage(ctx.from.id, t(l, "forgot_all")).catch(() => {}));
        return show(t(l, "forgot_all"));
      }
      case "mem":
        // Memory is private: its button is only offered, and only works, in the person's own chat.
        if (message.chat.id !== ctx.from.id) return;
        if (!(await store.getMemory(ctx.from.id))) return show(t(l, "memory_none"));
        return show(t(l, "memory_clear_confirm"), cancel(t(l, "memory_btn_clear_yes"), "mem:clear_yes"));
      case "cancel":
        return show(t(l, "forget_cancelled"));
    }
  });

  bot.command("usage", async (ctx) => {
    const budget = await budgetOf(store, ctx.from?.id ?? 0);
    const own = t(lang(ctx), "usage_own", {
      spent: usd(budget.spentUsd),
      cap: usd(budget.capUsd),
      left: usd(Math.max(0, budget.capUsd - budget.spentUsd)),
    });
    // Totals go to the owner only, and only in the private chat.
    if (!isOwner(ctx) || ctx.chat.type !== "private") return say(ctx, own);
    const [byUser, byModel, users] = await Promise.all([store.usageByUser(budget.month), store.usageByModel(budget.month), store.listUsers()]);
    const nameOf = (id: number) => users.find((user) => user.telegramId === id)?.name ?? (id === config.ownerId ? "Owner" : String(id));
    const total = byUser.reduce((sum, row) => sum + row.costUsd, 0);
    const lines = [
      own,
      "",
      `Everyone, ${budget.month}: ${usd(total)}`,
      ...byUser.map((row) => `  ${nameOf(row.userId)}: ${usd(row.costUsd)}`),
      "",
      "By model:",
      ...(byModel.length ? byModel.map((row) => `  ${row.model}: ${usd(row.costUsd)}`) : ["  nothing yet"]),
    ];
    await say(ctx, lines.join("\n"));
  });

  // --- Owner commands ----------------------------------------------------------
  bot.command("setcap", async (ctx) => {
    if (!ownerInPrivate(ctx)) return;
    const [id, amount] = ctx.match.trim().split(/\s+/);
    const cap = Number(amount);
    if (!id || !/^\d+$/.test(id) || !amount || !Number.isFinite(cap) || cap < 0) return say(ctx, "Usage: /setcap <id> <usd>");
    if (!(await setCap(store, config.ownerId, Number(id), cap))) return say(ctx, `${id} is not a known user. Add them first with /adduser.`);
    await say(ctx, `Monthly cap for ${id} is now ${usd(cap)}.`);
  });

  bot.command("broadcast", async (ctx) => {
    if (!ownerInPrivate(ctx)) return;
    const text = ctx.match.trim();
    if (!text) return say(ctx, "Usage: /broadcast <text>");
    const recipients = (await store.listUsers()).filter((user) => user.status === "allowed" && user.telegramId !== config.ownerId);
    let delivered = 0;
    for (const user of recipients) {
      // Each broadcast opens its own topic, so a reply there continues from it. Without
      // topics it goes to the main chat.
      const topic = await ctx.api
        .createForumTopic(user.telegramId, topicName(text))
        .then((created) => created.message_thread_id || 0, () => 0);
      try {
        // A user who never opened the bot, or blocked it, cannot be messaged.
        await sendPlain(ctx.api, { chatId: user.telegramId, threadId: topic || undefined }, text);
        delivered++;
      } catch (err) {
        log("broadcast_failed", { user_id: user.telegramId, error: errorName(err) });
        continue;
      }
      // The model sees the broadcast as its own message, after a note that says where it came from.
      const conversation = await store.getOrCreateConversation({ chatId: user.telegramId, threadId: topic }, user.telegramId);
      await store.appendMessages(conversation.id, [
        { role: "user", content: BROADCAST_NOTE },
        { role: "assistant", content: text },
      ]);
    }
    await say(ctx, `Sent to ${delivered} of ${recipients.length} users.`);
  });

  bot.command("adduser", async (ctx) => {
    if (!ownerInPrivate(ctx)) return;
    const [id, ...name] = ctx.match.trim().split(/\s+/);
    if (!id || !/^\d+$/.test(id)) return say(ctx, "Usage: /adduser <id> [name]");
    const user = await allowUser(store, Number(id), name.join(" "));
    log("user_allowed", { user_id: user.telegramId });
    await say(ctx, `Allowed ${user.telegramId} (${user.name}).`);
  });

  bot.command("removeuser", async (ctx) => {
    if (!ownerInPrivate(ctx)) return;
    const id = ctx.match.trim();
    if (!/^\d+$/.test(id)) return say(ctx, "Usage: /removeuser <id>");
    const removed = await removeUser(store, Number(id));
    log("user_removed", { user_id: Number(id), removed });
    await say(ctx, removed ? `Removed ${id}.` : `${id} was not on the allowlist.`);
  });

  // --- Chat ---------------------------------------------------------------------
  bot.on("message", async (ctx) => {
    const message = ctx.message;
    const isPrivate = ctx.chat.type === "private";
    if (message.text?.startsWith("/")) return isPrivate ? say(ctx, t(lang(ctx), "help")) : undefined;

    const attachment = attachmentOf(message);
    // A caption counts as the message text.
    let text = message.text ?? message.caption ?? "";
    if (message.text === undefined && !attachment) return isPrivate ? say(ctx, t(lang(ctx), "unsupported")) : undefined;
    if (!isPrivate) {
      // In groups, answer only when addressed: an @mention or a reply to the bot.
      const mentioned = text.toLowerCase().includes(`@${(ctx.me.username ?? "").toLowerCase()}`);
      const replied = message.reply_to_message?.from?.id === ctx.me.id;
      if (!mentioned && !replied) return;
      text = stripMention(text, ctx.me.username);
    }
    text = text.trim();
    if (!text && !attachment) return;

    let content: string | BetaContentBlockParam[] = text;
    let fileIds: string[] = [];
    if (attachment) {
      void ctx.api.sendChatAction(ctx.chat.id, "typing", { message_thread_id: targetOf(ctx).threadId }).catch(() => {});
      const built = await buildAttachment(deps, ctx.api, attachment);
      if (!built.ok) return say(ctx, t(lang(ctx), built.reason === "too_large" ? "file_too_large" : "file_failed"));
      content = [...built.blocks, ...(text ? [{ type: "text" as const, text }] : [])];
      fileIds = built.fileIds;
    }

    // An album arrives as one update per photo. The first one to get here
    // answers, after giving the others a moment to be added to the history.
    const attempt = attempts.get(ctx.update.update_id);
    // A second attempt is the album's answering update again, so it skips the check.
    if (message.media_group_id && !attempt?.fast) {
      const first = await store.claimNotice(`album:${ctx.chat.id}:${message.media_group_id}`, 3600);
      if (!first) {
        const conversation = await store.getOrCreateConversation(keyOf(ctx), ctx.from.id);
        await store.addFiles(conversation.id, fileIds);
        await store.appendMessages(conversation.id, [{ role: "user", content }]);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, LIMITS.albumWaitMs));
    }

    await runTurn(deps, ctx.api, {
      key: keyOf(ctx),
      userId: ctx.from.id,
      content,
      fileIds,
      lang: lang(ctx),
      userName: await nameOf(ctx.from),
      // A note about the person stays out of groups, where others read the answers.
      memory: isPrivate ? ((await store.getMemory(ctx.from.id)) ?? undefined) : undefined,
      isPrivate,
      deadline: deadlineOf(ctx),
      fast: attempt?.fast,
      retryFast: attempt?.retryFast,
    });
  });

  bot.catch((err) => log("update_failed", { update_id: err.ctx.update.update_id, error: errorName(err.error), detail: errorDetail(err.error) }));

  let ready: Promise<void> | undefined;
  return {
    bot,
    async handle(update, deadline, attempt) {
      const started = Date.now();
      if (deadline) deadlines.set(update.update_id, deadline);
      if (attempt) attempts.set(update.update_id, attempt);
      try {
        await (ready ??= bot.init());
        await bot.handleUpdate(update);
        log("update_done", { update_id: update.update_id, ms: Date.now() - started });
      } catch (err) {
        ready = bot.isInited() ? ready : undefined;
        // grammY wraps a handler's error; the cause is the useful part.
        const cause = err instanceof Error && "error" in err ? err.error : err;
        log("update_failed", { update_id: update.update_id, ms: Date.now() - started, error: errorName(cause), detail: errorDetail(cause) });
      } finally {
        deadlines.delete(update.update_id);
        attempts.delete(update.update_id);
      }
    },
  };
}

export function stripMention(text: string, username: string | undefined): string {
  if (!username) return text.trim();
  const escaped = username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`@${escaped}\\b`, "gi"), "").replace(/\s{2,}/g, " ").trim();
}

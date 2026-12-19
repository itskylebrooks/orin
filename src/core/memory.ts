import { type Bot, type Context, InlineKeyboard } from "grammy";
import { MODELS } from "../config/models.js";
import { type ChatDeps, classifyError, failureText, notifyOutOfCredits } from "./chat.js";
import { usd } from "./cost.js";
import { type Lang, langOf, t } from "./i18n.js";
import { errorName, log } from "./log.js";
import { budgetOf, recordCharge } from "./spend.js";

/**
 * Memory: one short note per person that the model sees in their private chat.
 *
 * The person tells the bot about themselves in their own words, a small model
 * folds that into the note, and nothing is stored until they press Save. The
 * proposed note travels in the message that shows it, so no half-finished
 * state is kept anywhere.
 */

export const MEMORY_MAX_CHARS = 1500;
const REWRITE_MODEL = MODELS.haiku.id;
const NOTHING = "NOTHING_TO_ADD";
/** How long Orin waits for the answer to its question. */
const ANSWER_WAIT_SECONDS = 15 * 60;

const REWRITE_PROMPT = [
  "You keep a short note about a person. An assistant reads it at the start of every private chat with them, so it only needs what helps in future conversations:",
  "who they are, where they live, what they do or study, their interests, and how they like to be answered.",
  "",
  "Merge the new information into the current note. Drop filler, passing moods and anything that only matters today.",
  "When the new information contradicts the note, the new information wins. Keep everything else from the current note.",
  "Write short plain lines, no headings or formatting, at most 150 words, in the language the person writes in.",
  `Reply with the full updated note and nothing else. If the new information adds nothing worth keeping, reply with exactly ${NOTHING}.`,
].join("\n");

/** Asks the small model for the updated note. Returns null when there is nothing to add. */
export async function rewriteNote(deps: ChatDeps, userId: number, current: string | null, addition: string): Promise<string | null> {
  const message = await deps.anthropic.beta.messages
    .stream({
      model: REWRITE_MODEL,
      max_tokens: 1024,
      output_config: { effort: "low" },
      system: REWRITE_PROMPT,
      messages: [
        {
          role: "user",
          content: `<current_note>\n${current ?? "(empty)"}\n</current_note>\n\n<new_information>\n${addition}\n</new_information>`,
        },
      ],
    })
    .finalMessage();
  await recordCharge(deps.store, userId, REWRITE_MODEL, message.usage);
  const text = message.content
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("")
    .trim();
  if (!text || text.includes(NOTHING) || text === current) return null;
  return clip(text);
}

/** Keeps a note within the limit, cutting at a line break where possible. */
function clip(note: string): string {
  if (note.length <= MEMORY_MAX_CHARS) return note;
  const cut = note.slice(0, MEMORY_MAX_CHARS);
  const lastBreak = cut.lastIndexOf("\n");
  return (lastBreak > MEMORY_MAX_CHARS / 2 ? cut.slice(0, lastBreak) : cut).trim();
}

const LANGS: Lang[] = ["en", "ru"];
const isPrompt = (text: string, key: "memory_question" | "memory_edit_prompt") => LANGS.some((lang) => text === t(lang, key));
/** The note shown under a header line, as in the card and the proposal. */
const noteOf = (text: string | undefined) => (text ?? "").split("\n\n").slice(1).join("\n\n").trim();

export interface MemoryDeps extends ChatDeps {
  isAllowed: (userId: number) => Promise<boolean>;
}

export function installMemory(bot: Bot, deps: MemoryDeps): void {
  const { store } = deps;
  const lang = (ctx: Context) => langOf(ctx.from?.language_code);
  const thread = (ctx: Context) => ctx.msg?.message_thread_id;

  function card(lang: Lang, note: string | null) {
    const keyboard = new InlineKeyboard().text(t(lang, note ? "memory_btn_add" : "memory_btn_tell"), "mem:ask");
    if (note) keyboard.row().text(t(lang, "memory_btn_edit"), "mem:edit").text(t(lang, "memory_btn_clear"), "mem:clear");
    return { text: note ? `${t(lang, "memory_card")}\n\n${note}` : t(lang, "memory_empty"), keyboard };
  }

  const proposal = (lang: Lang, note: string) => ({
    text: `${t(lang, "memory_proposal")}\n\n${note}`,
    keyboard: new InlineKeyboard()
      .text(t(lang, "memory_btn_save"), "mem:save")
      .text(t(lang, "memory_btn_edit"), "mem:edit")
      .text(t(lang, "memory_btn_discard"), "mem:discard"),
  });

  /**
   * Asks a question and waits for the answer. The next message the person sends
   * in their private chat counts, whether or not Telegram marks it as a reply:
   * in Threaded mode it often arrives as a new topic instead.
   */
  async function ask(ctx: Context, key: "memory_question" | "memory_edit_prompt") {
    await store.setPending(ctx.from?.id ?? 0, key, ANSWER_WAIT_SECONDS);
    await ctx.reply(t(lang(ctx), key), {
      message_thread_id: thread(ctx),
      reply_markup: { force_reply: true, input_field_placeholder: t(lang(ctx), "memory_placeholder") },
    });
  }

  /** Runs the rewrite and shows the proposed note, or says why it can't. */
  async function propose(ctx: Context, addition: string) {
    const userId = ctx.from?.id ?? 0;
    const l = lang(ctx);
    const budget = await budgetOf(store, userId);
    if (budget.exhausted) return void (await ctx.reply(t(l, "cap_reached", { cap: usd(budget.capUsd) }), { message_thread_id: thread(ctx) }));
    await ctx.replyWithChatAction("typing", { message_thread_id: thread(ctx) }).catch(() => {});
    let note: string | null;
    try {
      note = await rewriteNote(deps, userId, await store.getMemory(userId), addition);
    } catch (err) {
      const reason = classifyError(err);
      log("memory_rewrite_failed", { user_id: userId, error: errorName(err) });
      if (reason === "credits") await notifyOutOfCredits(deps, ctx.api);
      return void (await ctx.reply(failureText(deps, l, reason), { message_thread_id: thread(ctx) }));
    }
    if (!note) return void (await ctx.reply(t(l, "memory_nothing_new"), { message_thread_id: thread(ctx) }));
    const shown = proposal(l, note);
    await ctx.reply(shown.text, { message_thread_id: thread(ctx), reply_markup: shown.keyboard });
  }

  // --- Commands ---------------------------------------------------------------------
  bot.command("memory", async (ctx) => {
    if (ctx.chat.type !== "private") return void (await ctx.reply(t(lang(ctx), "memory_private_only")));
    const shown = card(lang(ctx), await store.getMemory(ctx.from?.id ?? 0));
    await ctx.reply(shown.text, { message_thread_id: thread(ctx), reply_markup: shown.keyboard });
  });

  bot.command("remember", async (ctx) => {
    if (ctx.chat.type !== "private") return void (await ctx.reply(t(lang(ctx), "memory_private_only")));
    const addition = ctx.match.trim();
    if (!addition) return void (await ask(ctx, "memory_question"));
    await propose(ctx, addition);
  });

  // --- Buttons: only in the person's own private chat --------------------------------
  bot.callbackQuery(/^mem:/, async (ctx, next) => {
    const chat = ctx.callbackQuery.message?.chat;
    if (!chat || chat.type !== "private" || chat.id !== ctx.from.id || !(await deps.isAllowed(ctx.from.id))) {
      return void (await ctx.answerCallbackQuery());
    }
    return next();
  });

  const edit = async (ctx: Context, shown: { text: string; keyboard?: InlineKeyboard }) => {
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(shown.text, { reply_markup: shown.keyboard }).catch(() => {});
  };

  bot.callbackQuery("mem:ask", async (ctx) => {
    await ctx.answerCallbackQuery();
    await ask(ctx, "memory_question");
  });

  bot.callbackQuery("mem:edit", async (ctx) => {
    await ctx.answerCallbackQuery();
    await ask(ctx, "memory_edit_prompt");
  });

  bot.callbackQuery("mem:save", async (ctx) => {
    const note = noteOf(ctx.callbackQuery.message?.text);
    if (!note) return void (await ctx.answerCallbackQuery());
    await store.setMemory(ctx.from.id, clip(note));
    log("memory_saved", { user_id: ctx.from.id, chars: note.length });
    await edit(ctx, { text: `${t(lang(ctx), "memory_saved")}\n\n${clip(note)}` });
  });

  bot.callbackQuery("mem:discard", (ctx) => edit(ctx, { text: t(lang(ctx), "memory_discarded") }));

  bot.callbackQuery("mem:clear", (ctx) =>
    edit(ctx, {
      text: t(lang(ctx), "memory_clear_confirm"),
      keyboard: new InlineKeyboard().text(t(lang(ctx), "memory_btn_clear_yes"), "mem:clear_yes").text(t(lang(ctx), "memory_btn_cancel"), "mem:card"),
    }),
  );

  bot.callbackQuery("mem:clear_yes", async (ctx) => {
    await store.setMemory(ctx.from.id, null);
    log("memory_cleared", { user_id: ctx.from.id });
    await edit(ctx, { text: t(lang(ctx), "memory_cleared") });
  });

  bot.callbackQuery("mem:card", async (ctx) => edit(ctx, card(lang(ctx), await store.getMemory(ctx.from.id))));

  // --- Answers to the bot's question, or a hand-written note -------------------------
  bot.on("message:text", async (ctx, next) => {
    if (ctx.chat.type !== "private") return next();
    // Whatever the bot was waiting for is used up by the next message; a command cancels it.
    const pending = await store.takePending(ctx.from.id);
    const text = ctx.message.text.trim();
    if (text.startsWith("/")) return next();
    const asked = ctx.message.reply_to_message;
    const repliedTo = asked?.from?.id === ctx.me.id && asked.text ? asked.text : "";
    const kind =
      isPrompt(repliedTo, "memory_question") ? "memory_question"
      : isPrompt(repliedTo, "memory_edit_prompt") ? "memory_edit_prompt"
      : pending;
    if (kind === "memory_question") return propose(ctx, text);
    if (kind !== "memory_edit_prompt") return next();

    if (text.length > MEMORY_MAX_CHARS) {
      return void (await ctx.reply(t(lang(ctx), "memory_too_long", { max: String(MEMORY_MAX_CHARS) }), { message_thread_id: thread(ctx) }));
    }
    await store.setMemory(ctx.from.id, text || null);
    log("memory_saved", { user_id: ctx.from.id, chars: text.length, edited: true });
    await ctx.reply(text ? `${t(lang(ctx), "memory_saved")}\n\n${text}` : t(lang(ctx), "memory_cleared"), { message_thread_id: thread(ctx) });
  });
}

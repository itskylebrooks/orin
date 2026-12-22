import Anthropic from "@anthropic-ai/sdk";
import { type Api, InputFile } from "grammy";
import type { Config } from "../config/env.js";
import { LIMITS } from "../config/limits.js";
import { MODELS } from "../config/models.js";
import { deleteFiles } from "./attachments.js";
import { type UsageLike, usd } from "./cost.js";
import { type Lang, t } from "./i18n.js";
import { errorName, log } from "./log.js";
import { budgetOf, recordCharge } from "./spend.js";
import { conversationKeyString, type Conversation, type ConversationKey, type Store, type StoredMessage } from "./store.js";
import { type ChatAction, LiveDraft } from "./telegram/draft.js";
import { toRichMarkdown } from "./telegram/rich.js";
import { sendAnswer, sendPlain, type Target, withFloodRetry } from "./telegram/send.js";

export interface ChatDeps {
  config: Config;
  store: Store;
  anthropic: Anthropic;
  /** Fetches a Telegram file's bytes. Replaced in tests. */
  downloadFile?: (telegramFileId: string) => Promise<Uint8Array>;
}

type Block = Anthropic.Beta.BetaContentBlock;

// Server-side tools: Anthropic runs them, the bot only declares them.
// Code execution is free of charge when web search is in the same request.
const TOOLS: Anthropic.Beta.BetaToolUnion[] = [
  { type: "web_search_20260318", name: "web_search", max_uses: LIMITS.maxWebSearches },
  // Opens a link from the conversation. It only fetches URLs the user or a search result supplied.
  { type: "web_fetch_20260318", name: "web_fetch", max_uses: LIMITS.maxWebFetches, max_content_tokens: LIMITS.webFetchMaxTokens },
  { type: "code_execution_20260521", name: "code_execution" },
];

// Anthropic's pre-built skills for writing real Word and PDF files in the code execution container.
const SKILLS: Anthropic.Beta.BetaSkillParams[] = [
  { type: "anthropic", skill_id: "docx", version: "latest" },
  { type: "anthropic", skill_id: "pdf", version: "latest" },
];

// With tools defined, the default summary prompt can end in a tool call and no summary.
const COMPACT_INSTRUCTIONS =
  "Summarize the transcript inside <summary></summary> tags. Include everything needed to continue the conversation: " +
  "what the user asked for, decisions, facts, names, files mentioned and open questions. " +
  "Do not call any tools while writing this summary; respond with text only.";

/** How a model call ended. `usage` is what it cost, when the API reported it. */
export type Outcome = (
  | { kind: "done"; text: string; message: Anthropic.Beta.BetaMessage }
  | { kind: "refused" }
  | { kind: "timeout"; text: string }
  | { kind: "stopped"; text: string }
  | { kind: "failed"; reason: "credits" | "busy" | "error"; containerExpired?: boolean; badRequest?: boolean; fast?: boolean; missingFile?: { id?: string } }
) & { usage: UsageLike | null };

export interface GenerateOptions {
  /** Epoch ms at which the call is cut off. */
  deadline: number;
  onText?: (textSoFar: string) => void;
  onAction?: (action: ChatAction) => void;
  /** Polled while streaming; when it resolves true, the call is cut off (the user pressed Stop). */
  isStopped?: () => Promise<boolean>;
  /** What to call the person being answered, if known. */
  userName?: string;
  /** The note the person saved with /memory; private chats only. */
  memory?: string;
  /** Ask for fast mode, on models that have it. */
  fast?: boolean;
}

/** Maps an API failure to what the user should be told. Most specific first. */
export function classifyError(err: unknown): "credits" | "busy" | "error" {
  if (err instanceof Anthropic.APIError) {
    if (err.status === 402 || /credit balance|billing/i.test(err.message)) return "credits";
    if (err instanceof Anthropic.RateLimitError) return "busy";
    if (err instanceof Anthropic.InternalServerError) return "busy";
  }
  if (err instanceof Anthropic.APIConnectionError) return "busy";
  return "error";
}

/** The person's own note about themselves, which they asked to be remembered. */
export function memoryContext(note: string): string {
  return `What the user asked you to remember about them. Use it when it is relevant:\n${note}`;
}

/** The part of the system prompt that changes from turn to turn. */
export function turnContext(userName?: string): string | undefined {
  // A name is typed by a person, so keep it to one short line.
  const name = userName?.replace(/\s+/g, " ").trim().slice(0, 64);
  return name ? `You are talking with ${name}.` : undefined;
}

const DATE_NOTE = /^\[Automatic note, not written by the user: today's date is (\d{4}-\d{2}-\d{2})\.\]$/;

/**
 * States today's date in the user's message, when the conversation does not
 * already state it. The date is not in the system prompt: a model's earlier
 * thinking is only valid while everything before it stays the same, so a
 * prompt that changed at midnight made every running conversation fail.
 */
type UserContent = string | Anthropic.Beta.BetaContentBlockParam[];

export function withDate(content: UserContent, history: StoredMessage[], now = new Date()): UserContent {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: LIMITS.timeZone }).format(now);
  const stated = history
    .flatMap((message) => (message.role === "user" && Array.isArray(message.content) ? message.content : []))
    .flatMap((block) => (block.type === "text" ? [DATE_NOTE.exec(block.text)?.[1]] : []))
    .filter(Boolean)
    .at(-1);
  if (stated === today) return content;
  const note = { type: "text" as const, text: `[Automatic note, not written by the user: today's date is ${today}.]` };
  return [note, ...(typeof content === "string" ? [{ type: "text" as const, text: content }] : content)];
}

/** The same messages without the model's thinking, which the API rejects once what came before it has changed. */
export function withoutThinking(messages: StoredMessage[]): StoredMessage[] {
  return messages.map((message) => {
    if (message.role !== "assistant" || !Array.isArray(message.content)) return message;
    const kept = message.content.filter((block) => block.type !== "thinking" && block.type !== "redacted_thinking");
    return { ...message, content: kept.length ? kept : [{ type: "text" as const, text: "…" }] };
  });
}

const FILE_GONE = "[A file that was here is no longer available.]";

/**
 * The same messages without references to files that no longer exist in the
 * Files API, which the API answers with a 404. With `fileId`, only that file
 * is removed; if it is not found, or none is named, every file a code run
 * produced is removed, since those are the ones that get deleted.
 */
export function withoutFiles(messages: StoredMessage[], fileId?: string): StoredMessage[] {
  const strip = (only?: string) => {
    let changed = false;
    const gone = (id: unknown) => typeof id === "string" && (only === undefined || id === only);
    const result = messages.map((message) => {
      if (!Array.isArray(message.content)) return message;
      const content = message.content.map((block): Anthropic.Beta.BetaContentBlockParam => {
        if (only !== undefined) {
          const direct = block.type === "container_upload" ? block.file_id : (block.type === "image" || block.type === "document") && block.source.type === "file" ? block.source.file_id : undefined;
          if (gone(direct)) {
            changed = true;
            return { type: "text", text: FILE_GONE };
          }
        }
        if (block.type !== "code_execution_tool_result" && block.type !== "bash_code_execution_tool_result") return block;
        const inner = block.content as { content?: unknown };
        if (!Array.isArray(inner.content)) return block;
        const kept = inner.content.filter((output) => !(output && typeof output === "object" && "file_id" in output && gone(output.file_id)));
        if (kept.length === inner.content.length) return block;
        changed = true;
        return { ...block, content: { ...inner, content: kept } } as Anthropic.Beta.BetaContentBlockParam;
      });
      return { ...message, content } as StoredMessage;
    });
    return { result, changed };
  };
  const named = fileId ? strip(fileId) : undefined;
  return named?.changed ? named.result : strip().result;
}

function hasThinking(messages: StoredMessage[]): boolean {
  return messages.some((m) => m.role === "assistant" && Array.isArray(m.content) && m.content.some((b) => b.type === "thinking" || b.type === "redacted_thinking"));
}

/**
 * One model call: sends the history plus the new user message and streams the
 * reply. Stops cleanly at the deadline, or when the user presses Stop, and
 * reports whatever text exists by then.
 */
export async function generate(
  deps: ChatDeps,
  conversation: Pick<Conversation, "id" | "model" | "containerId">,
  messages: StoredMessage[],
  options: GenerateOptions,
): Promise<Outcome> {
  const model = MODELS[conversation.model];
  const fast = Boolean(options.fast && model.fast);
  const started = Date.now();
  let text = "";
  let cut: "timeout" | "stopped" | undefined;
  // Kept up to date from stream events, so a call that is cut off can still be billed.
  let usage: UsageLike | null = null;
  // What the reply consisted of so far, for the log line of a call that is cut off. Block types and sizes only.
  const progress = { blocks: [] as string[], open: false, toolInputChars: 0, lastEventAt: started };

  const stream = deps.anthropic.beta.messages.stream({
    model: model.id,
    max_tokens: LIMITS.maxOutputTokens,
    thinking: { type: "adaptive" },
    output_config: { effort: LIMITS.effort },
    ...(fast ? { speed: "fast" as const } : {}),
    // Cached prefix: the system prompt, then (top-level) the conversation so far.
    system: [
      { type: "text", text: deps.config.systemPrompt, cache_control: { type: "ephemeral" } },
      // Everything that differs per person or per turn goes after the cached prompt.
      ...(options.memory ? [{ type: "text" as const, text: memoryContext(options.memory) }] : []),
      ...(turnContext(options.userName) ? [{ type: "text" as const, text: turnContext(options.userName) as string }] : []),
    ],
    cache_control: { type: "ephemeral" },
    messages,
    tools: TOOLS,
    // Reusing the container keeps earlier files available, so a document can be revised.
    container: { ...(conversation.containerId ? { id: conversation.containerId } : {}), skills: SKILLS },
    // Bounded context: past the threshold the API replaces older turns with a summary.
    context_management: {
      edits: [{ type: "compact_20260112", trigger: { type: "input_tokens", value: LIMITS.compactTriggerTokens }, instructions: COMPACT_INSTRUCTIONS }],
    },
    betas: ["compact-2026-01-12", ...(model.serverFallback ? ["server-side-fallback-2026-07-01" as const] : [])],
    // If a safety classifier declines, let the API retry on another model.
    ...(model.serverFallback ? { fallbacks: "default" as const } : {}),
  });
  stream.on("text", (delta) => {
    text += delta;
    options.onText?.(text);
  });
  stream.on("streamEvent", (event) => {
    progress.lastEventAt = Date.now();
    if (event.type === "content_block_start") {
      progress.blocks.push(event.content_block.type);
      progress.open = true;
    } else if (event.type === "content_block_stop") progress.open = false;
    else if (event.type === "content_block_delta" && event.delta.type === "input_json_delta") progress.toolInputChars += event.delta.partial_json.length;
    if (event.type === "message_start") usage = event.message.usage;
    else if (event.type === "message_delta") usage = mergeUsage(usage, event.usage);
    // Text and tool calls both show as "typing" until there is a file to send.
    else if (event.type === "content_block_start") options.onAction?.("typing");
  });

  const abort = (reason: "timeout" | "stopped") => {
    cut ??= reason;
    stream.abort();
  };
  const timer = setTimeout(() => abort("timeout"), Math.max(0, options.deadline - Date.now()));
  const stopPoll = options.isStopped
    ? setInterval(() => {
        options.isStopped?.().then(
          (stopped) => stopped && abort("stopped"),
          () => {},
        );
      }, LIMITS.stopPollMs)
    : undefined;

  try {
    const message = await stream.finalMessage();
    usage = message.usage;
    log("model_call", {
      conversation_id: conversation.id,
      model: message.model,
      stop_reason: message.stop_reason,
      ms: Date.now() - started,
      compacted: message.content.some((block) => block.type === "compaction"),
      fast: message.usage.speed === "fast",
    });
    if (message.stop_reason === "refusal") return { kind: "refused", usage };
    return { kind: "done", text, message, usage };
  } catch (err) {
    if (cut) {
      log(cut === "timeout" ? "model_timeout" : "model_stopped", {
        conversation_id: conversation.id,
        ms: Date.now() - started,
        chars: text.length,
        fast,
        // Where the time went: a long tool input means the model was still writing code,
        // a long idle time after a tool call means the code was running, or the stream stalled.
        blocks: progress.blocks.join(","),
        writing: progress.open ? progress.blocks.at(-1) : undefined,
        tool_input_chars: progress.toolInputChars,
        idle_ms: Date.now() - progress.lastEventAt,
      });
      return { kind: cut, text, usage };
    }
    const reason = classifyError(err);
    log("model_error", {
      conversation_id: conversation.id,
      reason,
      error: errorName(err),
      status: err instanceof Anthropic.APIError ? err.status : undefined,
      request_id: err instanceof Anthropic.APIError ? err.requestID : undefined,
      // The API's reason for refusing a request; it names fields, not what a message says.
      detail: err instanceof Anthropic.APIError && err.status !== undefined && err.status >= 400 && err.status < 500 ? err.message.slice(0, 200) : undefined,
    });
    const containerExpired =
      Boolean(conversation.containerId) && err instanceof Anthropic.APIError && (err.status === 400 || err.status === 404) && /container/i.test(err.message);
    const badRequest = reason === "error" && err instanceof Anthropic.APIError && err.status === 400 && !containerExpired;
    // A 404 that is not about the container is about a file the history refers to.
    const missingFile = err instanceof Anthropic.NotFoundError && !containerExpired ? { id: /file_[A-Za-z0-9]+/.exec(err.message)?.[0] } : undefined;
    return { kind: "failed", reason, usage, containerExpired, badRequest, fast, missingFile };
  } finally {
    clearTimeout(timer);
    clearInterval(stopPoll);
  }
}

/** Later stream events repeat only some counters; keep the latest known value of each. */
function mergeUsage(base: UsageLike | null, update: object): UsageLike {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(update)) if (value !== null && value !== undefined) merged[key] = value;
  return merged as UsageLike;
}

export interface Answer {
  /** The final outcome; its text covers every part of a paused and resumed answer. */
  outcome: Outcome;
  /** One entry per API call made, for billing. */
  usages: Array<UsageLike | null>;
  /** Content of each completed response, in order: paused parts, then the final one. */
  parts: Block[][];
  containerId?: string;
  /** True when earlier thinking had to be left out; the stored history should lose it too. */
  droppedThinking?: boolean;
  /** Set when references to a missing file had to be left out; the stored history should lose them too. */
  droppedFiles?: { id?: string };
}

/**
 * A full answer: one model call, plus the follow-up calls needed when a
 * tool-using answer pauses (`pause_turn`) or the code execution container
 * from an earlier turn has expired.
 */
export async function answer(
  deps: ChatDeps,
  conversation: Pick<Conversation, "id" | "model" | "containerId">,
  messages: StoredMessage[],
  options: GenerateOptions,
): Promise<Answer> {
  let sent = [...messages];
  const result: Answer = { outcome: { kind: "failed", reason: "error", usage: null }, usages: [], parts: [], containerId: conversation.containerId };
  let prefix = "";
  let retriedContainer = false;
  let fast = options.fast;
  for (let call = 0; ; call++) {
    const outcome = await generate(deps, { ...conversation, containerId: result.containerId }, sent, {
      ...options,
      fast,
      onText: (text) => options.onText?.(prefix + text),
    });
    result.usages.push(outcome.usage);
    result.outcome = "text" in outcome ? { ...outcome, text: prefix + outcome.text } : outcome;

    if (outcome.kind === "failed" && outcome.containerExpired && !retriedContainer) {
      // Containers expire; the next call gets a fresh one.
      retriedContainer = true;
      result.containerId = undefined;
      log("container_expired", { conversation_id: conversation.id });
      continue;
    }
    if (outcome.kind === "failed" && outcome.fast && outcome.reason !== "credits") {
      // Fast mode has its own rate limit and can be unavailable: go on at normal speed.
      fast = false;
      log("fast_unavailable", { conversation_id: conversation.id });
      continue;
    }
    if (outcome.kind === "failed" && outcome.missingFile && !result.droppedFiles) {
      // The history refers to a file that is gone from the Files API: go on without it.
      result.droppedFiles = outcome.missingFile;
      sent = withoutFiles(sent, outcome.missingFile.id);
      log("files_dropped", { conversation_id: conversation.id, named: Boolean(outcome.missingFile.id) });
      continue;
    }
    if (outcome.kind === "failed" && outcome.badRequest && !result.droppedThinking && hasThinking(sent)) {
      // Thinking from earlier turns is bound to what came before it (system prompt,
      // tools, messages). If any of that changed, the API refuses it: go on without it.
      result.droppedThinking = true;
      sent = withoutThinking(sent);
      log("thinking_dropped", { conversation_id: conversation.id });
      continue;
    }
    if (outcome.kind !== "done") break;
    result.parts.push(outcome.message.content);
    result.containerId = outcome.message.container?.id ?? result.containerId;
    if (outcome.message.stop_reason !== "pause_turn" || call >= LIMITS.maxContinuations) break;
    // Paused mid-answer: send the content back unchanged and let it continue.
    sent.push({ role: "assistant", content: outcome.message.content as Anthropic.Beta.BetaContentBlockParam[] });
    prefix += outcome.text;
  }
  return result;
}

/**
 * What to store after an answer. Normally the new exchange is appended. When
 * the API compacted the conversation, its summary block replaces everything
 * before it, so the stored history shrinks to the summary plus what followed.
 */
export function historyAfter(incoming: StoredMessage, parts: Block[][]): { replace: boolean; messages: StoredMessage[] } {
  const turns = parts
    // A compaction block without a summary means nothing was compacted.
    .map((content) => content.filter((block) => !(block.type === "compaction" && block.content === null)))
    .filter((content) => content.length);
  if (!turns.length) return { replace: false, messages: [] };
  const assistant = (content: Block[]): StoredMessage => ({ role: "assistant", content: content as Anthropic.Beta.BetaContentBlockParam[] });
  const last = turns.findLastIndex((content) => content.some((block) => block.type === "compaction"));
  if (last < 0) return { replace: false, messages: [incoming, ...turns.map(assistant)] };
  const from = turns[last]?.findLastIndex((block) => block.type === "compaction") ?? 0;
  return { replace: true, messages: [assistant(turns[last]?.slice(from) ?? []), ...turns.slice(last + 1).map(assistant)] };
}

/** Files API IDs of the files the model wrote to the container's output directory, in order. */
export function generatedFileIds(parts: Block[][]): string[] {
  const ids = new Set<string>();
  for (const block of parts.flat()) {
    if (block.type !== "bash_code_execution_tool_result" && block.type !== "code_execution_tool_result") continue;
    const outputs = "content" in block.content && Array.isArray(block.content.content) ? block.content.content : [];
    for (const output of outputs) if ("file_id" in output) ids.add(output.file_id);
  }
  return [...ids];
}

/**
 * Sends generated files to the chat as documents. A file rewritten under the
 * same name is sent once, in its last version. The files stay in the Files
 * API for as long as the conversation exists, because its history refers to
 * them and the API refuses a history that names a deleted file.
 */
export async function deliverFiles(deps: ChatDeps, api: Api, target: Target, lang: Lang, fileIds: string[], conversationId: string): Promise<number> {
  if (!fileIds.length) return 0;
  let sent = 0;
  // Remembered first, so they are deleted with the conversation even if sending fails.
  await deps.store.addFiles(conversationId, fileIds);
  {
    const found = await Promise.all(fileIds.map((id) => deps.anthropic.files.retrieveMetadata(id).catch(() => null)));
    const latest = new Map<string, { id: string; size: number }>();
    for (const meta of found) if (meta) latest.set(meta.filename, { id: meta.id, size: meta.size_bytes });
    for (const [filename, file] of [...latest].slice(-LIMITS.maxGeneratedFiles)) {
      try {
        if (file.size > LIMITS.telegramUploadBytes) {
          await sendPlain(api, target, t(lang, "file_too_big_to_send"));
          continue;
        }
        await api.sendChatAction(target.chatId, "upload_document", { message_thread_id: target.threadId }).catch(() => {});
        const response = await deps.anthropic.files.download(file.id);
        const bytes = new Uint8Array(await response.arrayBuffer());
        await withFloodRetry(() =>
          api.sendDocument(target.chatId, new InputFile(bytes, filename), { caption: t(lang, "file_caption"), message_thread_id: target.threadId }),
        );
        sent++;
        log("file_sent", { bytes: bytes.byteLength });
      } catch (err) {
        log("file_send_failed", { error: errorName(err) });
        await sendPlain(api, target, t(lang, "file_send_failed")).catch(() => {});
      }
    }
  }
  return sent;
}

/** A compact line of links to the pages the answer cited, or "" when it cited none. */
export function sourcesLine(lang: Lang, parts: Block[][]): string {
  const links = new Map<string, string>();
  for (const block of parts.flat()) {
    if (block.type !== "text") continue;
    for (const citation of block.citations ?? []) {
      if (citation.type !== "web_search_result_location" || links.has(citation.url)) continue;
      let host: string;
      try {
        const url = new URL(citation.url);
        if (url.protocol !== "https:" && url.protocol !== "http:") continue;
        host = url.hostname.replace(/^www\./, "");
      } catch {
        continue;
      }
      links.set(citation.url, host);
    }
  }
  if (!links.size) return "";
  const safe = (url: string) => url.replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/\s/g, "%20");
  const shown = [...links].slice(0, LIMITS.maxSources).map(([url, host]) => `[${host}](${safe(url)})`);
  return `\n\n${t(lang, "sources")} ${shown.join(" · ")}`;
}

/** Tells the owner that the API credits ran out, once per interval rather than per message. */
export async function notifyOutOfCredits(deps: ChatDeps, api: Api): Promise<void> {
  if (!(await deps.store.claimNotice("out_of_credits", LIMITS.creditsNoticeIntervalSeconds))) return;
  await api
    .sendMessage(deps.config.ownerId, `${deps.config.botName} is out of API credits. Users are told so until credits are added or the billing cycle renews.`)
    .catch((err) => log("owner_notify_failed", { error: errorName(err) }));
}


export interface TurnInput {
  key: ConversationKey;
  userId: number;
  /** The user's message: plain text, or blocks when it carries a photo or file. */
  content: string | Anthropic.Beta.BetaContentBlockParam[];
  /** Files API IDs of the uploads in `content`. */
  fileIds?: string[];
  lang: Lang;
  /** What to call the sender, if known. */
  userName?: string;
  memory?: string;
  isPrivate: boolean;
  /** Epoch ms by which the job must have finished sending. */
  deadline: number;
  /** True for the second attempt at a message, which runs in fast mode. */
  fast?: boolean;
  /** Starts that second attempt as a new job with its own time budget. Resolves false if it could not be started. */
  retryFast?: () => Promise<boolean>;
}

// Two quick messages in one conversation would otherwise read the same history
// and both answer. This orders them within one process; the store's lock
// covers separate instances.
const queues = new Map<string, Promise<void>>();

function inOrder(key: string, job: () => Promise<void>): Promise<void> {
  const run = (queues.get(key) ?? Promise.resolve()).then(job, job);
  const tail = run.catch(() => {}).finally(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  queues.set(key, tail);
  return run;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits for the conversation's lock; another instance may still be answering the previous message. */
async function waitForLock(store: Store, key: string, deadline: number): Promise<boolean> {
  const giveUpAt = Math.min(deadline, Date.now() + LIMITS.lockWaitMs);
  for (;;) {
    if (await store.acquireLock(key, LIMITS.lockTtlSeconds)) return true;
    if (Date.now() + 1000 >= giveUpAt) return false;
    await sleep(1000);
  }
}

/** Handles one user message end to end: budget, history, live preview, final answer, storage. */
export function runTurn(deps: ChatDeps, api: Api, input: TurnInput): Promise<void> {
  const lockKey = conversationKeyString(input.key);
  return inOrder(lockKey, async () => {
    const { store } = deps;
    let retry: string | undefined;
    const target: Target = { chatId: input.key.chatId, threadId: input.key.threadId || undefined };

    const budget = await budgetOf(store, input.userId);
    if (budget.exhausted) {
      log("cap_reached", { user_id: input.userId, cap_usd: budget.capUsd });
      await sendPlain(api, target, t(input.lang, "cap_reached", { cap: usd(budget.capUsd) }));
      await deleteFiles(deps, input.fileIds ?? []);
      return;
    }

    if (!(await waitForLock(store, lockKey, input.deadline))) {
      await sendPlain(api, target, t(input.lang, "still_answering"));
      await deleteFiles(deps, input.fileIds ?? []);
      return;
    }
    try {
      const conversation = await store.getOrCreateConversation(input.key, input.userId);
      await store.addFiles(conversation.id, input.fileIds ?? []);
      const history = await store.getMessages(conversation.id);
      const incoming: StoredMessage = { role: "user", content: withDate(input.content, history) };

      const draftId = Math.floor(Math.random() * 2_000_000_000) + 1;
      const draft = new LiveDraft(
        {
          sendDraft: async (text, mode) => {
            // can_stop shows a Stop button; pressing it reaches us as a separate update.
            const common = { chat_id: target.chatId, message_thread_id: target.threadId, draft_id: draftId, can_stop: true, keep_on_stop: true };
            if (mode === "rich") await api.raw.sendRichMessageDraft({ ...common, rich_message: { markdown: toRichMarkdown(text) } });
            else await api.raw.sendMessageDraft({ ...common, text, ...(mode === "html" ? { parse_mode: "HTML" as const } : {}) });
          },
          sendChatAction: async (action) => {
            await api.sendChatAction(target.chatId, action, { message_thread_id: target.threadId });
          },
        },
        { drafts: input.isPrivate },
      );
      draft.start();

      let result: Answer;
      try {
        result = await answer(deps, conversation, [...history, incoming], {
          deadline: input.deadline,
          fast: input.fast,
          userName: input.userName,
          memory: input.memory,
          onText: (text) => draft.update(text),
          onAction: (action) => draft.setAction(action),
          isStopped: input.isPrivate ? () => store.isStopRequested(lockKey) : undefined,
        });
      } finally {
        draft.stop();
      }
      const { outcome } = result;
      // Keep the stored history in step, so the next message does not fail first.
      if ((result.droppedThinking || result.droppedFiles) && outcome.kind !== "failed") {
        let repaired = history;
        if (result.droppedFiles) repaired = withoutFiles(repaired, result.droppedFiles.id);
        if (result.droppedThinking) repaired = withoutThinking(repaired);
        await store.replaceMessages(conversation.id, repaired);
      }
      for (const usage of result.usages) await recordCharge(store, input.userId, MODELS[conversation.model].id, usage);
      if (result.containerId !== conversation.containerId) await store.setContainer(conversation.id, result.containerId ?? null);

      switch (outcome.kind) {
        case "done": {
          if (outcome.text.trim()) await sendAnswer(api, target, outcome.text + sourcesLine(input.lang, result.parts));
          await deliverFiles(deps, api, target, input.lang, generatedFileIds(result.parts), conversation.id);
          const next = historyAfter(incoming, result.parts);
          if (next.replace) await store.replaceMessages(conversation.id, next.messages);
          else await store.appendMessages(conversation.id, next.messages);
          break;
        }
        case "timeout":
        case "stopped":
          if (outcome.kind === "timeout" && !input.fast && input.retryFast && MODELS[conversation.model].fast) {
            // Out of time at normal speed: start over in fast mode. Nothing of this attempt is sent or stored.
            retry = conversation.id;
            break;
          }
          if (outcome.text.trim()) {
            await sendAnswer(api, target, outcome.text);
            await store.appendMessages(conversation.id, [incoming, { role: "assistant", content: outcome.text }]);
          }
          if (outcome.kind === "timeout") await sendPlain(api, target, t(input.lang, "too_long"));
          break;
        case "refused":
          await sendPlain(api, target, t(input.lang, "refused"));
          break;
        case "failed":
          await sendPlain(api, target, failureText(deps, input.lang, outcome.reason));
          if (outcome.reason === "credits") await notifyOutOfCredits(deps, api);
          break;
      }
    } finally {
      await store.releaseLock(lockKey).catch((err) => log("lock_release_failed", { error: errorName(err) }));
    }
    if (retry) {
      // After the lock is released, so the new job does not wait for this one.
      const started = await (input.retryFast?.() ?? Promise.resolve(false)).catch(() => false);
      log("fast_retry", { conversation_id: retry, started });
      await sendPlain(api, target, t(input.lang, started ? "retrying_fast" : "too_long")).catch(() => {});
    }
  });
}

export function failureText(deps: ChatDeps, lang: Lang, reason: "credits" | "busy" | "error"): string {
  return t(lang, reason === "credits" ? "out_of_credits" : reason, { bot: deps.config.botName });
}

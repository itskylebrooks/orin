import { LIMITS } from "../../config/limits.js";
import { errorName, log } from "../log.js";
import { markdownToTelegramHtml } from "./format.js";
import { isBadRequest, isParseError, retryAfterMs } from "./send.js";
import { splitMarkdown } from "./split.js";

export type ChatAction = "typing" | "upload_document";

/** How a draft is formatted: rich Markdown, the older HTML subset, or plain text. */
export type DraftMode = "rich" | "html" | "plain";

/** The two Telegram calls a live draft needs; injected so it can be tested. */
export interface DraftTransport {
  /** sendRichMessageDraft for "rich" (Markdown), sendMessageDraft otherwise. Empty text shows "Thinking…". */
  sendDraft(text: string, mode: DraftMode): Promise<void>;
  sendChatAction(action: ChatAction): Promise<void>;
}

export interface LiveDraftOptions {
  /** Drafts exist only in private chats; elsewhere only chat actions are sent. */
  drafts: boolean;
  minIntervalMs?: number;
  refreshMs?: number;
  tickMs?: number;
}

/**
 * Shows an answer while it is being written: a throttled live draft in private
 * chats, a typing indicator everywhere else. Never throws; a failed preview
 * must not cost the user the answer.
 */
export class LiveDraft {
  private latest = "";
  private sent: string | null = null;
  private lastSentAt = 0;
  private blockedUntil = 0;
  private sending = false;
  private stopped = false;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private tick: ReturnType<typeof setInterval> | null = null;
  private action: ChatAction = "typing";
  /** Set once Telegram rejects a rich draft; the rest of this answer previews as formatted text. */
  private richFailed = false;
  private readonly minIntervalMs: number;
  private readonly refreshMs: number;

  constructor(
    private readonly transport: DraftTransport,
    private readonly options: LiveDraftOptions,
  ) {
    this.minIntervalMs = options.minIntervalMs ?? LIMITS.draftMinIntervalMs;
    this.refreshMs = options.refreshMs ?? LIMITS.draftRefreshMs;
  }

  /** Shows the "Thinking…" placeholder (or typing) and starts the keep-alive. */
  start(): void {
    if (this.options.drafts) void this.flush(true);
    else void this.sendAction();
    this.tick = setInterval(() => {
      if (!this.options.drafts || this.action !== "typing") void this.sendAction();
      if (this.options.drafts && Date.now() - this.lastSentAt >= this.refreshMs) void this.flush(true);
    }, this.options.tickMs ?? LIMITS.typingIntervalMs);
  }

  /** Replaces the preview with the full answer so far (Markdown). */
  update(markdown: string): void {
    this.latest = markdown;
    if (!this.options.drafts || this.stopped) return;
    this.schedule();
  }

  /** What the user should see while a tool runs. */
  setAction(action: ChatAction): void {
    this.action = action;
    if (action !== "typing") void this.sendAction();
  }

  stop(): void {
    this.stopped = true;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    if (this.tick) clearInterval(this.tick);
    this.flushTimer = null;
    this.tick = null;
  }

  private schedule(): void {
    if (this.flushTimer || this.stopped) return;
    const earliest = Math.max(this.lastSentAt + this.minIntervalMs, this.blockedUntil);
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush(false);
    }, Math.max(0, earliest - Date.now()));
  }

  private async flush(force: boolean): Promise<void> {
    if (this.stopped || this.sending) return;
    if (Date.now() < this.blockedUntil) return;
    // A long answer previews its last message-sized part.
    const text = this.preview();
    if (!force && text === this.sent) return;
    this.sending = true;
    this.lastSentAt = Date.now();
    try {
      await this.send(text);
      this.sent = text;
    } catch (err) {
      const wait = retryAfterMs(err);
      if (wait !== null) this.blockedUntil = Date.now() + wait;
      log("draft_failed", { error: errorName(err), retry_after_ms: wait });
    } finally {
      this.sending = false;
    }
    // Text that arrived during the send still needs to go out.
    if (!this.stopped && this.preview() !== this.sent) this.schedule();
  }

  private preview(): string {
    return splitMarkdown(this.latest, this.richFailed ? undefined : LIMITS.richChars).at(-1) ?? "";
  }

  private async send(text: string): Promise<void> {
    if (text && !this.richFailed) {
      try {
        await this.transport.sendDraft(text, "rich");
        return;
      } catch (err) {
        if (!isBadRequest(err) || retryAfterMs(err) !== null) throw err;
        this.richFailed = true;
        log("rich_draft_fallback", { error: errorName(err) });
      }
    }
    const chunk = splitMarkdown(text).at(-1) ?? "";
    try {
      await this.transport.sendDraft(markdownToTelegramHtml(chunk), "html");
    } catch (err) {
      if (!isParseError(err)) throw err;
      await this.transport.sendDraft(chunk, "plain");
    }
  }

  private async sendAction(): Promise<void> {
    if (this.stopped) return;
    try {
      await this.transport.sendChatAction(this.action);
    } catch (err) {
      log("chat_action_failed", { error: errorName(err) });
    }
  }
}

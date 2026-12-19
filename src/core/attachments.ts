import { toFile } from "@anthropic-ai/sdk";
import type Anthropic from "@anthropic-ai/sdk";
import type { Api } from "grammy";
import type { Message } from "grammy/types";
import { LIMITS } from "../config/limits.js";
import type { ChatDeps } from "./chat.js";
import { errorName, log } from "./log.js";

type Block = Anthropic.Beta.BetaContentBlockParam;

export interface Attachment {
  /** Telegram's file ID. */
  telegramFileId: string;
  name: string;
  mime: string;
  size?: number;
}

export type Built = { ok: true; blocks: Block[]; fileIds: string[] } | { ok: false; reason: "too_large" | "failed" };

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

/** The photo or document carried by a message, if any. Other media kinds are not supported. */
export function attachmentOf(message: Message): Attachment | null {
  const photo = message.photo?.at(-1); // sizes are sorted, largest last
  if (photo) return { telegramFileId: photo.file_id, name: "photo.jpg", mime: "image/jpeg", size: photo.file_size };
  const doc = message.document;
  if (doc) return { telegramFileId: doc.file_id, name: doc.file_name ?? "file", mime: doc.mime_type ?? "application/octet-stream", size: doc.file_size };
  return null;
}

/** How the model receives a file: as an image, as a PDF document, or as a file in the code execution container. */
export function kindOf(attachment: Pick<Attachment, "mime" | "size">): "image" | "pdf" | "container" {
  if (IMAGE_TYPES.has(attachment.mime) && (attachment.size ?? 0) <= LIMITS.imageBytes) return "image";
  if (attachment.mime === "application/pdf") return "pdf";
  return "container";
}

async function downloadFromTelegram(api: Api, token: string, telegramFileId: string): Promise<Uint8Array> {
  const file = await api.getFile(telegramFileId);
  if (!file.file_path) throw new Error("no file path");
  // The URL contains the bot token, so it must never be logged.
  const response = await fetch(`https://api.telegram.org/file/bot${token}/${file.file_path}`);
  if (!response.ok) throw new Error(`download failed with status ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * Moves a Telegram file to Anthropic's Files API and returns the content
 * blocks that show it to the model. The bytes are never stored by the bot.
 */
export async function buildAttachment(deps: ChatDeps, api: Api, attachment: Attachment): Promise<Built> {
  if ((attachment.size ?? 0) > LIMITS.telegramDownloadBytes) return { ok: false, reason: "too_large" };
  const kind = kindOf(attachment);
  const started = Date.now();
  try {
    const bytes = await (deps.downloadFile ?? ((id) => downloadFromTelegram(api, deps.config.telegramToken, id)))(attachment.telegramFileId);
    const uploaded = await deps.anthropic.files.upload({ file: await toFile(bytes, attachment.name, { type: attachment.mime }) });
    log("file_uploaded", { kind, bytes: bytes.byteLength, ms: Date.now() - started });
    const source = { type: "file" as const, file_id: uploaded.id };
    const blocks: Block[] =
      kind === "image"
        ? [{ type: "image", source }]
        : kind === "pdf"
          ? [{ type: "document", source }]
          : [
              { type: "container_upload", file_id: uploaded.id },
              { type: "text", text: `Attached file: ${attachment.name}` },
            ];
    return { ok: true, blocks, fileIds: [uploaded.id] };
  } catch (err) {
    log("file_failed", { kind, error: errorName(err) });
    // Telegram refuses getFile for files over its limit even when no size was announced.
    const tooBig = err instanceof Error && /too big/i.test(err.message);
    return { ok: false, reason: tooBig ? "too_large" : "failed" };
  }
}

/** Deletes uploads from the Files API. Best effort: a leftover file is harmless. */
export async function deleteFiles(deps: ChatDeps, fileIds: string[]): Promise<void> {
  const results = await Promise.allSettled(fileIds.map((id) => deps.anthropic.files.delete(id)));
  const failed = results.filter((result) => result.status === "rejected").length;
  if (fileIds.length) log("files_deleted", { count: fileIds.length - failed, failed });
}

import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface Config {
  telegramToken: string;
  webhookSecret: string;
  ownerId: number;
  anthropicApiKey: string;
  botName: string;
  systemPrompt: string;
  /** Unset in local development: state is then kept in memory only. */
  supabase?: { url: string; serviceRoleKey: string };
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}

export function loadSystemPrompt(botName: string): string {
  const file = process.env.SYSTEM_PROMPT_FILE?.trim() || "prompts/system.md";
  const text = readFileSync(join(process.cwd(), file), "utf8");
  return text.replaceAll("{{BOT_NAME}}", botName).trim();
}

export function loadConfig(): Config {
  const ownerId = Number(required("OWNER_TELEGRAM_ID"));
  if (!Number.isSafeInteger(ownerId)) throw new Error("OWNER_TELEGRAM_ID must be a number");
  const botName = process.env.BOT_NAME?.trim() || "Orin";
  const supabaseUrl = process.env.SUPABASE_URL?.trim();
  // On Vercel nothing survives between invocations without the database.
  if (!supabaseUrl && process.env.VERCEL) required("SUPABASE_URL");
  return {
    telegramToken: required("TELEGRAM_BOT_TOKEN"),
    webhookSecret: required("TELEGRAM_WEBHOOK_SECRET"),
    ownerId,
    anthropicApiKey: required("ANTHROPIC_API_KEY"),
    botName,
    systemPrompt: loadSystemPrompt(botName),
    supabase: supabaseUrl ? { url: supabaseUrl, serviceRoleKey: required("SUPABASE_SERVICE_ROLE_KEY") } : undefined,
  };
}

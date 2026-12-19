import Anthropic from "@anthropic-ai/sdk";
import { type Config, loadConfig } from "./config/env.js";
import { type BotRuntime, createBot } from "./core/bot.js";
import { log } from "./core/log.js";
import { SqlStore } from "./core/sql-store.js";
import { MemoryStore, type Store } from "./core/store.js";
import { supabaseRpc } from "./core/supabase.js";

export interface Runtime extends BotRuntime {
  config: Config;
  store: Store;
}

let runtime: Runtime | undefined;

/** Builds the bot once per process from environment variables. */
export function getRuntime(): Runtime {
  if (runtime) return runtime;
  const config = loadConfig();
  const store: Store = config.supabase
    ? new SqlStore(supabaseRpc(config.supabase.url, config.supabase.serviceRoleKey))
    : new MemoryStore(); // local development without a database: lost on restart
  log("store", { kind: config.supabase ? "supabase" : "memory" });
  const anthropic = new Anthropic({ apiKey: config.anthropicApiKey });
  runtime = { config, store, ...createBot({ config, store, anthropic }) };
  return runtime;
}

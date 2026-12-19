import { createClient } from "@supabase/supabase-js";
import type { Rpc } from "./sql-store.js";

/** Connects with the service role key, which is the only role the schema lets in. */
export function supabaseRpc(url: string, serviceRoleKey: string): Rpc {
  const client = createClient(url, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });
  return async (fn, args) => {
    const { data, error } = await client.rpc(fn, args);
    // The code and function name are enough to debug; the message could quote stored data.
    if (error) throw new DatabaseError(fn, error.code);
    return data;
  };
}

export class DatabaseError extends Error {
  constructor(fn: string, code: string | undefined) {
    super(`Database call ${fn} failed${code ? ` (${code})` : ""}`);
    this.name = "DatabaseError";
  }
}

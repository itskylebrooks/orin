import { PGlite } from "@electric-sql/pglite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Rpc } from "../../src/core/sql-store.js";

/**
 * A real Postgres running in-process, with the project's migrations applied.
 * The roles are the ones Supabase provides.
 */
export async function createDatabase(): Promise<{ db: PGlite; rpc: Rpc }> {
  const db = new PGlite();
  await db.exec("create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;");
  await db.exec("grant usage on schema public to anon, authenticated, service_role;");
  // Supabase grants table access to all three roles by default; the migration must cope with that.
  await db.exec("alter default privileges in schema public grant all on tables to anon, authenticated, service_role;");
  const dir = join(process.cwd(), "supabase/migrations");
  for (const file of readdirSync(dir).sort()) await db.exec(readFileSync(join(dir, file), "utf8"));
  await db.exec("set role service_role");

  // Same contract as Supabase's rpc(): named arguments in, the function's JSON result out.
  const rpc: Rpc = async (fn, args) => {
    const names = Object.keys(args);
    const values = names.map((name) => {
      const value = args[name];
      return value !== null && typeof value === "object" ? JSON.stringify(value) : value;
    });
    const call = names.map((name, i) => `${name} => $${i + 1}`).join(", ");
    const result = await db.query<{ result: unknown }>(`select public.${fn}(${call}) as result`, values);
    return result.rows[0]?.result ?? null;
  };
  return { db, rpc };
}

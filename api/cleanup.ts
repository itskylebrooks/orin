import { handleSchedule } from "@vercel/schedules";
import { errorName, log } from "../src/core/log.js";
import { getRuntime } from "../src/runtime.js";

// Runs once a day (see vercel.json). It has no public URL: only Vercel's
// scheduler can invoke it. Besides deleting expired rows, the daily query
// keeps a free Supabase project from being paused for inactivity.
export const POST = handleSchedule(async () => {
  try {
    await getRuntime().store.prune();
    log("cleanup_done", {});
  } catch (err) {
    log("cleanup_failed", { error: errorName(err) });
    throw err;
  }
});

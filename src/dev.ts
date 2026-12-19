import { ALLOWED_UPDATES } from "./config/limits.js";
import { log } from "./core/log.js";
import { getRuntime } from "./runtime.js";

// Local development with long polling: `npm run dev`.
// Use a separate test bot here. Telegram refuses long polling while a webhook
// is set, and this script deliberately does not remove a webhook for you.
const { bot } = getRuntime();

process.once("SIGINT", () => void bot.stop());
process.once("SIGTERM", () => void bot.stop());

await bot.start({
  allowed_updates: [...ALLOWED_UPDATES],
  onStart: (me) => log("polling_started", { bot_id: me.id }),
});

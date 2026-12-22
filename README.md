# Orin

A private Claude bot for Telegram. A few people you choose chat with Claude through your own Anthropic API key. It is meant to feel like a lightweight claude.ai inside Telegram: streaming answers, a separate conversation per topic, web search, reading photos and files, and real Word and PDF files sent back as documents.

The bot name and system prompt are configuration (`BOT_NAME`, `prompts/system.md`), so a fork is not tied to "Orin".

## Contents

- [Features](#features)
- [Commands](#commands)
- [How it works](#how-it-works)
- [APIs and services](#apis-and-services)
- [Setup](#setup)
- [Customize](#customize)
- [Costs and limits](#costs-and-limits)
- [Data and privacy](#data-and-privacy)
- [Run locally](#run-locally)
- [Update](#update)
- [Troubleshooting](#troubleshooting)
- [Tests](#tests)
- [Layout](#layout)
- [Secrets](#secrets)
- [License](#license)

## Features

- **Streaming.** Answers appear live as a Telegram draft in private chats, with a Stop button. Groups get a typing indicator.
- **Rich messages.** Answers are sent as Telegram rich messages, so tables, headings, nested lists and LaTeX formulas display properly, also while streaming. If Telegram rejects one, the answer goes out as ordinary formatted text instead.
- **Conversations.** Each topic thread is its own conversation; `/new` starts fresh in a chat without topics. Long conversations stay bounded: past a token threshold the API replaces older turns with a summary.
- **Models.** Opus by default; `/model` shows Sonnet, Opus and Haiku as buttons, and the choice is remembered per conversation.
- **Web search** on every conversation, with compact source links under answers that used it.
- **Links.** Send a link and the bot opens the page or PDF and reads it (web fetch). It only opens links from the conversation or from its own search results.
- **Uploads.** Photos are read as images, PDFs as documents, and other files (Word, Excel, CSV and so on) are opened in a code execution sandbox. Captions count as the message text.
- **Documents.** When someone wants something to keep, print or send, the bot writes a real `.docx` or `.pdf` and sends it as a Telegram document.
- **Access control.** Only the owner and people the owner allowed can use the bot, in private chats and in groups. A stranger gets one reply ("This is a private bot.") and the owner gets a message with an **Allow** button. The owner gets at most five such requests an hour; later ones wait in `/users`.
- **Memory.** `/memory` asks you about yourself; a small model (Haiku) turns your answer into a short note, which is stored only when you press **Save**. The note is given to the model in your private chat, never in groups.
- **Spending limits.** The cost of every API call is recorded per user and calendar month, and each user has a monthly cap.

## Commands

Everyone on the allowlist:

| Command | What it does |
|---|---|
| `/new` | Start a fresh conversation |
| `/model` | Show the current model, with buttons to switch |
| `/usage` | Your spending this month and what is left of your cap |
| `/forget` | Buttons to delete this chat, all your chats, or (in the private chat) your memory note; the last two ask first |
| `/memory` | What Orin remembers about you, with buttons to tell it more, edit or clear |
| `/remember <text>` | Add something to that note |

Owner only:

| Command | What it does |
|---|---|
| `/users` | People menu: everyone as a button with this month's spending; a person's card renames them, sets their cap, removes or allows them; **Add person** opens Telegram's contact picker |
| `/adduser <id> [name]` | Allow a user |
| `/removeuser <id>` | Remove a user |
| `/setcap <id> <usd>` | Set a user's monthly cap |
| `/usage` | Also shows totals per user and per model |
| `/broadcast <text>` | Send a message to every allowed user, each in a new topic of their private chat. The message is saved in that conversation, so the bot can answer questions about it there |

## How it works

One message goes through these steps:

1. **Telegram calls the webhook.** `api/telegram.ts` checks the secret header, drops updates it has already seen, answers Telegram with 200 at once and keeps working in the background.
2. **The access gate decides.** The owner and allowed people pass. A stranger gets one reply, and the owner gets an **Allow** button.
3. **The conversation is loaded.** A conversation is one chat plus one topic. Its messages come from the database, and a lock makes sure two answers never run in the same conversation at once.
4. **Attachments are uploaded** to Anthropic's Files API, so the model can read them.
5. **The model answers.** The request carries the system prompt, the person's memory note (private chat only), the date and their name, the conversation, and the tools: web search, web fetch and code execution. The answer streams back.
6. **The answer is shown.** In a private chat it appears live as a draft and is then sent as a rich message. Files the model created are sent as documents.
7. **The turn is saved.** The messages go to the database, and the cost of the call is recorded for that person and month.

A person who is over their cap gets a short notice instead, and the model is not called. In a group, the bot answers only when it is mentioned or replied to. If a request is about to pass Vercel's 300 seconds, the bot starts it once more in fast mode on models that have it (the same model writing faster, at twice the price), as a new function run with its own 300 seconds. Otherwise, or if that also runs out of time, it sends what it has.

## APIs and services

| Service | What it does here |
|---|---|
| [Telegram Bot API](https://core.telegram.org/bots/api), through [grammY](https://grammy.dev) | Receives messages by webhook and sends answers |
| [Claude API](https://platform.claude.com/docs), through `@anthropic-ai/sdk` | Writes the answers |
| [Supabase](https://supabase.com) (Postgres) | Holds all state |
| [Vercel](https://vercel.com) Functions and Schedules | Runs the webhook and the daily cleanup |

**Telegram.** The bot uses a webhook with a secret token, rich messages and live drafts (`sendRichMessage`, `sendRichMessageDraft`), topics in private chats (threaded mode), inline buttons, the contact picker (`request_users`), file download and upload, `createForumTopic` for broadcasts and `deleteForumTopic` for `/forget`. Rich messages and drafts are recent Bot API additions; if Telegram rejects one, the bot falls back to ordinary formatted text.

**Claude.** Every answer is one streaming Messages API request with:

- **Models:** Opus 5.5 by default, Sonnet 5.5 and Haiku 5.5 from `/model`. Haiku also rewrites memory notes.
- **Adaptive thinking** at low effort.
- **Server tools:** web search, web fetch, and code execution with the Word and PDF skills. They run on Anthropic's side, so the bot hosts no sandbox.
- **Files API** for uploads and for the documents the model creates.
- **Prompt caching** on the system prompt and the conversation.
- **Compaction** (beta): past 60,000 input tokens the API replaces older turns with a summary.
- **Refusal fallback** (beta) on Opus and Sonnet.

Compaction and the refusal fallback are beta features, so their names in [src/core/chat.ts](src/core/chat.ts) may need updating when Anthropic changes them.

**Supabase.** Ten tables hold users, conversations, messages, file IDs, memory notes, usage records and short-lived bookkeeping (locks, seen updates, notices, pending answers). The bot reaches them only through SQL functions, using the secret key.

**Vercel.** `api/telegram.ts` is the webhook, with a 300-second limit. `api/cleanup.ts` runs once a day from a schedule in `vercel.json`.

## Setup

You need Node 22 or later, a Telegram account, an Anthropic Console account, and free accounts at Supabase and Vercel.

### 1. Telegram bot

1. Talk to [@BotFather](https://t.me/BotFather), send `/newbot` and follow the prompts. Keep the token it gives you.
2. Find your own numeric Telegram user ID (Telegram's apps do not show it; a "user info" bot will tell you). It goes in `OWNER_TELEGRAM_ID`.
3. Threaded mode (topics in the private chat) is switched on by the setup script in step 5. If that fails, enable it in @BotFather under the bot's settings.

### 2. Anthropic API key

1. Sign in to the [Claude Console](https://platform.claude.com) and create an API key.
2. If you are on a Claude plan that includes monthly API credits, claim them on claude.ai under Settings > Billing by linking the Console organization. Leave auto-reload off if you want the included credits to be a hard ceiling.

When credits run out the API refuses requests; the bot then tells users so and notifies the owner once a day at most. Included credits renew on your billing cycle, which is not necessarily the calendar month that the per-user caps use.

### 3. Database (Supabase)

1. Create a project at [supabase.com](https://supabase.com). The free tier is enough.
2. Open the SQL editor and run each file in [supabase/migrations](supabase/migrations) once, in name order (or use `supabase db push`).
3. From the project's API settings, copy the project URL and a secret (service role) key.

### 4. Deploy (Vercel)

1. Import the repository in Vercel, or run `vercel link` and `vercel deploy --prod` from a checkout. The Hobby plan works: functions may run for 300 seconds.
2. Set these environment variables for Production:

| Variable | Value |
|---|---|
| `TELEGRAM_BOT_TOKEN` | Token from @BotFather |
| `TELEGRAM_WEBHOOK_SECRET` | Any random string, for example from `openssl rand -hex 32` |
| `OWNER_TELEGRAM_ID` | Your numeric Telegram user ID |
| `ANTHROPIC_API_KEY` | Your Console API key |
| `SUPABASE_URL` | Supabase project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase secret (service role) key |
| `BOT_NAME` | Optional, defaults to `Orin` |

3. Redeploy after changing variables.

### 5. Register the webhook

Copy `.env.example` to `.env`, fill in the Telegram values and set `PUBLIC_URL` to your deployment's URL, then:

```bash
npm install
npm run setup:telegram
```

This points Telegram at `/api/telegram` with the secret, sets the command menus (separately for users and for the owner) and turns on threaded mode.

### 6. Add people

Ask each person to open the bot and send any message. They get "This is a private bot." and you get a message with their name, username, ID and an **Allow** button. Press it and they are in. Or open `/users`, press **Add person** and pick them from your contacts; no ID needed. The name you see in `/users` is the one the bot calls them by, and **Rename** changes it. `/adduser <id> [name]` still works.

## Customize

| To change | Edit |
|---|---|
| The bot's name | `BOT_NAME` (environment variable) |
| The system prompt | [prompts/system.md](prompts/system.md); `{{BOT_NAME}}` is replaced with the name. `SYSTEM_PROMPT_FILE` points to another file |
| Models and the default model | [src/config/models.ts](src/config/models.ts) |
| Caps, time zone, search and fetch limits, compaction threshold | [src/config/limits.ts](src/config/limits.ts) |
| Prices used for cost tracking | [src/config/pricing.ts](src/config/pricing.ts) |
| The bot's fixed messages (English and Russian) | [src/core/i18n.ts](src/core/i18n.ts) |
| The command menu in Telegram | [scripts/setup-telegram.ts](scripts/setup-telegram.ts), then `npm run setup:telegram` |

The fixed messages follow the person's Telegram language: Russian for Russian, English for everyone else. The model itself answers in whatever language the person writes.

## Costs and limits

- Prices are in [src/config/pricing.ts](src/config/pricing.ts), taken from Anthropic's pricing page. Web search costs $10 per 1,000 searches on top of tokens.
- The default cap is $100 per user per calendar month in `Europe/Berlin`; change one user's cap from their card in `/users`, or with `/setcap`. At the cap the bot replies politely and stops until the next month.
- The cap, time zone, compaction threshold, search limit and other knobs are in [src/config/limits.ts](src/config/limits.ts). Model IDs are in [src/config/models.ts](src/config/models.ts).
- Telegram limits: bots can download files up to 20 MB and send files up to 50 MB.
- A request that would run past Vercel's 300 seconds is stopped cleanly. On Opus it gets one second attempt in fast mode; after that the bot sends what it has and asks the user to split the request.

## Data and privacy

- Stored: user IDs, names and usernames, conversation messages, each person's memory note if they saved one, and per-call usage records (token counts and cost, never content).
- A memory note is saved only when its owner presses **Save**, is sent to the model only in their private chat, and is cleared from `/memory` or `/forget`.
- Uploaded and generated files go through Anthropic's Files API and are not stored by the bot. The database keeps only their IDs, so they can be deleted together with the conversation they belong to. A conversation's history refers to its files, and the API refuses a history that names a deleted file.
- `/new` and **This chat** under `/forget` delete the current conversation, its messages and its uploaded files. **All chats** does the same for every conversation the user started; it leaves the memory note alone. In a private chat, both also delete the topics themselves in Telegram, with their messages; group topics stay.
- Logs hold IDs, timings, token counts and error names. Message content is never logged.
- Every table has row level security enabled with no policies, and the public API roles have no privileges. Only the bot's service role key gets in.
- A daily schedule (`api/cleanup.ts`) deletes expired rows. That daily query also keeps a free Supabase project from being paused for inactivity.

## Run locally

Local development uses long polling instead of a webhook.

1. Create a separate **test** bot with @BotFather. Long polling does not work while a webhook is set, so do not reuse the production bot.
2. Copy `.env.example` to `.env` and fill it in. Without the two Supabase values, state is kept in memory and lost on restart.
3. Start it:

```bash
npm install
npm run dev
```

## Update

After pulling new code:

1. Run any new files in [supabase/migrations](supabase/migrations), in name order. Do this before deploying, because new code may call new database functions.
2. Deploy: `vercel deploy --prod`, or push if the repository is connected to Vercel.
3. Run `npm run setup:telegram` again if the commands changed.

## Troubleshooting

| Problem | Likely cause and fix |
|---|---|
| The bot does not answer at all | The webhook is not set, or its secret differs from `TELEGRAM_WEBHOOK_SECRET` in Vercel. Run `npm run setup:telegram` with the same secret in `.env`, and redeploy after changing variables |
| "This is a private bot." for you | `OWNER_TELEGRAM_ID` is not your numeric user ID |
| "out of credits for this month" | The Console organization has no API credits left. Add credits or wait for the included ones to renew |
| "You have reached this month's limit" | The person hit their cap. Raise it from their card in `/users` |
| No topics in the private chat | Threaded mode is off. Run the setup script again, or enable it in @BotFather |
| "Something went wrong" | Read the function logs in Vercel. They hold event names, IDs and error names, never message content |
| `npm run dev` receives nothing | A webhook is set on that bot. Use a separate test bot for local development |
| The Supabase project was paused | Free projects pause after a week without activity. The daily cleanup prevents this, so check that the schedule runs in Vercel |

## Tests

```bash
npm run typecheck
npm test
```

The store tests run the real migrations in an in-process Postgres, so they need no database.

## Layout

```
api/telegram.ts      Vercel webhook adapter (secret check, dedup, 200, background work)
api/cleanup.ts       Daily cleanup, run by Vercel's scheduler
src/core/            Bot logic, independent of Vercel
src/config/          Model IDs, prices and limits
src/dev.ts           Long polling for local development
prompts/system.md    System prompt
supabase/migrations/ Database schema and functions
scripts/             Webhook and command registration
tests/
```

Nothing in `src/core` knows about Vercel. To run on a server instead, start `src/dev.ts` (long polling) under a process manager with the same environment variables, and call the store's `prune()` once a day.

## Secrets

Nothing personal belongs in this repository: tokens, keys and Telegram IDs come from environment variables or the database. A gitleaks pre-commit hook (`.githooks/pre-commit`, enabled by `npm install`) and a GitHub Action scan every commit. Install gitleaks first: `brew install gitleaks`.

## License

Orin is open source under the [GNU Affero General Public License, version 3](LICENSE)
(AGPL-3.0-only). Copyright © 2026 Kyle Brooks.

In short: you may use, study, change and share the code, and run your own copy of it. If you
change it and let other people use your version, over a network too, you have to offer them
your source under the same license, and keep the copyright notice.

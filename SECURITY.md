# Security

## Reporting a problem

Please do not open a public issue for a security problem. Use GitHub's private
report form instead: the **Security** tab of this repository, then **Report a
vulnerability**. You will get an answer there.

## What the bot relies on

- The webhook accepts a request only with the secret token that Telegram was given.
- Only the owner and people the owner allowed get answers. Every command and button checks this again.
- The database is reachable only with the secret key, which lives in the host's environment variables. Row level security is on for every table, with no policies.
- Logs hold IDs, timings, counts and error names, never message content.

## Known limits

- The model reads web pages and files that people send it. Text in them can try to steer the answer (prompt injection). The model has no access to other people's conversations, to memory notes outside their owner's private chat, or to any secret.
- Each stranger who writes to the bot causes one access request, and the owner gets at most five of them an hour. The rest wait in the people menu, so many accounts can still fill that list.
- A person's spending is checked before each answer, so one long answer can go slightly over their cap.

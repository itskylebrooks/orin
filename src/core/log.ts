/** Structured logs. Only IDs, timings, counts and error names: never message content. */
export function log(event: string, fields: Record<string, string | number | boolean | null | undefined> = {}): void {
  console.log(JSON.stringify({ event, ...fields }));
}

export function errorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

/**
 * For a Telegram API error, its code and reason ("400 Bad Request: message thread
 * not found"). Quoted parts are cut out, because they can repeat a piece of a message.
 */
export function errorDetail(err: unknown): string | undefined {
  if (!(err instanceof Error) || !("error_code" in err) || !("description" in err)) return undefined;
  return `${String(err.error_code)} ${String(err.description).replace(/"[^"]*"/g, '"…"')}`.slice(0, 160);
}

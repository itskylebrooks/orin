/** Structured logs. Only IDs, timings, counts and error names: never message content. */
export function log(event: string, fields: Record<string, string | number | boolean | null | undefined> = {}): void {
  console.log(JSON.stringify({ event, ...fields }));
}

export function errorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

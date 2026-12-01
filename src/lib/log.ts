/** Structured application logging (owner, 2026-12-01; planning spec ff-platform-integration-spec §7):
 * one JSON line per event through the existing console, no logger library and no metrics tables.
 * Callers pass only non-secret fields: never tokens, headers, request bodies or full payloads. */

/** Field values a log line may carry. */
export type LogValue = string | number | boolean | null;

/** Writes one JSON log line: {ts, level, event, ...fields}; errors go to stderr. */
export function logEvent(event: string, fields: Record<string, LogValue> = {}, level: 'info' | 'warn' | 'error' = 'info'): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, event, ...fields });
  if (level === 'info') console.log(line);
  else console.error(line);
}

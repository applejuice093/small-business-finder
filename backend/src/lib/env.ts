/**
 * Helpers for reading configuration from environment variables.
 */

/**
 * Parses a TCP port number. Returns `fallback` when the value is missing,
 * blank, not an integer, or outside 1-65535, so a typo such as
 * `SMTP_PORT=58 7` cannot turn into NaN further down the stack.
 */
export function parsePort(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const str = value.trim();
  if (!/^\d+$/.test(str)) return fallback;
  const port = Number.parseInt(str, 10);
  return port >= 1 && port <= 65535 ? port : fallback;
}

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

export interface CorsConfig {
  /** True when any origin may call the API (unset, blank or "*"). */
  allowAny: boolean;
  /** Exact origins allowed when allowAny is false. */
  origins: string[];
}

/**
 * Parses CORS_ORIGIN, a comma-separated list such as
 * "http://localhost:5173, https://app.example.com". Trailing slashes are
 * dropped because browsers never send them in the Origin header, so
 * "http://localhost:5173/" would otherwise never match.
 */
export function parseCorsOrigins(value: string | undefined): CorsConfig {
  const origins = (value ?? '*')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  const allowAny = origins.length === 0 || origins.includes('*');
  return { allowAny, origins: allowAny ? [] : origins };
}

/**
 * Small, dependency-free helpers for validating and normalising request input.
 *
 * Express hands query-string values to handlers as `string | string[] | ParsedQs`,
 * so every helper accepts `unknown` and returns a safe, typed value.
 */

export const SORT_ORDERS = ['asc', 'desc'] as const;
export type SortOrder = (typeof SORT_ORDERS)[number];

/**
 * Normalises a user-supplied sort direction. Anything other than "asc"/"desc"
 * (case-insensitive) falls back to the default. The result is safe to splice
 * into an ORDER BY clause because it can only ever be one of two literals.
 */
export function parseSortOrder(value: unknown, fallback: SortOrder = 'desc'): SortOrder {
  if (typeof value !== 'string') return fallback;
  const normalized = value.trim().toLowerCase();
  return (SORT_ORDERS as readonly string[]).includes(normalized) ? (normalized as SortOrder) : fallback;
}

export interface Pagination {
  limit: number;
  page: number;
  offset: number;
}

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;

/**
 * Parses `limit` and `page` query params into safe positive integers.
 * Invalid or missing values fall back to defaults; `limit` is capped at
 * MAX_PAGE_SIZE so a single request cannot pull the whole table.
 */
export function parsePagination(limit: unknown, page: unknown): Pagination {
  const parsedLimit = toPositiveInt(limit) ?? DEFAULT_PAGE_SIZE;
  const safeLimit = Math.min(parsedLimit, MAX_PAGE_SIZE);
  const safePage = toPositiveInt(page) ?? 1;
  return { limit: safeLimit, page: safePage, offset: (safePage - 1) * safeLimit };
}

function toPositiveInt(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const str = String(value).trim();
  if (!/^\d+$/.test(str)) return null;
  const parsed = Number.parseInt(str, 10);
  return parsed >= 1 ? parsed : null;
}

/**
 * Parses a finite number from a string or number. Returns null for empty
 * strings, NaN, Infinity, arrays, objects, etc.
 */
export function parseFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function parseLatitude(value: unknown): number | null {
  const n = parseFiniteNumber(value);
  return n !== null && n >= -90 && n <= 90 ? n : null;
}

export function parseLongitude(value: unknown): number | null {
  const n = parseFiniteNumber(value);
  return n !== null && n >= -180 && n <= 180 ? n : null;
}

/** Most leads a single bulk action may touch, to keep requests bounded. */
export const MAX_BULK_IDS = 500;

/** Longest note (in characters) accepted by POST /leads/:id/notes. */
export const MAX_NOTE_LENGTH = 5000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True when the value is a canonical UUID string (any version). */
export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** Mirrors the `contact_status` enum in schema.sql. */
export const CONTACT_STATUSES = [
  'not_contacted',
  'in_sequence',
  'replied',
  'converted',
  'rejected',
  'unsubscribed',
] as const;
export type ContactStatus = (typeof CONTACT_STATUSES)[number];

export function isContactStatus(value: unknown): value is ContactStatus {
  return typeof value === 'string' && (CONTACT_STATUSES as readonly string[]).includes(value);
}

/** Mirrors the `business_scale` enum in schema.sql. */
export const BUSINESS_SCALES = ['solo', 'small', 'medium', 'large', 'unknown'] as const;
export type BusinessScale = (typeof BUSINESS_SCALES)[number];

export function isBusinessScale(value: unknown): value is BusinessScale {
  return typeof value === 'string' && (BUSINESS_SCALES as readonly string[]).includes(value);
}

/**
 * Escapes the LIKE/ILIKE wildcards `%` and `_` (and the escape character
 * itself) so user input is matched literally. Use with PostgreSQL's default
 * escape character, the backslash.
 */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Parses a boolean query-string flag. Accepts true/false, 1/0 and yes/no
 * (case-insensitive). Returns undefined when the parameter is absent and
 * null when it is present but not a recognisable boolean.
 */
export function parseBooleanParam(value: unknown): boolean | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (['true', '1', 'yes'].includes(normalized)) return true;
  if (['false', '0', 'no'].includes(normalized)) return false;
  return null;
}

/** Columns the leads list can be sorted by (`distance` needs ref_lat/ref_lng). */
export const LEAD_SORT_FIELDS = ['opportunity_score', 'review_count', 'distance', 'created_at'] as const;
export type LeadSortField = (typeof LEAD_SORT_FIELDS)[number];

/**
 * Parses the `sort_by` query param. Missing or blank values fall back to
 * `fallback`; unknown values return null so the API can answer 400 instead
 * of silently sorting by something the client did not ask for.
 */
export function parseLeadSortField(
  value: unknown,
  fallback: LeadSortField = 'opportunity_score'
): LeadSortField | null {
  if (value === undefined) return fallback;
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === '') return fallback;
  return (LEAD_SORT_FIELDS as readonly string[]).includes(normalized)
    ? (normalized as LeadSortField)
    : null;
}

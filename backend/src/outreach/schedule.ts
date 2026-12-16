/** Milliseconds in one day. */
export const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How long (in ms) a sequence step must still wait before it may be sent.
 *
 * Per schema.sql, `wait_days` is the delay after the previous step *or, for
 * the first step, after enrollment*. So the clock starts at the last sent
 * message when there is one, otherwise at `enrolledAt`. Returns 0 when the
 * step is due, when there is no usable timestamp, or for non-positive
 * wait_days.
 */
export function remainingWaitMs(
  waitDays: number,
  lastSentAt: Date | string | null | undefined,
  enrolledAt: Date | string | null | undefined,
  now: number = Date.now()
): number {
  if (!Number.isFinite(waitDays) || waitDays <= 0) return 0;
  const baseline = toTime(lastSentAt) ?? toTime(enrolledAt);
  if (baseline === null) return 0;
  return Math.max(0, baseline + waitDays * DAY_MS - now);
}

function toTime(value: Date | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const t = new Date(value).getTime();
  return Number.isFinite(t) ? t : null;
}

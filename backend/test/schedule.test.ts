import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DAY_MS, remainingWaitMs } from '../src/outreach/schedule.js';

const now = Date.parse('2026-12-16T05:00:00Z');

test('remainingWaitMs counts from the last sent message', () => {
  const lastSent = new Date(now - DAY_MS); // one day ago
  assert.equal(remainingWaitMs(3, lastSent, null, now), 2 * DAY_MS);
  assert.equal(remainingWaitMs(1, lastSent, null, now), 0);
  // The last message wins over the enrollment date.
  assert.equal(remainingWaitMs(2, lastSent, new Date(now - 10 * DAY_MS), now), DAY_MS);
});

test('remainingWaitMs counts the first step from enrollment', () => {
  const enrolled = new Date(now - 12 * 60 * 60 * 1000).toISOString(); // 12 h ago
  assert.equal(remainingWaitMs(1, null, enrolled, now), 12 * 60 * 60 * 1000);
  assert.equal(remainingWaitMs(0, null, enrolled, now), 0);
});

test('remainingWaitMs is 0 for due steps and unusable input', () => {
  assert.equal(remainingWaitMs(2, null, null, now), 0);
  assert.equal(remainingWaitMs(2, 'not a date', undefined, now), 0);
  assert.equal(remainingWaitMs(-1, new Date(now), null, now), 0);
  assert.equal(remainingWaitMs(Number.NaN, new Date(now), null, now), 0);
  assert.equal(remainingWaitMs(1, new Date(now - 5 * DAY_MS), null, now), 0);
});

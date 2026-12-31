import { DateTime } from 'effect';
import { expect, it } from 'effect-rstest';

import { RetailReadWindow } from '../../api/ingress/discovery-transport.ts';

const local = 1_800_000_000_000;
const OFFSETS = [-300_000, -5000, -20, 20, 5000, 300_000];

/** One exchange of 40 ms in which the owner, `ahead` of this process, named an instant 10 ms after the dispatch. */
const exchange = (ahead: number, startedAt = local) => {
  const window = new RetailReadWindow(startedAt, startedAt + 10_000);
  window.dispatchedAt = startedAt;
  window.receivedAt = startedAt + 40;
  const observed = DateTime.makeUnsafe(startedAt + 10 + ahead);
  return { accepted: window.observed(observed), observed, window };
};

it.each(OFFSETS)('takes a fresh answer and ends it on the clock of its owner, %i ms ahead of this process', (ahead) => {
  const { accepted, observed, window } = exchange(ahead);
  expect(accepted).toBe(true);
  expect(window.shorten(DateTime.add(observed, { milliseconds: 1000 }))).toBe(true);
  expect(window.accepts(local + 40)).toBe(true);
  // The owner's second runs from no earlier than the dispatch: it is never longer than the owner gave it.
  expect(window.accepts(local + 999)).toBe(true);
  expect(window.accepts(local + 1010)).toBe(false);
});

it.each(OFFSETS)('refuses an answer that had already ended, its owner %i ms ahead of this process', (ahead) => {
  const { observed, window } = exchange(ahead);
  expect(window.shorten(DateTime.subtract(observed, { milliseconds: 100 }))).toBe(false);
  expect(window.accepts(local + 40)).toBe(false);
});

it.each(OFFSETS)('refuses a later instant its owner cannot have named, its owner %i ms ahead', (ahead) => {
  const { window } = exchange(ahead);
  window.dispatchedAt = local + 100;
  window.receivedAt = local + 140;
  expect(window.observed(DateTime.makeUnsafe(local + 120 + ahead + 1000))).toBe(false);
  expect(window.observed(DateTime.makeUnsafe(local + 120 + ahead - 1000))).toBe(false);
  expect(window.observed(DateTime.makeUnsafe(local + 120 + ahead))).toBe(true);
});

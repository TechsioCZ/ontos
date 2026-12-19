import { describe, expect, it } from 'effect-rstest';

import { dueSlotOf, retryDelayOf } from '../../../src/refresh/policy.ts';
import type { RefreshFacts } from '../../../src/refresh/policy.ts';

/* Why an active target is due, one occasion at a time (#1738, #1739, #1741). */

const NOW = 10_000_000_000;
const MINUTE = 60_000;

const attempt: NonNullable<RefreshFacts['latestAttempt']> = {
  activationEpoch: 2,
  configurationVersion: 3,
  fencingToken: 1,
  generationSequence: 7,
  id: 'attempt-7',
  invalidationSequenceSeen: 4,
  leaseExpiresAt: NOW - MINUTE,
  startedAt: NOW - 20 * MINUTE,
  state: 'COMPLETED',
};

/** A target that never built and has no schedule. */
const unbuilt: RefreshFacts = { activationEpoch: 2, configurationVersion: 3 };
const settled: RefreshFacts = { ...unbuilt, latestAttempt: attempt, nextDueAt: NOW + MINUTE };

const reasonOf = (facts: RefreshFacts) => dueSlotOf(facts, NOW)?.reason;

describe('the due rule', () => {
  it('is not due while nothing changed and the interval has not passed', () => {
    expect(dueSlotOf(settled, NOW)).toBeUndefined();
  });

  it('is due at the interval, and once per interval', () => {
    expect(dueSlotOf({ ...settled, nextDueAt: NOW }, NOW)).toEqual({ reason: 'INTERVAL', slot: `interval:${NOW}` });
    expect(dueSlotOf({ ...unbuilt, latestAttempt: attempt }, NOW)?.slot).toBe('interval:initial');
  });

  it('builds a target that never built in its current epoch', () => {
    expect(dueSlotOf(unbuilt, NOW)?.slot).toBe('bootstrap:2');
    expect(dueSlotOf({ ...settled, activationEpoch: 3 }, NOW)?.slot).toBe('bootstrap:3');
  });

  it('is never due while an attempt runs inside its lease', () => {
    const running = { ...attempt, leaseExpiresAt: NOW + MINUTE, state: 'RUNNING' };
    expect(dueSlotOf({ ...settled, latestAttempt: running, nextDueAt: NOW }, NOW)).toBeUndefined();
  });

  it('recovers an attempt whose lease ran out', () => {
    const abandoned = { ...attempt, state: 'RUNNING' };
    expect(dueSlotOf({ ...settled, latestAttempt: abandoned }, NOW)?.slot).toBe('recovery:attempt-7:1');
  });

  it('is due for an invalidation the last attempt did not see, not for one it recorded itself', () => {
    const stated = { businessIntentKey: 'signal:CONTENT:1:target', sequence: 5 };
    expect(dueSlotOf({ ...settled, invalidation: stated }, NOW)?.slot).toBe('invalidation:5');
    expect(reasonOf({ ...settled, invalidation: { ...stated, sequence: 4 } })).toBeUndefined();
    for (const own of ['continuity:attempt-7', 'no-eligible-items:attempt-7']) {
      expect(reasonOf({ ...settled, invalidation: { businessIntentKey: own, sequence: 5 } })).toBeUndefined();
    }
  });

  it('is due for a newer configuration', () => {
    expect(dueSlotOf({ ...settled, configurationVersion: 4 }, NOW)?.slot).toBe('configuration:4');
  });

  it('announces an unanswered request again only after its delivery had time', () => {
    const openIntent = (age: number) => ({ id: 'intent-1', requestedAt: NOW - age });
    expect(reasonOf({ ...settled, openIntent: openIntent(MINUTE) })).toBeUndefined();
    expect(dueSlotOf({ ...settled, openIntent: openIntent(6 * MINUTE) }, NOW)?.slot).toBe('intent:intent-1');
    // A request older than the last attempt was already read by it.
    expect(reasonOf({ ...settled, openIntent: openIntent(30 * MINUTE) })).toBeUndefined();
  });

  it('rebuilds before the bound the owners stated, even after a build that failed well before it', () => {
    const published = { generationSequence: 7, validUntil: NOW + MINUTE / 2 };
    expect(dueSlotOf({ ...settled, published }, NOW)?.slot).toBe('boundary:7');
    const failed = { ...attempt, generationSequence: 8, state: 'FAILED' };
    expect(dueSlotOf({ ...settled, latestAttempt: failed, published }, NOW)?.slot).toBe('boundary:7');
    // An attempt that started inside the lead of the bound has asked the owners about it.
    const inside = { ...failed, startedAt: published.validUntil - MINUTE };
    expect(reasonOf({ ...settled, latestAttempt: inside, published })).toBeUndefined();
    expect(reasonOf({ ...settled, published: { generationSequence: 7 } })).toBeUndefined();
  });

  it('doubles the wait before each further announcement, up to a bound', () => {
    const unread = { ...attempt, startedAt: NOW - 2000 * MINUTE };
    const reasonAfter = (minutes: number, unanswered: number) =>
      reasonOf({
        ...settled,
        latestAttempt: unread,
        openIntent: { id: 'intent-1', requestedAt: NOW - minutes * MINUTE, unanswered },
      });
    expect(reasonAfter(19, 3)).toBeUndefined();
    expect(reasonAfter(21, 3)).toBe('INTENT');
    // From the seventh unanswered request on the wait stays at 64 times the first.
    expect(reasonAfter(319, 40)).toBeUndefined();
    expect(reasonAfter(321, 40)).toBe('INTENT');
  });

  it('tries a failed build again after a growing wait, four times, then leaves it to the interval', () => {
    expect([1, 2, 3, 4, 5, 0].map((failures) => retryDelayOf(failures))).toEqual([
      MINUTE,
      5 * MINUTE,
      15 * MINUTE,
      60 * MINUTE,
      undefined,
      undefined,
    ]);
  });
});

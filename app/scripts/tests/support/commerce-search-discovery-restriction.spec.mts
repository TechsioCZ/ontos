import { randomUUID } from 'node:crypto';
import { Effect } from 'effect';
import { expect } from 'effect-rstest';
import { runDiscoveryRestriction } from '../../integration/support/commerce-search-discovery-restriction.mts';
import { groupFixture } from './commerce-search-discovery-groups.spec.mts';
import { recoveredWire } from './commerce-search-discovery-lexical.spec.mts';
import { runRecovery } from './commerce-search-discovery-recovery.spec.mts';

type Input = Parameters<typeof runDiscoveryRestriction>[0];
export const runRestriction = Effect.fnUntraced(function* restriction(
  input: Input,
  fault?: 'allow' | 'changed' | 'foreign' | 'stale' | 'malformed' | 'drift',
) {
  const { provide, seen } = recoveredWire();
  const epoch = fault === 'malformed' ? 'missing' : randomUUID();
  const events: string[] = [];
  const result = yield* runDiscoveryRestriction(input, {
    guest: Effect.sync(() => {
      events.push('guest');
      return groupFixture;
    }),
    observeDenied: Effect.sync(() => {
      events.push('denied');
      return fault === 'changed' && events.length === 3 ? randomUUID() : epoch;
    }),
    observeRecovered: () =>
      Effect.sync(() => {
        events.push(`sealed:${seen.size}`);
        return [
          fault === 'stale' ? randomUUID() : epoch,
          fault === 'drift' && seen.size > 0 ? randomUUID() : epoch,
        ] as const;
      }),
    recover: Effect.suspend(() => {
      events.push('recover');
      return runRecovery(fault === 'foreign' ? { ...input, projectionRevision: `${randomUUID()}:3:6:0` } : input);
    }),
    rejectLateAllow: Effect.suspend(() => {
      events.push('reject');
      return fault === 'allow' ? Effect.fail(new Error('Unexpected ALLOW')) : Effect.void;
    }),
  }).pipe(provide);
  expect(events).toEqual(['denied', 'reject', 'denied', 'recover', 'guest', 'sealed:0', 'sealed:21']);
  return result;
});

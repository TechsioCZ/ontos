import { DateTime } from 'effect';

import type { OwnerEvidence } from '../../src/ports/outcomes.ts';

/*
 * TEST-ONLY owner answers for the outcome and public-surface logic. Every answer is written by the test; none comes from a
 * real owner, so a result here is a proof about D27's own judgement and never an integrated PASS.
 */

export const evidence = (owner: OwnerEvidence['owner'], validUntil?: string): OwnerEvidence => {
  const observed: OwnerEvidence = {
    contractVersion: 'test-v1',
    observedAt: DateTime.makeUnsafe('2026-12-11T10:00:00Z'),
    owner,
    reference: `test-${owner.toLowerCase()}`,
  };
  return validUntil === undefined ? observed : { ...observed, validUntil: DateTime.makeUnsafe(validUntil) };
};

export const absent = (owner: OwnerEvidence['owner']) =>
  ({ _tag: 'Absent', evidence: evidence(owner), reason: 'NOT_FOUND' }) as const;
export const down = { _tag: 'Unverifiable', reason: 'OWNER_UNAVAILABLE' } as const;
export const refused = (owner: OwnerEvidence['owner']) =>
  ({ _tag: 'OwnerRefused', evidence: evidence(owner), reason: 'NOT_PERMITTED' }) as const;

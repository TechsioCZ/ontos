import { describe, expect, it } from 'effect-rstest';
import { DateTime, Option } from 'effect';

import { externalCopyInventoryOf } from '../../shared/privacy-owner/outcome.ts';
import { externalCertaintyOf } from '../../src/services/privacy-owner-external-copies.ts';

/**
 * [#1670] What one stored attempt proves about an external copy, and how the known holders are listed. Every provider,
 * account and relationship here is FICTIONAL.
 */

const facts = (state: Parameters<typeof externalCertaintyOf>[0]['state'], reason?: string) => ({
  kinds: [],
  reason,
  state,
  unsettledConflict: false,
});
const certainty = (input: Parameters<typeof externalCertaintyOf>[0]) =>
  Option.getOrUndefined(externalCertaintyOf(input));

describe('the external fact of one attempt', () => {
  it.each([
    ['ACCEPTED', undefined, 'ACCEPTED'],
    // begun and never answered, with or without a permit: nobody knows
    ['PREPARED', undefined, 'POSSIBLE'],
    ['INDETERMINATE', 'timeout', 'POSSIBLE'],
    ['UNAVAILABLE', 'provider_unavailable', 'POSSIBLE'],
    ['REJECTED', 'provider_rejected', 'TRANSMITTED_NOT_ACCEPTED'],
    ['UNAVAILABLE', 'configuration', undefined],
    ['NOT_ATTEMPTED', 'NO_ADAPTER_CONFIGURED', undefined],
    ['NOT_ATTEMPTED', 'CALL_NOT_AUTHORIZED', undefined],
    ['MESSAGE_INVALID', undefined, undefined],
  ] as const)('%s %s: %s', (state, reason, expected) => {
    expect(certainty(facts(state, reason))).toBe(expected);
  });

  it('later evidence settles an unknown answer, and disagreeing evidence leaves it possible', () => {
    expect(certainty({ ...facts('PREPARED'), kinds: ['DELIVERY_FAILED'] })).toBe('ACCEPTED');
    expect(certainty({ ...facts('INDETERMINATE'), kinds: ['NON_ACCEPTANCE_PROVEN'] })).toBe('TRANSMITTED_NOT_ACCEPTED');
    expect(certainty({ ...facts('REJECTED'), kinds: ['ACCEPTANCE_PROVEN'] })).toBe('POSSIBLE');
    expect(certainty({ ...facts('INDETERMINATE'), kinds: ['NON_ACCEPTANCE_PROVEN'], unsettledConflict: true })).toBe(
      'POSSIBLE',
    );
  });
});

describe('the known holders', () => {
  it('keeps a possible effect whose provider no stored fact names, as an unresolved holder', () => {
    expect(externalCopyInventoryOf([{ observedAtMillis: 0 }], 'provider-b')).toMatchObject([
      { holderRef: 'step-22-provider:unresolved', relationship: 'HISTORICAL_TRANSPORT', unresolvedHolder: true },
    ]);
  });

  it('never derives a relationship from the provider key, and keeps two relationships of one provider apart', () => {
    const fact = [{ observedAtMillis: 0, providerKey: 'provider-a' }];
    expect(externalCopyInventoryOf(fact)[0]).not.toHaveProperty('processingRelationshipRef');
    expect(
      externalCopyInventoryOf(fact, undefined, [
        { processingRelationshipRef: 'FICTIONAL-r1', providerKey: 'provider-a', validFromMillis: 0 },
        { processingRelationshipRef: 'FICTIONAL-r2', providerKey: 'provider-a', validFromMillis: 0 },
        { processingRelationshipRef: 'FICTIONAL-other', providerKey: 'provider-z', validFromMillis: 0 },
      ]).map(({ processingRelationshipRef }) => processingRelationshipRef),
    ).toStrictEqual(['FICTIONAL-r1', 'FICTIONAL-r2']);
  });

  it('uses the disclosure time even when the callback arrives in the next relationship (#2382)', () => {
    const providerKey = 'resend:account-x:production';
    const disclosure = {
      attemptRef: 'attempt-a',
      certainty: 'ACCEPTED',
      dataKinds: ['MESSAGE_CONTENT'],
      intentRef: 'intent-a',
      preparedAt: DateTime.makeUnsafe(199),
    } as const;
    const copies = externalCopyInventoryOf(
      [{ disclosure, observedAtMillis: 250, providerKey }],
      'other:account-y:production',
      [
        { processingRelationshipRef: 'original', providerKey, validFromMillis: 100, validUntilMillis: 200 },
        { processingRelationshipRef: 'replacement', providerKey, validFromMillis: 200 },
      ],
    );
    expect(copies).toMatchObject([
      {
        disclosures: [disclosure],
        processingRelationshipRef: 'original',
        relationship: 'PRIOR_PROVIDER',
        unresolvedHolder: false,
      },
    ]);
  });

  it('applies a relationship only to its own period and leaves the rest an unresolved holder', () => {
    const relationship = {
      processingRelationshipRef: 'FICTIONAL-r1',
      providerKey: 'provider-a',
      validFromMillis: 100,
      validUntilMillis: 200,
    };
    const holdersAt = (observedAtMillis: number) =>
      externalCopyInventoryOf([{ observedAtMillis, providerKey: 'provider-a' }], undefined, [relationship]).map(
        ({ processingRelationshipRef, unresolvedHolder }) => [processingRelationshipRef, unresolvedHolder],
      );
    expect(holdersAt(100)).toStrictEqual([['FICTIONAL-r1', false]]);
    for (const outside of [99, 200]) {
      expect(holdersAt(outside)).toStrictEqual([[undefined, true]]);
    }
  });
});

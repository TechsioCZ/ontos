import {
  CartDiagnosticRecordSchema,
  countDistinctEffects,
  diagnosticOfAcceptance,
  diagnosticOfFailure,
  diagnosticOfPartialRead,
} from '@app/commerce-cart-contracts/domain/cart-diagnostics';
import { decideCartDisclosure, redactVerdictsFor } from '@app/commerce-cart-contracts/domain/cart-disclosure';
import type { CartResponsePath } from '@app/commerce-cart-contracts/domain/cart-disclosure';
import { DateTime, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { cartRefValue, tenantId, verdictsOf } from '../support/cart-draft-fixture.ts';

const paths: readonly CartResponsePath[] = ['ERROR', 'PARTIAL', 'READ', 'REPLAY', 'WRITE_RESULT'];

describe('read versus prepare on every response path (#1979)', () => {
  it('gives a read-only or prepare-only Principal only what its own right allows, on every path', () => {
    for (const path of paths) {
      expect(decideCartDisclosure({ kind: 'PRINCIPAL', prepare: true, read: false }, path)).toBe(
        path === 'READ' ? 'NOTHING' : 'ACKNOWLEDGEMENT_ONLY',
      );
      expect(decideCartDisclosure({ kind: 'PRINCIPAL', prepare: false, read: true }, path)).toBe(
        path === 'READ' ? 'CONTENT' : 'NOTHING',
      );
      expect(decideCartDisclosure({ kind: 'PRINCIPAL', prepare: true, read: true }, path)).toBe('CONTENT');
      expect(decideCartDisclosure({ kind: 'PRINCIPAL', prepare: false, read: false }, path)).toBe('NOTHING');
    }
  });

  it('gives a Guest content only with valid continuity and nobody else anything', () => {
    for (const path of paths) {
      expect(decideCartDisclosure({ continuity: 'VALID', kind: 'GUEST' }, path)).toBe('CONTENT');
      expect(decideCartDisclosure({ continuity: 'INVALID', kind: 'GUEST' }, path)).toBe('NOTHING');
      expect(decideCartDisclosure({ kind: 'STOREFRONT_CLIENT_ONLY' }, path)).toBe('NOTHING');
      expect(decideCartDisclosure({ kind: 'OTHER_BUYER_OF_SAME_COUNTERPARTY' }, path)).toBe('NOTHING');
      expect(decideCartDisclosure({ kind: 'TECHNICAL_WORKER' }, path)).toBe('NOTHING');
    }
  });

  it('follows a revocation after the write: the replay is decided by the grants that hold now', () => {
    const atWrite = decideCartDisclosure({ kind: 'PRINCIPAL', prepare: true, read: true }, 'WRITE_RESULT');
    const atReplay = decideCartDisclosure({ kind: 'PRINCIPAL', prepare: true, read: false }, 'REPLAY');
    expect([atWrite, atReplay]).toEqual(['CONTENT', 'ACKNOWLEDGEMENT_ONLY']);
  });

  it('strips the occurrence a verdict names unless the caller may see the content', () => {
    const verdicts = verdictsOf([
      {
        occurrenceId: 'a0000000-0000-4000-8000-000000000001',
        outcome: 'REJECTED',
        owner: 'ASSORTMENT',
        reason: 'NOT_PURCHASABLE',
      },
      { outcome: 'UNVERIFIABLE', owner: 'PRICING', reason: 'OWNER_UNAVAILABLE' },
    ]);
    expect(redactVerdictsFor('CONTENT', verdicts)).toBe(verdicts);
    for (const disclosure of ['ACKNOWLEDGEMENT_ONLY', 'NOTHING'] as const) {
      const redacted = redactVerdictsFor(disclosure, verdicts);
      expect(redacted.every((verdict) => !('occurrenceId' in verdict))).toBe(true);
      expect(redacted.map(({ owner }) => owner)).toEqual(['ASSORTMENT', 'PRICING']);
    }
  });
});

const base = {
  actorKind: 'RETAIL',
  observedAt: DateTime.makeUnsafe('2026-12-21T10:00:00.000Z'),
  operation: 'ADD',
  requestRef: 'corr-1',
  tenantId,
} as const;
const effectA = 'b0000000-0000-4000-8000-00000000000a';
const effectB = 'b0000000-0000-4000-8000-00000000000b';

describe('Cart operation diagnostics without sensitive content (#1980)', () => {
  it('tells apart an accepted change, a replay, a conflict, a rejection and an unconfirmed effect', () => {
    const accepted = diagnosticOfAcceptance(
      { ...base, cartRef: cartRefValue, effectIdentity: effectA },
      { replayed: false, revision: 3 },
    );
    const replay = diagnosticOfAcceptance(
      { ...base, cartRef: cartRefValue, effectIdentity: effectA, requestRef: 'corr-2' },
      { replayed: true, revision: 3 },
    );
    const conflict = diagnosticOfFailure(
      { ...base, expectedRevision: 2 },
      { code: 'cart_revision_conflict', verdicts: [] },
    );
    const rejected = diagnosticOfFailure(base, {
      code: 'cart_change_rejected',
      verdicts: verdictsOf([
        {
          occurrenceId: 'a0000000-0000-4000-8000-000000000001',
          outcome: 'REJECTED',
          owner: 'ASSORTMENT',
          reason: 'NOT_PURCHASABLE',
        },
      ]),
    });
    const unconfirmed = diagnosticOfFailure(base, { code: 'cart_population_unavailable', verdicts: [] });
    expect([accepted, replay, conflict, rejected, unconfirmed].map(({ classification }) => classification)).toEqual([
      'ACCEPTED',
      'REPLAY',
      'CONFLICT',
      'REJECTED',
      'UNCONFIRMED',
    ]);
    expect(conflict).not.toHaveProperty('resultingRevision');
    expect(rejected).toMatchObject({ owner: 'ASSORTMENT', reason: 'OWNER_REJECTED' });
    expect(unconfirmed.reason).toBe('STORAGE_UNAVAILABLE');
    // a refusal before any identification invents no Cart, no actor revision and no effect identity
    expect(diagnosticOfFailure(base, { code: 'cart_authority_denied', verdicts: [] })).not.toHaveProperty('cartRef');
    for (const record of [accepted, replay, conflict, rejected, unconfirmed]) {
      expect(Schema.is(CartDiagnosticRecordSchema)(record)).toBe(true);
    }
  });

  it('counts effects by identity, not requests: two correlations of one effect are one, two intentional adds are two', () => {
    const one = diagnosticOfAcceptance({ ...base, effectIdentity: effectA }, { replayed: false, revision: 2 });
    const retried = diagnosticOfAcceptance(
      { ...base, effectIdentity: effectA, requestRef: 'corr-9' },
      { replayed: true, revision: 2 },
    );
    const second = diagnosticOfAcceptance(
      { ...base, effectIdentity: effectB, requestRef: 'corr-10' },
      { replayed: false, revision: 3 },
    );
    expect(countDistinctEffects([one, retried])).toBe(1);
    expect(countDistinctEffects([one, retried, second])).toBe(2);
    expect(countDistinctEffects([diagnosticOfFailure(base, { code: 'cart_revision_conflict', verdicts: [] })])).toBe(0);
  });

  it('names the unavailable owner of a partial read instead of a business verdict', () => {
    expect(diagnosticOfPartialRead({ ...base, operation: 'READ' }, 'AVAILABILITY')).toMatchObject({
      classification: 'PARTIAL_READ',
      owner: 'AVAILABILITY',
      reason: 'OWNER_UNAVAILABLE',
    });
  });

  it('has no field that can hold a secret, price, selection or free text, and refuses an unsafe reference', () => {
    const fields = Object.keys(CartDiagnosticRecordSchema.fields).join(',');
    expect(fields).not.toMatch(/token|session|voucher|price|amount|selection|text|message|payload|body/iu);
    expect(
      Schema.is(CartDiagnosticRecordSchema)({
        ...diagnosticOfFailure(base, { code: 'cart_revision_conflict', verdicts: [] }),
        requestRef: 'Bearer abc def',
      }),
    ).toBe(false);
  });
});

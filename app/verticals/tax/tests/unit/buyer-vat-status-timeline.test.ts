import { DateTime } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  buyerVatStatusAt,
  buyerVatStatusHead,
  evaluateBuyerVatStatusIntent,
} from '../../src/domain/buyer-vat-status-timeline.ts';
import type { BuyerVatStatusIntent, BuyerVatStatusRevision } from '../../src/domain/buyer-vat-status-timeline.ts';

const at = (iso: string) => DateTime.makeUnsafe(iso);
const declared = (
  revision: number,
  status: 'NON_PAYER' | 'VAT_PAYER',
  validFrom: string,
  validTo?: string,
): BuyerVatStatusRevision => ({
  kind: 'DECLARED',
  revision,
  status,
  validFrom: at(validFrom),
  validTo: validTo === undefined ? undefined : at(validTo),
});
const withdrawn = (revision: number): BuyerVatStatusRevision => ({ kind: 'WITHDRAWN', revision });
const NOW = at('2026-07-01T00:00:00.000Z');

const declare = (expectedCurrentRevision: number, validFrom = '2026-06-01T00:00:00.000Z', validTo?: string) =>
  ({
    action: 'declare',
    expectedCurrentRevision,
    validFrom: at(validFrom),
    validTo: validTo === undefined ? undefined : at(validTo),
  }) satisfies BuyerVatStatusIntent;
const withdraw = (expectedCurrentRevision: number) =>
  ({ action: 'withdraw', expectedCurrentRevision }) satisfies BuyerVatStatusIntent;
const evaluate = (intent: BuyerVatStatusIntent, revisions: readonly BuyerVatStatusRevision[]) =>
  evaluateBuyerVatStatusIntent({ intent, operationTime: NOW, revisions });

describe('buyer VAT status at an instant', () => {
  it('nothing declared is a missing fact, never a non-payer', () => {
    expect(buyerVatStatusAt([], NOW)).toStrictEqual({ reason: 'NOT_DECLARED', state: 'MISSING' });
    expect(buyerVatStatusHead([])).toBe(0);
  });

  it('the latest revision supersedes the earlier ones, whatever the order of the input', () => {
    const revisions = [
      declared(2, 'NON_PAYER', '2026-03-01T00:00:00.000Z'),
      declared(1, 'VAT_PAYER', '2026-01-01T00:00:00.000Z'),
    ];
    expect(buyerVatStatusAt(revisions, NOW)).toStrictEqual({ revision: 2, state: 'DECLARED', status: 'NON_PAYER' });
    expect(buyerVatStatusHead(revisions)).toBe(2);
  });

  it('a withdrawal, an expiry and a start in the future are each a missing fact; the validity is half-open', () => {
    expect(buyerVatStatusAt([declared(1, 'VAT_PAYER', '2026-01-01T00:00:00.000Z'), withdrawn(2)], NOW)).toStrictEqual({
      reason: 'WITHDRAWN',
      state: 'MISSING',
    });
    const bounded = [declared(1, 'VAT_PAYER', '2026-01-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z')];
    expect(buyerVatStatusAt(bounded, at('2026-06-30T23:59:59.999Z'))).toMatchObject({ state: 'DECLARED' });
    expect(buyerVatStatusAt(bounded, NOW)).toStrictEqual({ reason: 'EXPIRED', state: 'MISSING' });
    expect(buyerVatStatusAt(bounded, at('2025-12-31T23:59:59.999Z'))).toStrictEqual({
      reason: 'NOT_YET_VALID',
      state: 'MISSING',
    });
  });

  it('a history that is not the contiguous 1..n has no head and conflicts', () => {
    const gap = [
      declared(1, 'VAT_PAYER', '2026-01-01T00:00:00.000Z'),
      declared(3, 'NON_PAYER', '2026-01-01T00:00:00.000Z'),
    ];
    expect(buyerVatStatusAt(gap, NOW)).toStrictEqual({ reason: 'CONFLICTING', state: 'MISSING' });
    const duplicate = [
      declared(1, 'VAT_PAYER', '2026-01-01T00:00:00.000Z'),
      declared(1, 'NON_PAYER', '2026-01-01T00:00:00.000Z'),
    ];
    expect(buyerVatStatusAt(duplicate, NOW)).toStrictEqual({ reason: 'CONFLICTING', state: 'MISSING' });
  });
});

describe('evaluating a declaration intent', () => {
  it('accepts the next revision on the current basis and rejects a stale basis first', () => {
    expect(evaluate(declare(0), [])).toStrictEqual({ revision: 1, verdict: 'ACCEPTED' });
    const one = [declared(1, 'VAT_PAYER', '2026-01-01T00:00:00.000Z')];
    expect(evaluate(declare(1), one)).toStrictEqual({ revision: 2, verdict: 'ACCEPTED' });
    expect(evaluate(declare(0), one)).toStrictEqual({ verdict: 'STALE_BASIS' });
    // A stale caller learns that, not the rule its own stale view would break.
    expect(evaluate(declare(0, '2026-08-01T00:00:00.000Z'), one)).toStrictEqual({ verdict: 'STALE_BASIS' });
  });

  it('rejects an empty validity and a start that has not begun', () => {
    expect(evaluate(declare(0, '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z'), [])).toStrictEqual({
      reason: 'VALID_TO_NOT_AFTER_VALID_FROM',
      verdict: 'REJECTED',
    });
    expect(evaluate(declare(0, '2026-07-01T00:00:00.001Z'), [])).toStrictEqual({
      reason: 'VALID_FROM_IN_THE_FUTURE',
      verdict: 'REJECTED',
    });
    expect(evaluate(declare(0, '2026-07-01T00:00:00.000Z'), [])).toStrictEqual({ revision: 1, verdict: 'ACCEPTED' });
  });

  it('withdraws only a live declaration', () => {
    expect(evaluate(withdraw(0), [])).toStrictEqual({ reason: 'NOTHING_TO_WITHDRAW', verdict: 'REJECTED' });
    const one = [declared(1, 'VAT_PAYER', '2026-01-01T00:00:00.000Z')];
    expect(evaluate(withdraw(1), one)).toStrictEqual({ revision: 2, verdict: 'ACCEPTED' });
    expect(evaluate(withdraw(2), [...one, withdrawn(2)])).toStrictEqual({
      reason: 'NOTHING_TO_WITHDRAW',
      verdict: 'REJECTED',
    });
  });
});

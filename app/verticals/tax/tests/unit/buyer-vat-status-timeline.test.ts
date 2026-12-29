import { DateTime } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import type { BuyerVatStatusSource } from '../../shared/actions/buyer-vat-status-declaration.ts';
import {
  buyerVatStatusAt,
  buyerVatStatusAuthorityAt,
  buyerVatStatusHead,
  evaluateBuyerVatStatusIntent,
} from '../../src/domain/buyer-vat-status-timeline.ts';
import type {
  BuyerVatStatusIntent,
  BuyerVatStatusRevision,
  BuyerVatStatusSourceHandover,
} from '../../src/domain/buyer-vat-status-timeline.ts';

const at = (iso: string) => DateTime.makeUnsafe(iso);
/** When a fixture revision was stored, unless a test places it in another source period. */
const RECORDED = '2026-01-15T00:00:00.000Z';
const declared = (
  revision: number,
  status: 'NON_PAYER' | 'VAT_PAYER',
  validFrom: string,
  validTo?: string,
  stated: { readonly recordedAt?: DateTime.Utc; readonly source?: BuyerVatStatusSource } = {},
): BuyerVatStatusRevision => ({
  kind: 'DECLARED',
  recordedAt: stated.recordedAt ?? at(RECORDED),
  revision,
  source: stated.source ?? 'ONTOS_MANUAL',
  status,
  validFrom: at(validFrom),
  validTo: validTo === undefined ? undefined : at(validTo),
});
const withdrawn = (revision: number, recordedAt: string = RECORDED): BuyerVatStatusRevision => ({
  kind: 'WITHDRAWN',
  recordedAt: at(recordedAt),
  revision,
  source: 'ONTOS_MANUAL',
});
const handover = (source: BuyerVatStatusSource, since: string): BuyerVatStatusSourceHandover => ({
  since: at(since),
  source,
});
const NOW = at('2026-07-01T00:00:00.000Z');
const periodEnd = (moment: DateTime.Utc | undefined) => (moment === undefined ? 'OPEN' : DateTime.formatIso(moment));
/** The source period of an instant as `[source, since, until]`, an open end shown as `OPEN`. */
const periodAt = (handovers: readonly BuyerVatStatusSourceHandover[], instant: DateTime.Utc) => {
  const { since, source, until } = buyerVatStatusAuthorityAt(handovers, instant);
  return [source, periodEnd(since), periodEnd(until)];
};

const declare = (expectedCurrentRevision: number, validFrom = '2026-06-01T00:00:00.000Z', validTo?: string) =>
  ({
    action: 'declare',
    expectedCurrentRevision,
    validFrom: at(validFrom),
    validTo: validTo === undefined ? undefined : at(validTo),
  }) satisfies BuyerVatStatusIntent;
const withdraw = (expectedCurrentRevision: number) =>
  ({ action: 'withdraw', expectedCurrentRevision }) satisfies BuyerVatStatusIntent;
const evaluate = (
  intent: BuyerVatStatusIntent,
  revisions: readonly BuyerVatStatusRevision[],
  handovers: readonly BuyerVatStatusSourceHandover[] = [],
) => evaluateBuyerVatStatusIntent({ handovers, intent, operationTime: NOW, revisions });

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

describe('the single source of the buyer VAT status (#2395)', () => {
  const TO_ERP = '2026-03-01T00:00:00.000Z';
  const BACK_TO_MANUAL = '2026-05-01T00:00:00.000Z';

  it('manual administration holds without a handover, and a handover opens and closes its period', () => {
    expect(periodAt([], NOW)).toStrictEqual(['ONTOS_MANUAL', 'OPEN', 'OPEN']);
    const handovers = [handover('ONTOS_MANUAL', BACK_TO_MANUAL), handover('ERP_VIA_SYMMY', TO_ERP)];
    expect(periodAt(handovers, at('2026-02-28T23:59:59.999Z'))).toStrictEqual(['ONTOS_MANUAL', 'OPEN', TO_ERP]);
    // The handover moment belongs to the new source.
    expect(periodAt(handovers, at(TO_ERP))).toStrictEqual(['ERP_VIA_SYMMY', TO_ERP, BACK_TO_MANUAL]);
    expect(periodAt(handovers, NOW)).toStrictEqual(['ONTOS_MANUAL', BACK_TO_MANUAL, 'OPEN']);
  });

  it('after a handover to the ERP the earlier manual declaration still answers before it and never after it', () => {
    const revisions = [declared(1, 'VAT_PAYER', '2026-01-01T00:00:00.000Z')];
    const handovers = [handover('ERP_VIA_SYMMY', TO_ERP)];
    expect(buyerVatStatusAt(revisions, at('2026-02-15T00:00:00.000Z'), handovers)).toStrictEqual({
      revision: 1,
      state: 'DECLARED',
      status: 'VAT_PAYER',
    });
    // Unknown is never a non-payer and the manual declaration never stands in for the ERP.
    expect(buyerVatStatusAt(revisions, at(TO_ERP), handovers)).toStrictEqual({
      reason: 'NOT_DELIVERED_BY_SOURCE',
      state: 'MISSING',
    });
    expect(buyerVatStatusAt([], NOW, handovers)).toStrictEqual({ reason: 'NOT_DELIVERED_BY_SOURCE', state: 'MISSING' });
  });

  it('a statement of the ERP answers only within the ERP period', () => {
    const erp = declared(1, 'NON_PAYER', '2026-03-01T00:00:00.000Z', undefined, {
      recordedAt: at('2026-03-02T00:00:00.000Z'),
      source: 'ERP_VIA_SYMMY',
    });
    const handovers = [handover('ERP_VIA_SYMMY', TO_ERP), handover('ONTOS_MANUAL', BACK_TO_MANUAL)];
    expect(buyerVatStatusAt([erp], at('2026-04-01T00:00:00.000Z'), handovers)).toStrictEqual({
      revision: 1,
      state: 'DECLARED',
      status: 'NON_PAYER',
    });
    // Back under manual administration nothing is declared yet: the ERP statement does not carry over.
    expect(buyerVatStatusAt([erp], NOW, handovers)).toStrictEqual({ reason: 'NOT_DECLARED', state: 'MISSING' });
    // An ERP statement recorded outside an ERP period is never taken, even while the ERP holds.
    const delayed = declared(1, 'VAT_PAYER', '2026-01-01T00:00:00.000Z', undefined, { source: 'ERP_VIA_SYMMY' });
    expect(buyerVatStatusAt([delayed], at('2026-04-01T00:00:00.000Z'), handovers)).toStrictEqual({
      reason: 'NOT_DELIVERED_BY_SOURCE',
      state: 'MISSING',
    });
  });

  it('a return to manual administration starts without a status and the earlier period keeps its own', () => {
    const handovers = [handover('ERP_VIA_SYMMY', TO_ERP), handover('ONTOS_MANUAL', BACK_TO_MANUAL)];
    const before = declared(1, 'VAT_PAYER', '2026-01-01T00:00:00.000Z');
    const after = declared(2, 'NON_PAYER', '2026-05-01T00:00:00.000Z', undefined, {
      recordedAt: at('2026-05-02T00:00:00.000Z'),
    });
    expect(buyerVatStatusAt([before], NOW, handovers)).toStrictEqual({ reason: 'NOT_DECLARED', state: 'MISSING' });
    expect(buyerVatStatusAt([before, after], NOW, handovers)).toStrictEqual({
      revision: 2,
      state: 'DECLARED',
      status: 'NON_PAYER',
    });
    expect(buyerVatStatusAt([before, after], at('2026-02-01T00:00:00.000Z'), handovers)).toStrictEqual({
      revision: 1,
      state: 'DECLARED',
      status: 'VAT_PAYER',
    });
  });

  it('refuses a manual declaration or withdrawal while the ERP holds, whatever its basis', () => {
    const erpNow = [handover('ERP_VIA_SYMMY', TO_ERP)];
    const one = [declared(1, 'VAT_PAYER', '2026-01-01T00:00:00.000Z')];
    for (const [intent, revisions] of [
      [declare(0), []],
      [declare(1), one],
      [declare(0), one],
      [withdraw(1), one],
    ] as const) {
      expect(evaluate(intent, revisions, erpNow)).toStrictEqual({
        reason: 'SOURCE_NOT_AUTHORITATIVE',
        verdict: 'REJECTED',
      });
    }
    // A handover that has not happened yet leaves manual administration in charge until its moment.
    expect(evaluate(declare(1), one, [handover('ERP_VIA_SYMMY', '2026-07-01T00:00:00.001Z')])).toStrictEqual({
      revision: 2,
      verdict: 'ACCEPTED',
    });
  });

  it('after a return to manual administration a declaration continues the history and only it can be withdrawn', () => {
    const handovers = [handover('ERP_VIA_SYMMY', TO_ERP), handover('ONTOS_MANUAL', BACK_TO_MANUAL)];
    const before = declared(1, 'VAT_PAYER', '2026-01-01T00:00:00.000Z');
    expect(evaluate(withdraw(1), [before], handovers)).toStrictEqual({
      reason: 'NOTHING_TO_WITHDRAW',
      verdict: 'REJECTED',
    });
    expect(evaluate(declare(1), [before], handovers)).toStrictEqual({ revision: 2, verdict: 'ACCEPTED' });
    const after = declared(2, 'NON_PAYER', '2026-05-01T00:00:00.000Z', undefined, {
      recordedAt: at('2026-05-02T00:00:00.000Z'),
    });
    expect(evaluate(withdraw(2), [before, after], handovers)).toStrictEqual({ revision: 3, verdict: 'ACCEPTED' });
  });
});

it('uses the receipt effective at the requested instant even after a later ERP correction', () => {
  const handovers = [handover('ERP_VIA_SYMMY', '2026-01-01T00:00:00Z')];
  const erp = { recordedAt: NOW, source: 'ERP_VIA_SYMMY' as const };
  const revisions = [
    declared(2, 'VAT_PAYER', '2026-06-01T00:00:00Z', undefined, erp),
    declared(1, 'NON_PAYER', '2026-05-01T00:00:00Z', undefined, erp),
  ];
  expect(buyerVatStatusAt(revisions, at('2026-05-31T23:59:59Z'), handovers)).toEqual({
    revision: 1,
    state: 'DECLARED',
    status: 'NON_PAYER',
  });
  expect(buyerVatStatusAt(revisions, at('2026-06-01T00:00:00Z'), handovers)).toEqual({
    revision: 2,
    state: 'DECLARED',
    status: 'VAT_PAYER',
  });
});

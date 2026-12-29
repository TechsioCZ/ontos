import { Effect, Schema } from 'effect';
import { Digest } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { FAILURE_DETAIL_MAX_BYTES } from '../../../src/database/schema.ts';
import { OfferSelectionSchema } from '../../../src/domain/items.ts';
import {
  REPORT_ENTRIES_PER_LIST,
  boundedText,
  capReport,
  fitDiagnostics,
  operatorSafeText,
} from '../../../src/lifecycle/diagnostics.ts';
import { resolveFact } from '../../../src/offers/projection.ts';

const notes = (prefix: string, total: number) =>
  Array.from({ length: total }, (_, index) => ({ key: `${prefix}-${index}`, reason: 'NOT_PUBLIC' }));

it('keeps a report within the bound, in order, and counts what the cut removed across every list', () => {
  const { report, truncated } = capReport({
    ended: [{ cause: 'WITHDRAWN', key: 'offer-1' }],
    ineligible: notes('i', REPORT_ENTRIES_PER_LIST + 5),
    missing: notes('m', REPORT_ENTRIES_PER_LIST),
    withheld: notes('h', REPORT_ENTRIES_PER_LIST * 2),
    withoutLastmod: [],
  });
  expect(report.ineligible).toHaveLength(REPORT_ENTRIES_PER_LIST);
  expect(report.ineligible[0]?.key).toBe('i-0');
  expect(report.ineligible.at(-1)?.key).toBe(`i-${REPORT_ENTRIES_PER_LIST - 1}`);
  expect(report.missing).toHaveLength(REPORT_ENTRIES_PER_LIST);
  expect(report.withheld).toHaveLength(REPORT_ENTRIES_PER_LIST);
  expect(report.ended).toHaveLength(1);
  expect(truncated).toBe(5 + REPORT_ENTRIES_PER_LIST);
});

it('leaves a short report as it is and does not invent a list the builder did not state', () => {
  const short = { ineligible: notes('i', 2), missing: [], withoutLastmod: notes('w', 1) };
  const { report, truncated } = capReport(short);
  expect(report).toEqual(short);
  expect(Object.keys(report).toSorted()).toEqual(['ineligible', 'missing', 'withoutLastmod']);
  expect(truncated).toBe(0);
});

it('also cuts the collisions and the unmatched rules, and keeps what the builder already counted as left out', () => {
  const { report, truncated } = capReport({
    collisions: notes('c', REPORT_ENTRIES_PER_LIST + 3),
    ineligible: [],
    missing: [],
    omitted: { collisions: 10, withheld: 7 },
    unmatchedRules: notes('u', REPORT_ENTRIES_PER_LIST + 2),
    withheld: notes('h', REPORT_ENTRIES_PER_LIST + 1),
    withoutLastmod: [],
  });
  expect(report.collisions).toHaveLength(REPORT_ENTRIES_PER_LIST);
  expect(report.unmatchedRules).toHaveLength(REPORT_ENTRIES_PER_LIST);
  expect(report.withheld).toHaveLength(REPORT_ENTRIES_PER_LIST);
  // The cut and the builder's own count add up, in the total and in the copy's own statement of what its lists left out.
  expect(truncated).toBe(3 + 2 + 1 + 10 + 7);
  expect(report.omitted).toEqual({ collisions: 13, unmatchedRules: 2, withheld: 8 });
});

const longNotes = (total: number) =>
  Array.from({ length: total }, (_, index) => ({
    detail: 'd'.repeat(500),
    key: `${String(index)}-${'k'.repeat(1990)}`,
    reason: 'R'.repeat(100),
  }));

it('fits the stored diagnostics to the bound of the column however long the report is, and counts what it dropped', () => {
  const oversized = {
    collisions: longNotes(200),
    fieldNotes: longNotes(200),
    ineligible: longNotes(200),
    missing: longNotes(200),
    omitted: { ineligible: 5 },
    unmatchedRules: longNotes(200),
    withheld: longNotes(200),
    withoutLastmod: longNotes(200),
  };
  const fitted = fitDiagnostics({ code: 'C', detail: 'x'.repeat(2000), report: oversized });
  const text = JSON.stringify(fitted.stored);
  expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(FAILURE_DETAIL_MAX_BYTES);
  expect(fitted.stored['reportTruncated']).toBe(fitted.truncated);
  expect(fitted.truncated).toBeGreaterThan(0);
  expect(fitted.report?.withheld?.length ?? 0).toBeLessThan(200);
  // Everything that is not in the stored report is counted: 7 lists of 200 plus the builder's 5.
  const kept = Object.values(fitted.report ?? {}).reduce<number>(
    (sum, value) => sum + (Array.isArray(value) ? value.length : 0),
    0,
  );
  expect(kept + fitted.truncated).toBe(7 * 200 + 5);
});

it('stores a short report and the leak kinds as they are, and nothing for a diagnostic that has no report', () => {
  const short = { ineligible: notes('i', 2), missing: [], withoutLastmod: [] };
  expect(fitDiagnostics({ code: 'C', detail: 'for the operator', report: short })).toEqual({
    report: short,
    stored: { code: 'C', detail: 'for the operator', report: short, reportTruncated: 0 },
    truncated: 0,
  });
  const refused = fitDiagnostics({ leaks: [{ count: 2, kind: 'ADDRESS_NOT_APPROVED' }] });
  expect(refused.report).toBeUndefined();
  expect(refused.stored).toEqual({ leaks: [{ count: 2, kind: 'ADDRESS_NOT_APPROVED' }] });
  expect(refused.truncated).toBe(0);
});

it('makes every stored text one PostgreSQL accepts: no NUL and no half of a surrogate pair, also after a cut', () => {
  // The cut falls in the middle of the emoji.
  expect(boundedText('ab\u{1F600}', 3)).toBe('ab\uFFFD');
  const text = 'x\u0000y\uD800';
  const { stored } = fitDiagnostics({
    code: text,
    detail: text,
    report: { ineligible: [{ key: text, reason: text }], missing: [], withoutLastmod: [] },
  });
  expect(stored).toMatchObject({
    code: 'x\uFFFDy\uFFFD',
    detail: 'x\uFFFDy\uFFFD',
    report: { ineligible: [{ key: 'x\uFFFDy\uFFFD', reason: 'x\uFFFDy\uFFFD' }] },
  });
});

it('leaves out a report that cannot fit even without entries, and still says how many it had', () => {
  const fitted = fitDiagnostics({
    code: 'C',
    detail: 'd',
    report: {
      ineligible: notes('i', 3),
      missing: [],
      registrationScopeKey: 's'.repeat(FAILURE_DETAIL_MAX_BYTES),
      withoutLastmod: [],
    },
  });
  expect(fitted.stored).toEqual({ code: 'C', detail: 'd', reportTruncated: 3 });
  expect(fitted.report).toBeUndefined();
});

it('withholds a text that carries an address, a host or a credential, in the stop and in every note', () => {
  const unsafe = [
    'GET https://prices.example/v1 failed',
    'connect ECONNREFUSED 10.1.2.3:5432',
    'no answer from pricing.svc',
    'refused: access_token=abc123secret',
    'Authorization: Bearer abcdef1234567890',
  ];
  expect(unsafe.map(operatorSafeText)).toEqual(unsafe.map(() => '[withheld]'));
  expect(operatorSafeText('the owner states a price of zero')).toBe('the owner states a price of zero');

  const [leak = ''] = unsafe;
  const note = [{ detail: leak, key: 'item-a', reason: 'INDETERMINATE' }];
  const { report, stored } = fitDiagnostics({
    detail: leak,
    report: { fieldNotes: note, ineligible: note, missing: note, withheld: note, withoutLastmod: note },
  });
  expect(stored).toMatchObject({ detail: '[withheld]' });
  expect(report?.missing).toEqual([{ detail: '[withheld]', key: 'item-a', reason: 'INDETERMINATE' }]);
  expect(Object.values(report ?? {}).flat()).toHaveLength(5);
  expect(JSON.stringify(stored)).not.toContain('prices.example');
});

it.layer(Digest.layerWebCrypto)((suite) => {
  suite.effect('copies no text of an unverifiable port answer into the reason a build stops for', () =>
    Effect.gen(function* portText() {
      const selection = yield* Schema.decodeUnknownEffect(OfferSelectionSchema)({
        productId: '00000000-0000-4000-8000-000000000001',
        quantity: { amount: '1', unit: 'piece' },
        variantId: '00000000-0000-4000-8000-000000000002',
      });
      const stopped = yield* Effect.flip(
        resolveFact(
          'PRICE',
          { _tag: 'Unverifiable', detail: 'token=abc123secret', reason: 'OWNER_UNAVAILABLE' },
          selection,
        ),
      );
      expect(stopped).toMatchObject({ cause: 'PRICE is unverifiable (OWNER_UNAVAILABLE)' });
    }),
  );
});

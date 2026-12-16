import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import {
  decodeGuestSearchFenceRow,
  guestSearchFenceVerdict,
} from '@app/catalog-selection-contracts/guest-search-fence';
import { DateTime, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

const incarnation = 'aca5a2c2-7a87-4a2d-b885-b8494233fa38';
const tenantId = '742759dd-c524-4674-962f-fbb4c53098d5';
const nextBoundary = '2026-01-02T00:00:00.000000Z';
const now = DateTime.makeUnsafe('2026-01-01T00:00:00Z');
const expected = Schema.decodeUnknownSync(CatalogSearchBasisSchema)({
  incarnation,
  inventoryEpoch: '9007199254740992',
  locale: 'en',
  nextBoundary,
  schemaVersion: '1',
  sourceEpoch: '7',
  tenantId,
});
const pending = { oldestImpactAt: DateTime.toEpochMillis(now) - 1, productIds: [] };
const drafts = { ...pending, draftInsertCount: 2 };
const row = {
  fence: { assignments: 3, hierarchy: 4 },
  impacts: drafts,
  incarnation,
  inventoryEpoch: '9007199254740994',
  nextBoundary,
  sourceEpoch: '13',
};
const verdict = <Input>(input: Input, instant = now) =>
  decodeGuestSearchFenceRow(input).pipe(
    Option.flatMap((decoded) => guestSearchFenceVerdict(decoded, expected, instant)),
    Option.getOrUndefined,
  );

it('keeps Guest current for a complete draft batch without changing the inventory basis', () => {
  expect(verdict(row)).toEqual({ classificationBasis: 'assignments:3;hierarchy:4', searchBasis: 'CURRENT' });
  expect(
    verdict({
      ...row,
      impacts: { ...drafts, draftInsertCount: 1 },
      inventoryEpoch: '9007199254740993',
      sourceEpoch: '10',
    })?.searchBasis,
  ).toBe('CURRENT');
});

it('keeps ordinary exact, mixed catch-up and missing suffix verdicts', () => {
  expect(
    verdict({ ...row, impacts: null, inventoryEpoch: expected.inventoryEpoch, sourceEpoch: expected.sourceEpoch })
      ?.searchBasis,
  ).toBe('CURRENT');
  expect(verdict({ ...row, impacts: { ...pending, productIds: [incarnation] } })).toMatchObject({
    catchUp: { productIds: [incarnation] },
    searchBasis: 'STALE',
  });
  expect(verdict({ ...row, impacts: pending })?.searchBasis).toBe('STALE');
  expect(verdict({ ...row, impacts: null })).toEqual({
    classificationBasis: 'assignments:3;hierarchy:4',
    searchBasis: 'STALE',
  });
});

it('rejects a different incarnation or changed, missing or expired edge', () => {
  for (const change of [
    { incarnation: tenantId },
    { nextBoundary: null },
    { nextBoundary: '2026-01-02T00:00:00.000001Z' },
  ]) {
    expect(verdict({ ...row, ...change })).toEqual({
      classificationBasis: 'assignments:3;hierarchy:4',
      searchBasis: 'STALE',
    });
  }
  expect(verdict(row, DateTime.makeUnsafe('2026-01-02T00:00:00Z'))?.searchBasis).toBe('STALE');
});

it('does not promote inconsistent counters, presented products or impossible times', () => {
  for (const change of [
    { sourceEpoch: '6' },
    { sourceEpoch: '7' },
    { sourceEpoch: '9' },
    { sourceEpoch: '14' },
    { inventoryEpoch: '9007199254740993' },
    { inventoryEpoch: '9007199254740995' },
    { impacts: { ...drafts, productIds: [incarnation] } },
    { impacts: { ...drafts, oldestImpactAt: -1 } },
    { impacts: { ...drafts, oldestImpactAt: DateTime.toEpochMillis(now) + 1 } },
  ]) {
    expect(verdict({ ...row, ...change })).toEqual({
      classificationBasis: 'assignments:3;hierarchy:4',
      searchBasis: 'STALE',
    });
  }
});

it('fails closed on malformed or incomplete owner evidence', () => {
  for (const draftInsertCount of [0, -1, 1.5, 334, 1001, '2', null]) {
    expect(verdict({ ...row, impacts: { ...drafts, draftInsertCount } })).toBeUndefined();
  }
  for (const change of [
    { fence: null },
    { sourceEpoch: '-1' },
    { impacts: { ...drafts, extra: true } },
    { impacts: { draftInsertCount: 2 } },
    { tenantId },
  ]) {
    expect(verdict({ ...row, ...change })).toBeUndefined();
  }
});

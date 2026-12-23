import { describe, expect, it } from 'effect-rstest';
import { commerceAcceptanceScenariosH } from '../search-evidence/inventory-h.mts';
import {
  basketRef,
  completeWithdrawal,
  exactBasketFacets,
  stableCompanyRevisions,
  withdrawalCases,
} from '../search-evidence/withdrawal.mts';

describe('buyer withdrawal', () => {
  it('rejects a hidden-only bucket even with a count of one', () => {
    expect(exactBasketFacets({ items: [], state: 'ready' })).toBe(true);
    expect(exactBasketFacets({ state: 'unavailable' })).toBe(true);
    expect(
      exactBasketFacets({ items: [{ kind: 'values', values: [{ count: 1, value: 'hidden' }] }], state: 'ready' }),
    ).toBe(false);
  });
  it('rechecks the last serving lane after the last answer', () => {
    const lanes = ['cs:b', 'cs:c', 'en:b', 'en:c'];
    expect(stableCompanyRevisions(lanes, lanes, lanes)).toBe(true);
    expect(stableCompanyRevisions(lanes, lanes, [...lanes.slice(0, 3), 'en:new'])).toBe(false);
  });
  it('requires every buyer, locale, phase and route with exact visible records and counts', () => {
    const rows = withdrawalCases.map(({ locale, records, route, variant }) => {
      const fields = {
        fixtureRecordRefs: records.map(basketRef),
        httpStatus: 200,
        sampleCount: records.length,
        withdrawal: {
          answerKind: (
            { 'product-searches': 'listing', 'search-suggestions': 'suggestions', searches: 'full' } as const
          )[route],
          requestRoute: route,
          titleLocale: locale,
        },
      };
      return { fields: route === 'product-searches' ? { ...fields, total: records.length } : fields, variant };
    });
    expect(rows).toHaveLength(24);
    expect(
      commerceAcceptanceScenariosH
        .filter(({ entry }) => entry.fixtureId === 'company-baskets')
        .map(({ entry }) => entry.variant),
    ).toEqual(rows.map(({ variant }) => variant));
    expect(completeWithdrawal(rows)).toBe(true);
    // Swap only the claims, retaining every variant exactly once and all measured fields.
    for (const [first, second] of [
      ['cs-CZ', 'en-US'],
      ['before-searches', 'before-search-suggestions'],
    ] as const) {
      const swapped = rows.map(({ fields, variant }) => ({
        fields,
        variant: variant.includes(first) ? variant.replace(first, second) : variant.replace(second, first),
      }));
      expect(completeWithdrawal(swapped)).toBe(false);
    }
    expect(completeWithdrawal(rows.slice(0, -1))).toBe(false);
    expect(
      completeWithdrawal(
        rows.map((row, index) =>
          index === 23 ? { ...row, fields: { ...row.fields, fixtureRecordRefs: [basketRef('private-b')] } } : row,
        ),
      ),
    ).toBe(false);
    expect(
      completeWithdrawal(
        rows.map((row, index) => (index === 21 ? { ...row, fields: { ...row.fields, total: 2 } } : row)),
      ),
    ).toBe(false);
  });
});

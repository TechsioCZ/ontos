import { DateTime } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { currencyEligible } from '../../src/market-admin/currency-eligibility.ts';
import { currencyTarget } from '@app/commerce-market-catalog/currency-target';

const { legalEntityId, storefrontId, tenantId } = currencyTarget;
const input = { legalEntityId, marketId: 'selected', tenantId };
const observedAt = DateTime.makeUnsafe(1000);
const membership = {
  effectivePeriod: { startsAt: observedAt },
  marketRef: { resourceId: input.marketId, tenantId },
  sellingLegalEntityRef: { resourceId: legalEntityId, tenantId },
};
const market = { ...membership, channels: ['B2C'], lifecycle: 'ACTIVE' };
const link = { ...membership, channel: 'B2C', storefrontRef: { appId: storefrontId, tenantId } };
const catalog = { associations: [link], markets: [market], observedAt };

describe('currency consent visibility', () => {
  it('requires current membership for the selected market, independent of code and locale', () => {
    expect(currencyEligible(input, catalog)).toBe(true);
    expect(currencyEligible(input)).toBe(false);
    expect(currencyEligible({ ...input, marketId: 'other' }, catalog)).toBe(false);
    expect(currencyEligible(input, { ...catalog, associations: [] })).toBe(false);
    expect(currencyEligible(input, { ...catalog, associations: [link, link] })).toBe(false);
  });
  it('excludes inactive markets and out-of-period definitions or links', () => {
    expect(currencyEligible(input, { ...catalog, markets: [{ ...market, lifecycle: 'SUSPENDED' }] })).toBe(false);
    for (const effectivePeriod of [
      { startsAt: DateTime.makeUnsafe(1001) },
      { endsAt: observedAt, startsAt: DateTime.makeUnsafe(0) },
    ]) {
      expect(currencyEligible(input, { ...catalog, markets: [{ ...market, effectivePeriod }] })).toBe(false);
      expect(currencyEligible(input, { ...catalog, associations: [{ ...link, effectivePeriod }] })).toBe(false);
    }
  });
  it('checks both sellers and the selected company', () => {
    const sellingLegalEntityRef = { resourceId: 'other', tenantId };
    expect(currencyEligible({ ...input, legalEntityId: 'other' }, catalog)).toBe(false);
    expect(currencyEligible(input, { ...catalog, markets: [{ ...market, sellingLegalEntityRef }] })).toBe(false);
    expect(currencyEligible(input, { ...catalog, associations: [{ ...link, sellingLegalEntityRef }] })).toBe(false);
  });
  it('excludes another storefront or tenant', () => {
    for (const storefrontRef of [
      { appId: 'other', tenantId },
      { appId: storefrontId, tenantId: 'other' },
    ]) {
      expect(currencyEligible(input, { ...catalog, associations: [{ ...link, storefrontRef }] })).toBe(false);
    }
  });
  it('requires B2C on both sides', () => {
    expect(currencyEligible(input, { ...catalog, markets: [{ ...market, channels: ['B2B'] }] })).toBe(false);
    expect(currencyEligible(input, { ...catalog, associations: [{ ...link, channel: 'B2B' }] })).toBe(false);
  });
});

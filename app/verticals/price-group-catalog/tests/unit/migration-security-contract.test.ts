import { expect, it } from 'effect-rstest';

import { comparePriceGroupCatalog } from '../../src/database/catalog.ts';
import { PRICE_GROUP_CATALOG_TABLE_INVENTORY } from '../../src/database/schema.ts';

it('exact catalog comparison rejects missing and unexpected tables', () => {
  const exact = PRICE_GROUP_CATALOG_TABLE_INVENTORY.map((table) => `price_group_catalog.${table}`);
  expect(comparePriceGroupCatalog(exact)).toEqual({ missing: [], unexpected: [] });
  expect(
    comparePriceGroupCatalog(exact.filter((table) => table !== 'price_group_catalog.gateway_assertion_redemptions')),
  ).toEqual({
    missing: ['price_group_catalog.gateway_assertion_redemptions'],
    unexpected: [],
  });
  expect(comparePriceGroupCatalog([...exact, 'price_group_catalog.unowned'])).toEqual({
    missing: [],
    unexpected: ['price_group_catalog.unowned'],
  });
});

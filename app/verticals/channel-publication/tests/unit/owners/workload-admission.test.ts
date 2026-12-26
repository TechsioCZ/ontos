import { expect, it } from 'effect-rstest';
import { ownerReadDestinations } from '../../../src/owners/requirements.ts';

it('pins the admitted schema version of every owner read, including the three batch price inputs', () => {
  const versions = Object.entries(ownerReadDestinations).map(([name, { provider }]) => [name, provider.schemaVersion]);
  expect(Object.fromEntries(versions)).toEqual({
    addresses: '1',
    application: '1',
    assortment: '1',
    availability: '1',
    catalog: '1',
    contentChanges: '1',
    contentPublished: '1',
    contentSet: '1',
    dispatchTime: '1',
    grossPrice: '2',
    market: '1',
    marketDiscovery: '1',
    minimumQuantity: '1',
    offerPrice: '2',
    retentionRules: '1',
    taxCategory: '2',
  });
});

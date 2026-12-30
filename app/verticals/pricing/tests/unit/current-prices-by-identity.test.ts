import { ReadHandlerNotFound, ReadHandlerUnavailable } from '@app/core-runtime';
import { PriceIdentityKeySchema } from '@app/pricing-contracts/domain/price-definition';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { CurrentPricesByIdentityRequestSchema } from '../../shared/apis/current-prices-by-identity.ts';
import { currentPricesByIdentityPersistenceForScope } from '../../src/persistence/current-prices-by-identity-persistence.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = 'a5500000-0000-4000-8000-000000000001';
const scope = {
  authMethod: 'system' as const,
  correlationId: 'current-prices-by-identity',
  legalEntityId: 'a5500000-0000-4000-8000-000000000002',
  principalId: 'a5500000-0000-4000-8000-000000000003',
  tenantId,
};
const catalogRef = (resourceType: string) => ({
  moduleId: 'commerce.catalog',
  resourceId: 'a5500000-0000-4000-8000-000000000004',
  resourceType,
  tenantId,
});
const key = Schema.decodeUnknownSync(PriceIdentityKeySchema)({
  catalogSelection: {
    productRef: catalogRef('commerce.catalog.product'),
    variantRef: catalogRef('commerce.catalog.variant'),
  },
  commercialScope: { channelId: 'B2C', marketId: 'cz', sellingLegalEntityId: scope.legalEntityId },
  currencyCode: 'CZK',
  priceGroupSelector: { kind: 'NO_GROUP' },
  unitBasis: { quantity: '1', unitRef: catalogRef('commerce.catalog.product-unit') },
});
const keys = [key];

const serviceReturning = (payload: { readonly results: readonly object[] }) =>
  currentPricesByIdentityPersistenceForScope({ invoke: () => Effect.succeed([{ payload }]) }, scope);

describe('current prices by identity read boundary', () => {
  it('takes between one and a hundred exact keys', () => {
    const accepts = Schema.is(CurrentPricesByIdentityRequestSchema);
    expect(accepts({ keys: [] })).toBe(false);
    expect(accepts({ keys: Array.from({ length: 100 }, () => key) })).toBe(true);
    expect(accepts({ keys: Array.from({ length: 101 }, () => key) })).toBe(false);
  });

  it.effect('refuses a key of another selling legal entity before reading storage', () =>
    Effect.gen(function* foreignScope() {
      const service = yield* serviceReturning({ results: [] });
      const foreignKey = {
        ...key,
        commercialScope: { ...key.commercialScope, sellingLegalEntityId: 'a5500000-0000-4000-8000-000000000099' },
      };
      expect(yield* service.read({ keys: [foreignKey] }).pipe(Effect.flip)).toBeInstanceOf(ReadHandlerNotFound);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('answers each requested key in order or is unavailable', () =>
    Effect.gen(function* boundResults() {
      const absent = { results: [{ identityKey: key, outcome: 'ABSENT' }] };
      expect(yield* (yield* serviceReturning(absent)).read({ keys })).toEqual(absent);
      const missing = yield* serviceReturning({ results: [] });
      expect(yield* missing.read({ keys }).pipe(Effect.flip)).toBeInstanceOf(ReadHandlerUnavailable);
    }).pipe(withStandInDatabaseClock),
  );
});

import type { PublicMinimumQuantityRequest } from '@app/commerce-customer-context-contracts/public-minimum-quantity';
import type { OperationalScope } from '@app/core-runtime';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { DateTime, Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { CustomerCommercePolicyAdministrationRejected } from '../../shared/domain/customer-commerce-policy-administration.ts';
import { runPublicMinimumQuantity } from '../../src/api/public-minimum-quantity.read.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const id = (digit: number) => `${String(digit).repeat(8)}-1111-4111-8111-111111111111`;
const input: PublicMinimumQuantityRequest = {
  channelId: 'B2C',
  commerceMarketId: id(2),
  productId: id(3),
  storefrontId: 'shop',
  unit: { divisible: false, ruleRevision: 1, step: '1', unitId: id(4) },
  variantId: id(5),
};
const person: OperationalScope = {
  authContextRef: 'session:public-minimum-quantity',
  authMethod: 'session',
  correlationId: 'public-minimum-quantity',
  legalEntityId: id(6),
  principalId: id(7),
  tenantId: id(8),
};

const readFailure = (scope: OperationalScope) => {
  const unavailable = new CustomerCommercePolicyAdministrationRejected({
    code: 'PERSISTENCE_UNAVAILABLE',
    reason: 'Rules unavailable',
    retryable: true,
  });
  const { transaction } = makeExecutionStandIn(
    {},
    {
      answers: {},
      operationAt: DateTime.makeUnsafe('2030-01-01T00:00:00.000Z'),
      services: () => ({ readCurrentCommerceQuantityRules: () => Effect.fail(unavailable) }),
    },
  );
  return runPublicMinimumQuantity(input, { scope, transaction }).pipe(
    Effect.flip,
    Effect.map((failure) => failure._tag),
  );
};

it.effect('admits a person with a session, and no key or system principal without a delivery', () =>
  Effect.gen(function* publicMinimumAdmission() {
    expect(yield* readFailure(person)).toBe('ReadHandlerUnavailable');
    for (const authMethod of ['api_key', 'system'] as const) {
      expect(yield* readFailure({ ...person, authMethod })).toBe('ReadPermissionDenied');
    }
    const { legalEntityId: _seller, ...tenantWide } = person;
    expect(yield* readFailure(tenantWide)).toBe('ReadPermissionDenied');
  }).pipe(withStandInDatabaseClock),
);

import type { PublicMinimumQuantityRequest } from '@app/commerce-customer-context-contracts/public-minimum-quantity';
import type { OperationalScope } from '@app/core-runtime';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { DateTime, Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { runPublicMinimumQuantity } from '../../src/api/public-minimum-quantity.read.ts';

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

/** Whether the read got as far as the owner's rules; the store behind it holds none to answer with. */
const admitted = (scope: OperationalScope) => {
  const { transaction } = makeExecutionStandIn(
    {},
    {
      answers: {},
      operationAt: DateTime.makeUnsafe('2030-01-01T00:00:00.000Z'),
      services: () => ({ readCurrentCommerceQuantityRules: () => Effect.die('rules read') }),
    },
  );
  return runPublicMinimumQuantity(input, { scope, transaction }).pipe(
    Effect.match({ onFailure: ({ _tag }) => _tag, onSuccess: () => 'admitted' }),
    Effect.catchDefect(() => Effect.succeed('admitted')),
  );
};

it.effect('admits a person with a session, and no key or system principal without a delivery', () =>
  Effect.gen(function* publicMinimumAdmission() {
    expect(yield* admitted(person)).toBe('admitted');
    for (const authMethod of ['api_key', 'system'] as const) {
      expect(yield* admitted({ ...person, authMethod })).toBe('ReadPermissionDenied');
    }
    const { legalEntityId: _seller, ...tenantWide } = person;
    expect(yield* admitted(tenantWide)).toBe('ReadPermissionDenied');
  }),
);

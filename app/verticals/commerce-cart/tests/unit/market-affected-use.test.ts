import { ReadPermissionDenied } from '@app/core-runtime';
import {
  MarketAffectedUseRequestSchema,
  MarketAffectedUseResponseSchema,
} from '@app/commerce-cart-finalization-contracts/market-affected-use';
import type { MarketAffectedUseRequest } from '@app/commerce-cart-finalization-contracts/market-affected-use';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { marketAffectedUseRead } from '../../src/api/market-affected-use.read.ts';
import {
  cartMarketAffectedUse,
  cartMarketAffectedUseScope,
  cartMarketUsePredicateRef,
} from '../../src/services/market-affected-use.service.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const otherTenantId = '33333333-3333-4333-8333-333333333333';
const otherLegalEntityId = '44444444-4444-4444-8444-444444444444';
const request: MarketAffectedUseRequest = {
  evaluatedAt: DateTime.makeUnsafe('2026-12-17T10:00:00.000Z'),
  marketRef: {
    moduleId: 'commerce.market-catalog',
    resourceId: 'market-cz',
    resourceType: 'commerce.market-catalog.market',
    tenantId,
  },
  tenantId,
};
const scope = { legalEntityId, tenantId };
const digest = 'c'.repeat(64);

it('reports every Final Cart Candidate of the Market as retained history and never as a live use', () => {
  const result = cartMarketAffectedUse(request, legalEntityId, { digest, historyCount: 3 });

  expect(Schema.is(MarketAffectedUseResponseSchema)(result)).toBe(true);
  expect(result.liveUses).toEqual({ count: 0, references: [] });
  expect(result.retainedHistory).toEqual({ count: 3 });
  expect(result.sourceEvidence.sourceId).toBe('commerce.cart.market-affected-use');
  expect(result.sourceEvidence.ownerRevision).toBe(`commerce.cart.market-affected-use:${digest}`);
  expect(result.sourceEvidence.completenessEvidence.scope).toEqual({
    kind: 'EXACT_PREDICATE',
    predicateRef: `commerce.cart.market-affected-use:${tenantId}:${legalEntityId}:market-cz`,
  });
});

it('binds the owner predicate to one Tenant, one Legal Entity and one Market', () => {
  expect(cartMarketUsePredicateRef(tenantId, legalEntityId, 'market-cz')).not.toBe(
    cartMarketUsePredicateRef(tenantId, otherLegalEntityId, 'market-cz'),
  );
  expect(cartMarketUsePredicateRef(tenantId, legalEntityId, 'market-cz')).not.toBe(
    cartMarketUsePredicateRef(otherTenantId, legalEntityId, 'market-cz'),
  );
});

it.effect('answers only for the trusted Tenant and Legal Entity', () =>
  Effect.gen(function* trustedScopeOnly() {
    expect(yield* cartMarketAffectedUseScope(request, scope, scope)).toBe(legalEntityId);

    const foreignMarket = {
      ...request,
      marketRef: { ...request.marketRef, tenantId: otherTenantId },
      tenantId: otherTenantId,
    };
    const denials = [
      cartMarketAffectedUseScope(foreignMarket, scope, scope),
      cartMarketAffectedUseScope(request, { tenantId }, { tenantId }),
      cartMarketAffectedUseScope(request, scope, { legalEntityId: otherLegalEntityId, tenantId }),
    ];
    for (const denial of denials) {
      const failure = yield* Effect.flip(denial);
      expect(Schema.is(ReadPermissionDenied)(failure)).toBe(true);
    }
  }),
);

it('refuses a request whose Market belongs to another Tenant', () => {
  expect(
    Schema.is(MarketAffectedUseRequestSchema)({
      ...request,
      marketRef: { ...request.marketRef, tenantId: otherTenantId },
    }),
  ).toBe(false);
});

it('is a protected Legal Entity read that only Customer Context relays under the user rights', () => {
  const { descriptor } = marketAffectedUseRead;
  expect(descriptor.legalEntityScope).toBe('required');
  expect(descriptor.accessActor).toEqual({
    callers: ['commerce-customer-context'],
    reason: "Customer Context verifies Cart's affected use of a Market under the retiring user's rights.",
    subject: 'rights',
  });
  expect(descriptor.accessDeclaration?.key).toBe('commerce.cart.market-use.assess');
});

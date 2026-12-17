import { ReadPermissionDenied } from '@app/core-runtime';
import {
  MarketAffectedUseRequestSchema,
  MarketAffectedUseResponseSchema,
} from '@app/commerce-order-contracts/market-affected-use';
import type { MarketAffectedUseRequest } from '@app/commerce-order-contracts/market-affected-use';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { marketAffectedUseRead } from '../../src/api/market-affected-use.read.ts';
import { isCommittableAttemptStatus, isProposalOpenAt } from '../../shared/domain/order-commitment.ts';
import {
  classifyOrderMarketUse,
  orderMarketAffectedUse,
  orderMarketAffectedUseScope,
  orderMarketUsePredicateRef,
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

it('reports a READY Attempt as a live use and concluded Attempts as retained history', () => {
  const result = orderMarketAffectedUse(request, legalEntityId, {
    digest,
    historyCount: 4,
    liveAttemptIds: ['attempt-1', 'attempt-2'],
    liveCount: 2,
  });

  expect(Schema.is(MarketAffectedUseResponseSchema)(result)).toBe(true);
  expect(result.liveUses.count).toBe(2);
  expect(result.liveUses.references).toEqual(
    ['attempt-1', 'attempt-2'].map((resourceId) => ({
      moduleId: 'commerce.order',
      resourceId,
      resourceType: 'commerce.order.commitment-attempt',
      tenantId,
    })),
  );
  expect(result.retainedHistory).toEqual({ count: 4 });
  expect(result.sourceEvidence.ownerRevision).toBe(`commerce.order.market-affected-use:${digest}`);
  expect(result.sourceEvidence.completenessEvidence.scope).toEqual({
    kind: 'EXACT_PREDICATE',
    predicateRef: `commerce.order.market-affected-use:${tenantId}:${legalEntityId}:market-cz`,
  });
});

it('allows retirement evidence when only committed, failed or cancelled Orders remain', () => {
  const result = orderMarketAffectedUse(request, legalEntityId, {
    digest,
    historyCount: 7,
    liveAttemptIds: [],
    liveCount: 0,
  });

  expect(Schema.is(MarketAffectedUseResponseSchema)(result)).toBe(true);
  expect(result.liveUses).toEqual({ count: 0, references: [] });
  expect(result.retainedHistory).toEqual({ count: 7 });
});

it('names at most the reference limit while counting every live use', () => {
  const liveAttemptIds = Array.from({ length: 50 }, (_, index) => `attempt-${String(index).padStart(3, '0')}`);
  const result = orderMarketAffectedUse(request, legalEntityId, {
    digest,
    historyCount: 0,
    liveAttemptIds,
    liveCount: 120,
  });

  expect(Schema.is(MarketAffectedUseResponseSchema)(result)).toBe(true);
  expect(result.liveUses.count).toBe(120);
  expect(result.liveUses.references).toHaveLength(50);
});

it('binds the owner predicate to one Tenant, one Legal Entity and one Market', () => {
  expect(orderMarketUsePredicateRef(tenantId, legalEntityId, 'market-cz')).not.toBe(
    orderMarketUsePredicateRef(tenantId, otherLegalEntityId, 'market-cz'),
  );
  expect(orderMarketUsePredicateRef(tenantId, legalEntityId, 'market-cz')).not.toBe(
    orderMarketUsePredicateRef(otherTenantId, legalEntityId, 'market-cz'),
  );
});

it.effect('answers only for the trusted Tenant and Legal Entity', () =>
  Effect.gen(function* trustedScopeOnly() {
    expect(yield* orderMarketAffectedUseScope(request, scope, scope)).toBe(legalEntityId);

    const foreignMarket = {
      ...request,
      marketRef: { ...request.marketRef, tenantId: otherTenantId },
      tenantId: otherTenantId,
    };
    const denials = [
      orderMarketAffectedUseScope(foreignMarket, scope, scope),
      orderMarketAffectedUseScope(request, { tenantId }, { tenantId }),
      orderMarketAffectedUseScope(request, scope, { legalEntityId: otherLegalEntityId, tenantId }),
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
    reason: "Customer Context verifies Order's affected use of a Market under the retiring user's rights.",
    subject: 'rights',
  });
  expect(descriptor.accessDeclaration?.key).toBe('commerce.order.market-use.assess');
});

const assessedAt = DateTime.makeUnsafe('2026-12-17T10:00:00.000Z');
const attempt = (attemptId: string, proposalExpiresAt: string) => ({
  attemptId,
  proposalExpiresAt: DateTime.makeUnsafe(proposalExpiresAt),
});

it('treats a READY Attempt whose proposal expired as history, because no commit path accepts it any more', () => {
  expect(classifyOrderMarketUse(assessedAt, 3, [attempt('abandoned', '2026-12-17T09:59:59.999Z')])).toEqual({
    historyCount: 3,
    liveAttemptIds: [],
    liveCount: 0,
  });
});

it('treats a PRECOMMIT_FAILED Attempt under an open proposal as live, because it can still be retried', () => {
  expect(isCommittableAttemptStatus('PRECOMMIT_FAILED')).toBe(true);
  expect(classifyOrderMarketUse(assessedAt, 2, [attempt('retryable', '2026-12-17T10:00:00.001Z')])).toEqual({
    historyCount: 1,
    liveAttemptIds: ['retryable'],
    liveCount: 1,
  });
});

it('ends live use at the proposal expiry instant, where every commit path refuses', () => {
  expect(isProposalOpenAt(DateTime.makeUnsafe('2026-12-17T10:00:00.000Z'), assessedAt)).toBe(false);
  expect(classifyOrderMarketUse(assessedAt, 1, [attempt('at-boundary', '2026-12-17T10:00:00.000Z')])).toEqual({
    historyCount: 1,
    liveAttemptIds: [],
    liveCount: 0,
  });
});

it('never treats a committed or cancelled Attempt as committable', () => {
  expect(['READY', 'PRECOMMIT_FAILED', 'COMMITTED', 'CANCELLED'].filter(isCommittableAttemptStatus)).toEqual([
    'READY',
    'PRECOMMIT_FAILED',
  ]);
});

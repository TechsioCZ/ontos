import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { ReadHandlerUnavailable, ReadPermissionDenied } from '@app/core-runtime';
import {
  MARKET_AFFECTED_USE_REFERENCE_LIMIT,
  ORDER_MARKET_AFFECTED_USE_SOURCE_ID,
} from '@app/commerce-order-contracts/market-affected-use';
import type {
  MarketAffectedUseRequest,
  MarketAffectedUseResponse,
} from '@app/commerce-order-contracts/market-affected-use';
import { and, eq, sql } from 'drizzle-orm';
import { Effect } from 'effect';

import { acceptanceBundles, commitmentAttempts } from '../db/schema.ts';

/** The Market an Attempt is bound to: its Bundle's frozen purchase proposal context. */
const bundleMarketId = sql<string>`${acceptanceBundles.snapshot}->'proposal'->'context'->>'marketId'`;
/** The contract's rule: only an Attempt whose commitment has not concluded is a live use. */
const isLiveAttempt = sql<boolean>`${commitmentAttempts.status} = 'READY'`;

export interface OrderMarketUseTally {
  readonly digest: string;
  readonly historyCount: number;
  readonly liveAttemptIds: readonly string[];
  readonly liveCount: number;
}

const unavailable = (cause?: unknown) =>
  Object.defineProperty(
    new ReadHandlerUnavailable({
      code: 'read_handler_unavailable',
      reason: 'Commerce Order affected use of the Market is unavailable',
    }),
    'cause',
    { configurable: true, value: cause },
  );

/** The owner predicate the evidence covers: this Tenant, this selling Legal Entity, this Market. */
export const orderMarketUsePredicateRef = (tenantId: string, legalEntityId: string, marketId: string): string =>
  `${ORDER_MARKET_AFFECTED_USE_SOURCE_ID}:${tenantId}:${legalEntityId}:${marketId}`;

/** Builds the owner answer for the trusted Legal Entity; the request may only repeat the trusted Tenant. */
export const orderMarketAffectedUse = (
  input: MarketAffectedUseRequest,
  legalEntityId: string,
  tally: OrderMarketUseTally,
): MarketAffectedUseResponse => {
  const ownerRevision = `${ORDER_MARKET_AFFECTED_USE_SOURCE_ID}:${tally.digest}`;
  return {
    evaluatedAt: input.evaluatedAt,
    liveUses: {
      count: tally.liveCount,
      references: tally.liveAttemptIds.slice(0, MARKET_AFFECTED_USE_REFERENCE_LIMIT).map((resourceId) => ({
        moduleId: 'commerce.order' as const,
        resourceId,
        resourceType: 'commerce.order.commitment-attempt' as const,
        tenantId: input.tenantId,
      })),
    },
    marketRef: input.marketRef,
    retainedHistory: { count: tally.historyCount },
    sourceEvidence: {
      completenessEvidence: {
        observedAt: input.evaluatedAt,
        ownerRevision,
        scope: {
          kind: 'EXACT_PREDICATE',
          predicateRef: orderMarketUsePredicateRef(input.tenantId, legalEntityId, input.marketRef.resourceId),
        },
      },
      currentness: 'CURRENT',
      digest: tally.digest,
      generation: ownerRevision,
      ownerRevision,
      sourceId: ORDER_MARKET_AFFECTED_USE_SOURCE_ID,
    },
    tenantId: input.tenantId,
  };
};

/** Fails closed unless the request names the trusted Tenant and the scope carries one Legal Entity. */
export const orderMarketAffectedUseScope = (
  input: MarketAffectedUseRequest,
  scope: Pick<OperationalScope, 'legalEntityId' | 'tenantId'>,
  transactionScope: Pick<OperationalScope, 'legalEntityId' | 'tenantId'>,
): Effect.Effect<string, ReadPermissionDenied> => {
  const { legalEntityId } = scope;
  return legalEntityId === undefined ||
    transactionScope.tenantId !== scope.tenantId ||
    transactionScope.legalEntityId !== legalEntityId ||
    input.tenantId !== scope.tenantId ||
    input.marketRef.tenantId !== scope.tenantId
    ? Effect.fail(
        new ReadPermissionDenied({
          code: 'read_permission_denied',
          reason: 'The assessed Market is outside the trusted Tenant and Legal Entity scope',
        }),
      )
    : Effect.succeed(legalEntityId);
};

export const orderMarketAffectedUseService = (transaction: ScopedTransactionExecutor, scope: OperationalScope) => ({
  read: Effect.fn('orderMarketAffectedUseService.read')(function* readOrderMarketAffectedUse(
    input: MarketAffectedUseRequest,
  ) {
    const legalEntityId = yield* orderMarketAffectedUseScope(input, scope, transaction.scope);
    const marketId = input.marketRef.resourceId;
    const predicateRef = orderMarketUsePredicateRef(scope.tenantId, legalEntityId, marketId);
    const bundleJoin = and(
      eq(acceptanceBundles.tenantId, commitmentAttempts.tenantId),
      eq(acceptanceBundles.legalEntityId, commitmentAttempts.legalEntityId),
      eq(acceptanceBundles.bundleId, commitmentAttempts.bundleId),
      eq(acceptanceBundles.bundleHash, commitmentAttempts.bundleHash),
    );
    const inMarket = and(
      eq(commitmentAttempts.tenantId, scope.tenantId),
      eq(commitmentAttempts.legalEntityId, legalEntityId),
      sql`${bundleMarketId} = ${marketId}`,
    );
    // One statement, so the live count and its named references describe the same snapshot.
    const [tally] = yield* transaction
      .select({
        // Status and identity both enter the digest, so a concluded commitment changes the evidence.
        digest: sql<string>`encode(sha256(convert_to(${predicateRef} || chr(0) || coalesce(string_agg(${commitmentAttempts.attemptId} || '=' || ${commitmentAttempts.status}, ',' ORDER BY ${commitmentAttempts.attemptId}), ''), 'UTF8')), 'hex')`,
        historyCount: sql<number>`(count(*) FILTER (WHERE NOT (${isLiveAttempt})))::int`.mapWith(Number),
        liveAttemptIds: sql<
          string[]
        >`coalesce((array_agg(${commitmentAttempts.attemptId} ORDER BY ${commitmentAttempts.attemptId}) FILTER (WHERE ${isLiveAttempt}))[1:${sql.raw(String(MARKET_AFFECTED_USE_REFERENCE_LIMIT))}], ARRAY[]::text[])`,
        liveCount: sql<number>`(count(*) FILTER (WHERE ${isLiveAttempt}))::int`.mapWith(Number),
      })
      .from(commitmentAttempts)
      .innerJoin(acceptanceBundles, bundleJoin)
      .where(inMarket)
      .pipe(Effect.mapError(unavailable));
    if (tally === undefined) {
      return yield* unavailable();
    }
    return orderMarketAffectedUse(input, legalEntityId, tally);
  }),
});

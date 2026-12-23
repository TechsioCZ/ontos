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
import { Effect, Schema } from 'effect';
import type { DateTime } from 'effect';

import { acceptanceBundles, commitmentAttempts } from '../db/schema.ts';
import {
  CommittableAttemptStatusSchema,
  isProposalOpenAt,
  OrderCommitmentIdSchema,
} from '../../shared/domain/order-commitment.ts';

const bundleMarketId = sql<string>`coalesce(${acceptanceBundles.snapshot}->'purchase'->'market'->>'id', ${acceptanceBundles.snapshot}->'proposal'->'context'->>'marketId')`;
const committableStatus = sql`${commitmentAttempts.status} IN (${sql.join(
  CommittableAttemptStatusSchema.literals.map((status) => sql`${status}`),
  sql`, `,
)})`;

/** An Attempt the Commitment Gate may still commit, with the proposal expiry every commit path enforces. */
const CommittableAttemptsSchema = Schema.Array(
  Schema.Struct({ attemptId: OrderCommitmentIdSchema, proposalExpiresAt: Schema.DateTimeUtcFromString }),
);
export type CommittableAttempt = (typeof CommittableAttemptsSchema.Type)[number];

/**
 * The contract's rule, decided by the same predicates the commit paths use: an Attempt is a live use exactly
 * while it can still commit (committable status and unexpired proposal or direct authority); every other
 * Attempt of the Market is retained history.
 */
export const classifyOrderMarketUse = (
  evaluatedAt: DateTime.Utc,
  attemptCount: number,
  committable: readonly CommittableAttempt[],
): Pick<OrderMarketUseTally, 'historyCount' | 'liveAttemptIds' | 'liveCount'> => {
  const live = committable.flatMap(({ attemptId, proposalExpiresAt }) =>
    isProposalOpenAt(proposalExpiresAt, evaluatedAt) ? [attemptId] : [],
  );
  return { historyCount: attemptCount - live.length, liveAttemptIds: live, liveCount: live.length };
};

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
    // One statement, so the count, the digest and the committable Attempts describe the same snapshot.
    const [row] = yield* transaction
      .select({
        attemptCount: sql<number>`count(*)::int`.mapWith(Number),
        committable: sql<unknown>`coalesce(jsonb_agg(jsonb_build_object('attemptId', ${commitmentAttempts.attemptId}, 'proposalExpiresAt', coalesce(${acceptanceBundles.snapshot}->'purchase'->'authority'->>'expiresAt', ${acceptanceBundles.snapshot}->'proposal'->>'expiresAt')) ORDER BY ${commitmentAttempts.attemptId}) FILTER (WHERE ${committableStatus}), '[]'::jsonb)`,
        // Status and identity both enter the digest, so a concluded commitment changes the evidence.
        digest: sql<string>`encode(sha256(convert_to(${predicateRef}, 'UTF8') || decode('00', 'hex') || convert_to(coalesce(string_agg(${commitmentAttempts.attemptId} || '=' || ${commitmentAttempts.status}, ',' ORDER BY ${commitmentAttempts.attemptId}), ''), 'UTF8')), 'hex')`,
      })
      .from(commitmentAttempts)
      .innerJoin(acceptanceBundles, bundleJoin)
      .where(inMarket)
      .pipe(Effect.mapError(unavailable));
    if (row === undefined) {
      return yield* unavailable();
    }
    const committable = yield* Schema.decodeUnknownEffect(CommittableAttemptsSchema)(row.committable).pipe(
      Effect.mapError(unavailable),
    );
    const tally = { digest: row.digest, ...classifyOrderMarketUse(input.evaluatedAt, row.attemptCount, committable) };
    return orderMarketAffectedUse(input, legalEntityId, tally);
  }),
});

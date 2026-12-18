import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { ReadHandlerUnavailable, ReadPermissionDenied } from '@app/core-runtime';
import { CART_MARKET_AFFECTED_USE_SOURCE_ID } from '@app/commerce-cart-finalization-contracts/market-affected-use';
import type {
  MarketAffectedUseRequest,
  MarketAffectedUseResponse,
} from '@app/commerce-cart-finalization-contracts/market-affected-use';
import { and, eq, sql } from 'drizzle-orm';
import { Effect } from 'effect';

import { finalCartCandidates } from '../database/schema.ts';

/** The Market a Final Cart Candidate is bound to: its frozen Pricing decision's commercial scope. */
const candidateMarketId = sql<string>`${finalCartCandidates.encodedCandidate}->'pricing'->'decision'->'commercialScope'->>'marketId'`;

export interface CartMarketUseTally {
  /** SHA-256 of the owner predicate and every matched candidate identity, computed by PostgreSQL. */
  readonly digest: string;
  /** Every Final Cart Candidate bound to the Market; the contract states why each is retained history. */
  readonly historyCount: number;
}

const unavailable = (cause?: unknown) =>
  Object.defineProperty(
    new ReadHandlerUnavailable({
      code: 'read_handler_unavailable',
      reason: 'Commerce Cart affected use of the Market is unavailable',
    }),
    'cause',
    { configurable: true, value: cause },
  );

/** The owner predicate the evidence covers: this Tenant, this selling Legal Entity, this Market. */
export const cartMarketUsePredicateRef = (tenantId: string, legalEntityId: string, marketId: string): string =>
  `${CART_MARKET_AFFECTED_USE_SOURCE_ID}:${tenantId}:${legalEntityId}:${marketId}`;

/** Builds the owner answer for the trusted Legal Entity; the request may only repeat the trusted Tenant. */
export const cartMarketAffectedUse = (
  input: MarketAffectedUseRequest,
  legalEntityId: string,
  tally: CartMarketUseTally,
): MarketAffectedUseResponse => {
  const ownerRevision = `${CART_MARKET_AFFECTED_USE_SOURCE_ID}:${tally.digest}`;
  return {
    evaluatedAt: input.evaluatedAt,
    liveUses: { count: 0, references: [] },
    marketRef: input.marketRef,
    retainedHistory: { count: tally.historyCount },
    sourceEvidence: {
      completenessEvidence: {
        observedAt: input.evaluatedAt,
        ownerRevision,
        scope: {
          kind: 'EXACT_PREDICATE',
          predicateRef: cartMarketUsePredicateRef(input.tenantId, legalEntityId, input.marketRef.resourceId),
        },
      },
      currentness: 'CURRENT',
      digest: tally.digest,
      generation: ownerRevision,
      ownerRevision,
      sourceId: CART_MARKET_AFFECTED_USE_SOURCE_ID,
    },
    tenantId: input.tenantId,
  };
};

/** Fails closed unless the request names the trusted Tenant and the scope carries one Legal Entity. */
export const cartMarketAffectedUseScope = (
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

export const cartMarketAffectedUseService = (transaction: ScopedTransactionExecutor, scope: OperationalScope) => ({
  read: Effect.fn('cartMarketAffectedUseService.read')(function* readCartMarketAffectedUse(
    input: MarketAffectedUseRequest,
  ) {
    const legalEntityId = yield* cartMarketAffectedUseScope(input, scope, transaction.scope);
    const marketId = input.marketRef.resourceId;
    const predicateRef = cartMarketUsePredicateRef(scope.tenantId, legalEntityId, marketId);
    const [row] = yield* transaction
      .select({
        digest: sql<string>`encode(sha256(convert_to(${predicateRef} || chr(0) || coalesce(string_agg(${finalCartCandidates.candidateId}::text, ',' ORDER BY ${finalCartCandidates.candidateId}), ''), 'UTF8')), 'hex')`,
        historyCount: sql<number>`count(*)::int`.mapWith(Number),
      })
      .from(finalCartCandidates)
      .where(
        and(
          eq(finalCartCandidates.tenantId, scope.tenantId),
          eq(finalCartCandidates.legalEntityId, legalEntityId),
          sql`${candidateMarketId} = ${marketId}`,
        ),
      )
      .pipe(Effect.mapError(unavailable));
    if (row === undefined) {
      return yield* unavailable();
    }
    return cartMarketAffectedUse(input, legalEntityId, row);
  }),
});

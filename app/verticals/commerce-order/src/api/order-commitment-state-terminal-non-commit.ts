import {
  isVerifiedGatewayPrincipalContext,
  readVerifiedGatewayActor,
  ReadHandlerNotFound,
  ReadHandlerUnavailable,
} from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { and, eq, ne, or } from 'drizzle-orm';
import { Effect, Schema } from 'effect';
import type { OrderTerminalNonCommit, OrderTerminalNonCommitQuery } from '../../shared/apis/order-commitment-state.ts';
import { DirectBindingSchema, verifyDirectPurchase } from '../../shared/domain/direct-order.ts';
import {
  acceptanceBundles as bundles,
  commitmentAttempts as attempts,
  committedOrders as orders,
  commitmentHistory as history,
} from '../db/schema.ts';
import { decodeDirectBundle } from '../services/direct-order-persistence.ts';
import { hashOrderIdentity } from '../services/order-commitment-persistence.ts';

/** Order itself (#331 recovery) and Payment's failed-commitment compensation (#2188) may ask. */
const TERMINAL_NON_COMMIT_CALLERS: ReadonlySet<string> = new Set(['commerce-order', 'payment']);
const EVIDENCE_VERSION = 'order-terminal-non-commit.v1';

type Attempt = typeof attempts.$inferSelect;
type Closing = Pick<typeof history.$inferSelect, 'at' | 'kind' | 'operationId' | 'revision'>;
type Reason = Extract<OrderTerminalNonCommit, { readonly _tag: 'ORDER_TERMINAL_NON_COMMIT_NOT_ESTABLISHED' }>['reason'];

/** What Order durably holds for the exact Attempt and the purchase it belongs to. */
export interface TerminalNonCommitFacts {
  readonly attempt: Pick<Attempt, 'attemptId' | 'orderId' | 'revision' | 'status' | 'submissionId'>;
  /** The decoded frozen direct Bundle verifies against the Attempt binding. */
  readonly bundleVerified: boolean;
  /** The history entry that recorded the Attempt's Current revision. */
  readonly closing: Closing | null;
  /** An Order of the exact Attempt exists. */
  readonly orderOfAttempt: boolean;
  /** An Order exists for the same purchase through any Attempt. */
  readonly purchaseOrdered: boolean;
  /** Another Attempt of the same purchase is still able to commit, or committed. */
  readonly purchaseSuccessor: 'NONE' | 'OPEN' | 'COMMITTED';
}

const notEstablished = (
  attemptId: OrderTerminalNonCommitQuery['attemptId'],
  reason: Reason,
): OrderTerminalNonCommit => ({
  _tag: 'ORDER_TERMINAL_NON_COMMIT_NOT_ESTABLISHED',
  attemptId,
  reason,
});

/**
 * Terminal non-commit is established only for a CANCELLED direct Attempt without an Order whose
 * purchase has no other open or committed Attempt. Direct commit refuses CANCELLED under the Attempt
 * row lock, so that closure also rules out a late commit of this Attempt. Anything inconsistent is
 * OUTCOME_UNKNOWN, never closure.
 */
export const classifyTerminalNonCommit = (
  query: OrderTerminalNonCommitQuery,
  facts: TerminalNonCommitFacts,
): { readonly outcome: OrderTerminalNonCommit } | { readonly closed: Closing } => {
  const { attempt } = facts;
  if (attempt.attemptId !== query.attemptId || attempt.submissionId !== query.purchaseCorrelationId) {
    return { outcome: notEstablished(query.attemptId, 'ATTEMPT_NOT_FOUND') };
  }
  if (!facts.bundleVerified || (attempt.status === 'COMMITTED') !== (attempt.orderId !== null)) {
    return { outcome: notEstablished(query.attemptId, 'OUTCOME_UNKNOWN') };
  }
  if (attempt.status === 'COMMITTED' || facts.orderOfAttempt || facts.purchaseOrdered) {
    return { outcome: notEstablished(query.attemptId, 'ORDER_COMMITTED') };
  }
  if (attempt.status === 'READY') {
    return { outcome: notEstablished(query.attemptId, 'ATTEMPT_OPEN') };
  }
  if (attempt.status === 'PRECOMMIT_FAILED') {
    return { outcome: notEstablished(query.attemptId, 'NOT_CLOSED_AGAINST_LATE_COMMIT') };
  }
  if (facts.purchaseSuccessor === 'COMMITTED') {
    return { outcome: notEstablished(query.attemptId, 'ORDER_COMMITTED') };
  }
  if (facts.purchaseSuccessor === 'OPEN') {
    return { outcome: notEstablished(query.attemptId, 'ATTEMPT_OPEN') };
  }
  const { closing } = facts;
  if (
    attempt.status !== 'CANCELLED' ||
    closing === null ||
    closing.kind !== 'CANCELLED' ||
    closing.revision !== attempt.revision
  ) {
    return { outcome: notEstablished(query.attemptId, 'OUTCOME_UNKNOWN') };
  }
  return { closed: closing };
};

const successorOf = (others: readonly Pick<Attempt, 'status'>[]): TerminalNonCommitFacts['purchaseSuccessor'] => {
  if (others.some((other) => other.status === 'COMMITTED')) {
    return 'COMMITTED';
  }
  return others.length > 0 ? 'OPEN' : 'NONE';
};

const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'Order closure evidence is unavailable' }),
    'cause',
    { value: cause },
  );

const callerScope = (transaction: ScopedTransactionExecutor, scope: OperationalScope) => {
  const actor = readVerifiedGatewayActor(scope);
  const { legalEntityId, tenantId } = scope;
  if (
    !isVerifiedGatewayPrincipalContext(scope) ||
    actor === undefined ||
    !TERMINAL_NON_COMMIT_CALLERS.has(actor.appId) ||
    actor.principalId === scope.principalId ||
    legalEntityId === undefined ||
    transaction.scope.tenantId !== tenantId ||
    transaction.scope.legalEntityId !== legalEntityId
  ) {
    return Effect.fail(
      new ReadHandlerNotFound({ code: 'read_handler_not_found', reason: 'Order commitment was not found' }),
    );
  }
  return Effect.succeed({ legalEntityId, tenantId });
};

/** The Bundle must still decode and verify against the Attempt binding; a mismatch is not closure. */
const verifyBundle = (
  attempt: Attempt,
  source: typeof bundles.$inferSelect,
  owner: { readonly legalEntityId: string; readonly tenantId: string },
) =>
  Effect.gen(function* verifiedBundle() {
    if (attempt.submissionId === null || source.bundleHash !== attempt.bundleHash) {
      return false;
    }
    const bundle = yield* decodeDirectBundle(source.snapshot, attempt.bundleHash);
    const binding = yield* Schema.decodeUnknownEffect(DirectBindingSchema)({
      attemptId: attempt.attemptId,
      bundleHash: attempt.bundleHash,
      bundleId: attempt.bundleId,
      continuityId: bundle.purchase.authority.proof.id,
      legalEntityId: owner.legalEntityId,
      submissionId: attempt.submissionId,
      tenantId: owner.tenantId,
    });
    return yield* verifyDirectPurchase(bundle, binding, 'RETAINED');
  }).pipe(
    Effect.catchIf(
      (error) => Schema.isSchemaError(error) || ('code' in error && error.code === 'order_commitment_conflict'),
      () => Effect.succeed(false),
    ),
    Effect.mapError(unavailable),
  );

/** Order's authoritative #2188 answer for one exact direct Attempt of one purchase. */
export const loadTerminalNonCommit = Effect.fn('OrderCommitmentState.loadTerminalNonCommit')(function* load(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  query: OrderTerminalNonCommitQuery,
) {
  const owner = yield* callerScope(transaction, scope);
  const inScope = (table: typeof attempts | typeof bundles | typeof orders | typeof history) =>
    and(eq(table.tenantId, owner.tenantId), eq(table.legalEntityId, owner.legalEntityId));
  const [row] = yield* transaction
    .select({ attempt: attempts, bundle: bundles })
    .from(attempts)
    .innerJoin(bundles, and(inScope(bundles), eq(bundles.bundleId, attempts.bundleId)))
    .where(and(inScope(attempts), eq(attempts.attemptId, query.attemptId)))
    .pipe(Effect.mapError(unavailable));
  if (row === undefined || row.attempt.submissionId !== query.purchaseCorrelationId) {
    return notEstablished(query.attemptId, 'ATTEMPT_NOT_FOUND');
  }
  const { attempt } = row;
  // One transaction connection: the reads stay sequential and in this order.
  const [bundleVerified, purchaseOrders, successors, closings] = yield* Effect.all(
    [
      verifyBundle(attempt, row.bundle, owner),
      transaction
        .select({ attemptId: orders.attemptId })
        .from(orders)
        .where(
          and(
            inScope(orders),
            or(eq(orders.attemptId, query.attemptId), eq(orders.submissionId, query.purchaseCorrelationId)),
          ),
        )
        .pipe(Effect.mapError(unavailable)),
      transaction
        .select({ status: attempts.status })
        .from(attempts)
        .where(
          and(
            inScope(attempts),
            eq(attempts.submissionId, query.purchaseCorrelationId),
            ne(attempts.attemptId, query.attemptId),
            ne(attempts.status, 'CANCELLED'),
          ),
        )
        .pipe(Effect.mapError(unavailable)),
      transaction
        .select({ at: history.at, kind: history.kind, operationId: history.operationId, revision: history.revision })
        .from(history)
        .where(and(inScope(history), eq(history.attemptId, query.attemptId), eq(history.revision, attempt.revision)))
        .pipe(Effect.mapError(unavailable)),
    ],
    { concurrency: 1 },
  );
  const decision = classifyTerminalNonCommit(query, {
    attempt,
    bundleVerified,
    closing: closings[0] ?? null,
    orderOfAttempt: purchaseOrders.some((order) => order.attemptId === query.attemptId),
    purchaseOrdered: purchaseOrders.length > 0,
    purchaseSuccessor: successorOf(successors),
  });
  if ('outcome' in decision) {
    return decision.outcome;
  }
  const terminalNonCommitEvidenceRef = yield* hashOrderIdentity({
    attemptId: attempt.attemptId,
    bundleHash: attempt.bundleHash,
    closedAt: decision.closed.at.toISOString(),
    closedRevision: decision.closed.revision,
    closingOperationId: decision.closed.operationId,
    legalEntityId: owner.legalEntityId,
    submissionId: query.purchaseCorrelationId,
    tenantId: owner.tenantId,
    version: EVIDENCE_VERSION,
  }).pipe(Effect.mapError(unavailable));
  return {
    _tag: 'ORDER_NOT_COMMITTED_CLOSED',
    attemptId: query.attemptId,
    closedRevision: decision.closed.revision,
    terminalNonCommitEvidenceRef: `order-closure:${terminalNonCommitEvidenceRef}`,
  } satisfies OrderTerminalNonCommit;
});

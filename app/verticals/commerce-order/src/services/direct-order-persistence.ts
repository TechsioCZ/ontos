import { canRecoverSubmission } from './submission-recovery-authority.ts';
import type {
  DirectSubmissionRequest,
  DirectSubmissionResponse,
} from '@app/commerce-cart-finalization-contracts/direct-submission';
import {
  ConfirmedOrderIntentSchema,
  FrozenOrderSubmissionSchema,
  SubmissionLookupSchema,
} from '../../shared/actions/receive-order-submission.ts';
import type {
  ConfirmedOrderIntent,
  ReceiveOrderSubmissionPayload,
  ReceiveOrderSubmissionResultSchema,
  SubmissionLookup,
  SubmissionOutcomeSchema,
} from '../../shared/actions/receive-order-submission.ts';
import {
  isPostgresUniqueViolation,
  isVerifiedGatewayPrincipalContext,
  readVerifiedGatewayActor,
  trustedNow,
} from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { DateTime, Effect, Option, Predicate, Schema } from 'effect';
import { OrderCommitmentRejected } from '../../shared/domain/order-commitment.ts';
import {
  directProofExpiryMs,
  DirectBindingSchema,
  DirectBundleSchema,
  DirectOrderSchema,
  DirectProofsSchema,
  validCommitAuthority,
  validDirectProofs,
  verifyDirectPurchase,
} from '../../shared/domain/direct-order.ts';
import type {
  CommitDirect,
  DirectBinding,
  DirectBundle,
  DirectOutcome,
  MutateDirectSchema,
  PrepareDirectSchema,
} from '../../shared/domain/direct-order.ts';
import {
  orderSubmissions as submissions,
  acceptanceBundles as bundles,
  commitmentAttempts as attempts,
  committedOrders as orders,
  commitmentHistory as history,
  finalizationIntents as intents,
} from '../db/schema.ts';
import { allocateTimedOrderNumber } from './order-number.ts';
import { hashOrderIdentity, purchaseValueMatchesFrozenBundle } from './order-commitment-persistence.ts';

const denied = () =>
  new OrderCommitmentRejected({
    code: 'order_commitment_permission_denied',
    reason: 'Verified purchase authority is required',
  });
const conflict = () =>
  new OrderCommitmentRejected({
    code: 'order_commitment_conflict',
    reason: 'The attempt does not match the confirmed purchase',
  });
const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new OrderCommitmentRejected({
      code: 'order_commitment_unavailable',
      reason: 'Accepted purchase evidence is unavailable',
    }),
    'cause',
    { value: cause },
  );
const unique = new Set([
  'order_direct_proof_revision_uk',
  'order_finalization_proof_uk',
  'order_finalization_scope_id_uk',
  'order_attempt_submission_uk',
  'order_attempts_correlation_uk',
  'order_orders_submission_uk',
  'order_orders_attempt_uk',
]);
const writeFailure = (cause: unknown) => (isPostgresUniqueViolation(cause, unique) ? conflict() : unavailable(cause));
const bundleJson = Schema.toCodecJson(DirectBundleSchema);
const orderJson = Schema.toCodecJson(DirectOrderSchema);
const inconsistent = (cause: unknown) => Object.defineProperty(conflict(), 'cause', { value: cause });

/** Display translations may change independently of the exact commercial identity. */
const neutralDisplay = { language: 'und', name: '-' };
export const directBundleHash = ({ commercial, purchase, ...context }: DirectBundle) =>
  Schema.encodeEffect(bundleJson)({
    ...context,
    commercial: {
      ...commercial,
      delivery: commercial.delivery === null ? null : { ...commercial.delivery, ...neutralDisplay },
      payment: { ...commercial.payment, ...neutralDisplay },
    },
    purchase: {
      ...purchase,
      lines: [
        { ...purchase.lines[0], ...neutralDisplay },
        ...purchase.lines.slice(1).map((line) => ({ ...line, ...neutralDisplay })),
      ],
    },
  }).pipe(Effect.flatMap(hashOrderIdentity), Effect.mapError(unavailable));

/** The type is stated: the compiler cannot write the inferred Bundle into the declaration file. */
export const decodeDirectBundle: (
  value: Schema.Json,
  expectedHash: string,
) => Effect.Effect<DirectBundle, OrderCommitmentRejected> = Effect.fn('Order.decodeDirectBundle')(
  function* decodeDirectBundle(value, expectedHash) {
    const bundle = yield* Schema.decodeUnknownEffect(bundleJson)(value).pipe(Effect.mapError(inconsistent));
    if ((yield* directBundleHash(bundle)) !== expectedHash) {
      return yield* conflict();
    }
    return bundle;
  },
);

const frozenJson = Schema.toCodecJson(FrozenOrderSubmissionSchema);
const sameSubmission = Schema.toEquivalence(FrozenOrderSubmissionSchema);
const sameIntent = Schema.toEquivalence(ConfirmedOrderIntentSchema);
const samePurchaser = Schema.toEquivalence(ConfirmedOrderIntentSchema.fields.buyer);
export interface RecoveryEvidence {
  readonly cartId: string;
  readonly frozen: Pick<
    DirectSubmissionResponse['submission'],
    'sourceRevision' | 'closingRevision' | 'orderCommitmentTime' | 'reviewId' | 'submissionId'
  >;
  readonly legalEntityId: string;
  readonly reference: string;
  readonly scope: DirectSubmissionRequest['scope'];
  readonly tenantId: string;
}

const matchesRecoveryHolder = (buyer: ConfirmedOrderIntent['buyer'], holder: RecoveryEvidence['scope']['holder']) => {
  if (holder.kind === 'GUEST') {
    return (
      buyer.kind === 'GUEST' &&
      buyer.guestId === holder.continuity.guestSessionRef &&
      buyer.guestEvidenceRef.id === holder.continuity.guestEvidenceRef
    );
  }
  if (buyer.kind === 'GUEST' || buyer.principalId !== holder.principalId) {
    return false;
  }
  const subject = holder.purchasingSubject;
  return subject.kind === 'RETAIL_PROFILE'
    ? buyer.kind === 'RETAIL' && buyer.profileId === subject.profileResourceId
    : buyer.kind === 'COUNTERPARTY' && buyer.counterpartyId === subject.counterpartyResourceId;
};
export const matchesRecovery = (stored: typeof FrozenOrderSubmissionSchema.Type, input: RecoveryEvidence) => {
  const { intent } = stored;
  const { buyer } = intent;
  const { frozen, scope } = input;
  const { holder } = scope;
  if (
    intent.tenantId !== scope.tenantId ||
    intent.legalEntityId !== scope.sellingLegalEntityId ||
    intent.storefrontId !== scope.storefrontId ||
    intent.channel.id !== scope.channelId ||
    intent.market.id !== scope.marketId ||
    intent.cartId !== input.cartId ||
    stored.reviewId !== frozen.reviewId ||
    intent.submissionId !== frozen.submissionId ||
    intent.orderCommitmentTime !== frozen.orderCommitmentTime ||
    intent.cartRevision !== frozen.sourceRevision.revision ||
    stored.sourceRevisionId !== frozen.sourceRevision.revisionId ||
    intent.closedCartRevision !== frozen.closingRevision.revision ||
    stored.closingRevisionId !== frozen.closingRevision.revisionId
  ) {
    return false;
  }
  return matchesRecoveryHolder(buyer, holder);
};
const isLookup = Schema.is(SubmissionLookupSchema);
const matchesIntentPricing = (intent: ConfirmedOrderIntent) => {
  const { buyer, currentDecision } = intent;
  if (currentDecision === undefined) {
    return true;
  }
  const { decision, subject } = currentDecision;
  return (
    buyer.kind === 'GUEST' &&
    subject.kind === 'GUEST' &&
    subject.guestSessionRef === buyer.guestId &&
    subject.guestEvidenceRef === buyer.guestEvidenceRef.id &&
    decision.tenantId === intent.tenantId &&
    decision.commercialScope.sellingLegalEntityId === intent.legalEntityId &&
    decision.commercialScope.channelId === intent.channel.id &&
    decision.commercialScope.marketId === intent.market.id
  );
};
const sameSubmissionHolder = (intent: ConfirmedOrderIntent, input: SubmissionLookup) =>
  intent.tenantId === input.tenantId &&
  intent.legalEntityId === input.legalEntityId &&
  intent.storefrontId === input.storefrontId &&
  intent.cartId === input.cartId &&
  intent.cartRevision === input.cartRevision &&
  intent.continuityId === input.continuityId &&
  samePurchaser(intent.buyer, input.buyer);
const matchesLookup = (stored: typeof FrozenOrderSubmissionSchema.Type, input: SubmissionLookup | RecoveryEvidence) =>
  isLookup(input) ? sameSubmissionHolder(stored.intent, input) : matchesRecovery(stored, input);
const bindingFor = (intent: ConfirmedOrderIntent, attempt: Attempt) =>
  Schema.decodeUnknownEffect(DirectBindingSchema)({
    attemptId: attempt.attemptId,
    bundleHash: attempt.bundleHash,
    bundleId: attempt.bundleId,
    continuityId: intent.continuityId,
    legalEntityId: intent.legalEntityId,
    submissionId: intent.submissionId,
    tenantId: intent.tenantId,
  }).pipe(Effect.mapError(inconsistent));

export const confirmedIntentOf = Effect.fn('Order.confirmedIntentOf')(function* confirmedIntentOf(
  bundle: DirectBundle,
) {
  const { candidateHash, candidateId, commercial, orderCommitmentTime, purchase } = bundle;
  const { delivery, payable, payment, pricing } = commercial;
  const { cartId, cartRevision, closedCartRevision, legalEntityId, storefrontId, submissionId, tenantId } = purchase;
  const { result } = commercial.tax;
  if (!('definition' in payment.resolution) || !Predicate.isTagged(result, 'FINALIZED')) {
    return yield* conflict();
  }
  const lines = pricing.lines.map((line) => {
    const occurrence = purchase.lines.find((item) => item.occurrenceId === line.occurrenceId);
    return occurrence === undefined ? undefined : { ...occurrence, ...line };
  });
  return yield* Schema.decodeUnknownEffect(Schema.toType(ConfirmedOrderIntentSchema))({
    buyer: purchase.buyer,
    candidateHash,
    candidateId,
    cartId,
    cartRevision,
    channel: purchase.channel,
    choices: purchase.choices,
    closedCartRevision,
    confirmation: purchase.confirmation,
    contacts: purchase.contacts,
    continuityId: purchase.authority.proof.id,
    ...(bundle.preparedPricing?.currentDecision !== undefined && {
      currentDecision: bundle.preparedPricing.currentDecision,
    }),
    delivery:
      delivery === null
        ? null
        : {
            ...delivery,
            amount: delivery.price,
            basis: delivery.amountBasis,
          },
    destination: purchase.deliveryDestination.evidence,
    invoice: purchase.invoiceRecipient.evidence,
    legalEntityId,
    lines,
    market: purchase.market,
    orderCommitmentTime,
    payable,
    paymentMethod: payment.method,
    paymentMethodId: payment.methodRef,
    paymentMethodRevision: payment.methodRevision,
    paymentTermId: payment.resolution.definition.paymentTermRef.resourceId,
    paymentTermSemantics: payment.resolution.definition.semanticFingerprint,
    pricingResultId: commercial.pricingResultId,
    pricingResultRevision: commercial.pricingResultRevision,
    ...(pricing.promotionResultRef !== undefined && { promotionResultRef: pricing.promotionResultRef }),
    storefrontId,
    submissionId,
    tax: result.handoff.outcome.result.purchaseTaxTotal,
    tenantId,
  }).pipe(Effect.mapError(inconsistent));
});

interface Scope {
  readonly legalEntityId: string;
  readonly tenantId: string;
}
const scopeOf = (table: typeof attempts | typeof orders | typeof bundles, scope: Scope) =>
  and(eq(table.tenantId, scope.tenantId), eq(table.legalEntityId, scope.legalEntityId));
const proofJson = Schema.toCodecJson(DirectProofsSchema);
const sameAuthority = Schema.toEquivalence(DirectOrderSchema.fields.authority);
const sameProofs = Schema.toEquivalence(DirectProofsSchema);
const sameBundle = Schema.toEquivalence(DirectBundleSchema);
const sameBinding = (a: DirectBinding, b: DirectBinding) =>
  a.tenantId === b.tenantId &&
  a.legalEntityId === b.legalEntityId &&
  a.submissionId === b.submissionId &&
  a.attemptId === b.attemptId &&
  a.bundleId === b.bundleId &&
  a.bundleHash === b.bundleHash &&
  a.continuityId === b.continuityId;
const resultOf = (order: typeof DirectOrderSchema.Type) => ({
  orderNumber: order.orderNumber,
  orderRef: order.orderRef,
  revision: order.revision,
  status: order.status,
});

type Attempt = typeof attempts.$inferSelect;
interface Loaded {
  readonly attempt: Attempt;
  readonly bundle: DirectBundle;
  readonly order: typeof DirectOrderSchema.Type | null;
}
const outcomeOf = ({ attempt, order }: Loaded): DirectOutcome => {
  if (order !== null) {
    return resultOf(order);
  }
  if (attempt.status === 'CANCELLED') {
    return { revision: attempt.revision, status: 'CLOSED' };
  }
  return { revision: attempt.revision, status: attempt.status === 'PRECOMMIT_FAILED' ? 'RETRYABLE' : 'READY' };
};

const byAttempt = (binding: DirectBinding) =>
  and(scopeOf(attempts, binding), eq(attempts.attemptId, binding.attemptId));
const validateStoredOrder = Effect.fn('Order.validateStored')(function* validateStored(
  stored: typeof orders.$inferSelect,
  attempt: Attempt,
  bundle: DirectBundle,
  binding: DirectBinding,
) {
  const order = yield* Schema.decodeUnknownEffect(orderJson)(stored.snapshot).pipe(Effect.mapError(inconsistent));
  if (
    !sameBinding(order.binding, binding) ||
    order.revision !== attempt.revision ||
    order.expectedRevision + 1 !== order.revision ||
    DateTime.formatIso(order.acceptedAt) !== bundle.orderCommitmentTime ||
    DateTime.formatIso(order.committedAt) !== stored.committedAt.toISOString() ||
    order.orderNumber !== stored.orderNumber ||
    stored.submissionId !== binding.submissionId ||
    order.orderRef.tenantId !== binding.tenantId ||
    order.orderRef.resourceId !== attempt.orderId ||
    stored.orderId !== attempt.orderId
  ) {
    return yield* conflict();
  }
  return order;
});
interface DirectOrderPersistence {
  readonly close: (input: typeof MutateDirectSchema.Type) => Effect.Effect<DirectOutcome, OrderCommitmentRejected>;
  readonly commit: (
    input: CommitDirect,
  ) => Effect.Effect<
    { readonly first: boolean; readonly result: ReturnType<typeof resultOf> },
    OrderCommitmentRejected
  >;
  readonly fail: (input: typeof MutateDirectSchema.Type) => Effect.Effect<DirectOutcome, OrderCommitmentRejected>;
  readonly outcome: (binding: DirectBinding) => Effect.Effect<DirectOutcome, OrderCommitmentRejected>;
  readonly prepare: (input: typeof PrepareDirectSchema.Type) => Effect.Effect<DirectOutcome, OrderCommitmentRejected>;
  readonly receive: (
    input: ReceiveOrderSubmissionPayload,
  ) => Effect.Effect<typeof ReceiveOrderSubmissionResultSchema.Type, OrderCommitmentRejected>;
  readonly record: (
    proofs: CommitDirect['proofs'],
  ) => Effect.Effect<Pick<CommitDirect['proofs'], 'proofSetId' | 'requestId' | 'status'>, OrderCommitmentRejected>;
  readonly stopSubmission: DirectOrderPersistence['receive'];
  readonly submissionOutcome: (
    input: SubmissionLookup | RecoveryEvidence,
  ) => Effect.Effect<typeof SubmissionOutcomeSchema.Type, OrderCommitmentRejected>;
}
const submissionKey = (owner: Scope, reference: string) =>
  and(
    eq(submissions.tenantId, owner.tenantId),
    eq(submissions.legalEntityId, owner.legalEntityId),
    eq(submissions.reference, reference),
  );

export const directOrderPersistence = (
  transaction: ScopedTransactionExecutor,
  {
    operationId,
    scope,
  }: {
    readonly operationId: string;
    readonly scope: OperationalScope;
  },
): DirectOrderPersistence => {
  const authorize = (binding: Scope, recovery?: RecoveryEvidence) => {
    const actor = readVerifiedGatewayActor(scope);
    const admitted =
      recovery === undefined
        ? isVerifiedGatewayPrincipalContext(scope) &&
          actor?.appId === 'commerce-order' &&
          actor.principalId !== scope.principalId
        : canRecoverSubmission(scope, recovery.scope);
    if (
      !admitted ||
      scope.tenantId !== binding.tenantId ||
      scope.legalEntityId !== binding.legalEntityId ||
      transaction.scope.tenantId !== scope.tenantId ||
      transaction.scope.legalEntityId !== scope.legalEntityId
    ) {
      return Effect.fail(denied());
    }
    return Effect.succeed({ legalEntityId: scope.legalEntityId, tenantId: scope.tenantId });
  };
  const retained = Effect.fn('Order.retainedDirectProofs')(function* retained(
    input: Pick<CommitDirect['proofs'], 'binding' | 'expectedRevision' | 'requestId' | 'proofSetId'>,
  ) {
    const { binding, expectedRevision, proofSetId, requestId } = input;
    const [row] = yield* transaction
      .select({ hash: intents.inputHash, result: intents.result })
      .from(intents)
      .where(
        and(
          eq(intents.tenantId, binding.tenantId),
          eq(intents.legalEntityId, binding.legalEntityId),
          eq(intents.attemptId, binding.attemptId),
          eq(intents.intentId, requestId),
          eq(intents.proofRef, proofSetId),
          eq(intents.stage, 'PROOF'),
          eq(intents.status, 'COMPLETE'),
        ),
      )
      .pipe(Effect.mapError(unavailable));
    if (
      row === undefined ||
      row.result === null ||
      (yield* hashOrderIdentity(row.result).pipe(Effect.mapError(inconsistent))) !== row.hash
    ) {
      return yield* conflict();
    }
    const proofs = yield* Schema.decodeUnknownEffect(proofJson)(row.result).pipe(Effect.mapError(inconsistent));
    if (
      proofs.expectedRevision !== expectedRevision ||
      !sameBinding(proofs.binding, binding) ||
      proofs.requestId !== requestId ||
      proofs.proofSetId !== proofSetId
    ) {
      return yield* conflict();
    }
    return proofs;
  });
  const load = Effect.fn('Order.loadDirect')(function* load(
    binding: DirectBinding,
    lock: boolean,
    recovery?: RecoveryEvidence,
  ) {
    yield* authorize(binding, recovery);
    const query = transaction
      .select({ attempt: attempts, bundle: bundles, order: orders })
      .from(attempts)
      .innerJoin(bundles, and(scopeOf(bundles, binding), eq(bundles.bundleId, attempts.bundleId)))
      .leftJoin(orders, and(scopeOf(orders, binding), eq(orders.attemptId, attempts.attemptId)))
      .where(byAttempt(binding));
    // Re-read the join after a lock wait so the Order and Attempt share the same statement snapshot.
    if (lock) {
      yield* transaction
        .select({ id: attempts.attemptId })
        .from(attempts)
        .where(byAttempt(binding))
        .for('update')
        .pipe(Effect.mapError(unavailable));
    }
    const [row] = yield* query.pipe(Effect.mapError(unavailable));
    if (row === undefined) {
      return Option.none<Loaded>();
    }
    const { attempt, bundle: source, order: stored } = row;
    if (
      attempt.submissionId !== binding.submissionId ||
      attempt.bundleId !== binding.bundleId ||
      attempt.bundleHash !== binding.bundleHash
    ) {
      return lock ? yield* denied() : Option.none<Loaded>();
    }
    const bundle = yield* decodeDirectBundle(source.snapshot, source.bundleHash);
    if (bundle.purchase.authority.proof.id !== binding.continuityId) {
      return lock ? yield* denied() : Option.none<Loaded>();
    }
    if (
      source.bundleHash !== binding.bundleHash ||
      source.buyerPrincipalId !== bundle.purchase.buyer.principalId ||
      attempt.buyerPrincipalId !== source.buyerPrincipalId ||
      !(yield* verifyDirectPurchase(bundle, binding, 'RETAINED').pipe(Effect.mapError(unavailable))) ||
      (attempt.status === 'COMMITTED') !== (stored !== null)
    ) {
      return yield* conflict();
    }
    if (stored === null) {
      return Option.some<Loaded>({ attempt, bundle, order: null });
    }
    const order = yield* validateStoredOrder(stored, attempt, bundle, binding);
    yield* retained(order);
    return Option.some<Loaded>({ attempt, bundle, order });
  });
  const locked = Effect.fn('Order.lockDirect')(function* locked(binding: DirectBinding) {
    const state = yield* load(binding, true);
    if (Option.isNone(state)) {
      return yield* conflict();
    }
    return state.value;
  });
  const lockSubmission = Effect.fn('Order.lockSubmission')(function* lockSubmission(
    owner: Scope,
    submissionId: string,
  ) {
    const [row] = yield* transaction
      .select()
      .from(submissions)
      .where(submissionKey(owner, submissionId))
      .for('update')
      .pipe(Effect.mapError(unavailable));
    if (row === undefined || row.submissionId !== submissionId) {
      return yield* conflict();
    }
    const submission = yield* Schema.decodeUnknownEffect(frozenJson)(row.intent).pipe(Effect.mapError(inconsistent));
    if (row.cartId !== submission.intent.cartId || submission.intent.submissionId !== submissionId) {
      return yield* conflict();
    }
    return { stopped: row.stoppedBy !== null, submission };
  });
  const submissionAttempt = Effect.fn('Order.submissionAttempt')(function* submissionAttempt(
    intent: ConfirmedOrderIntent,
    reviewId: string = intent.submissionId,
  ) {
    const rows = yield* transaction
      .select()
      .from(attempts)
      .where(and(scopeOf(attempts, intent), inArray(attempts.submissionId, [intent.submissionId, reviewId])))
      .limit(2)
      .pipe(Effect.mapError(unavailable));
    if (rows.length > 1 || (rows[0] !== undefined && rows[0].submissionId !== intent.submissionId)) {
      return yield* conflict();
    }
    return rows[0];
  });
  // The lookup does not claim either name or start work. A concurrent change can only
  // leave the reader with an earlier nonterminal view, never a false definitive closure.
  const submissionOutcome = Effect.fn('Order.submissionOutcome')(function* submissionOutcome(
    input: SubmissionLookup | RecoveryEvidence,
  ) {
    const recovery = isLookup(input) ? undefined : input;
    const owner = yield* authorize(input, recovery);
    const [alias] = yield* transaction
      .select({ submissionId: submissions.submissionId })
      .from(submissions)
      .where(submissionKey(owner, input.reference))
      .pipe(Effect.mapError(unavailable));
    const unknown = { status: 'UNKNOWN' } as const;
    if (alias === undefined) {
      return unknown;
    }
    const [row] = yield* transaction
      .select()
      .from(submissions)
      .where(submissionKey(owner, alias.submissionId))
      .pipe(Effect.mapError(unavailable));
    if (row === undefined || row.cartId !== input.cartId || row.submissionId !== alias.submissionId) {
      return unknown;
    }
    const stored = yield* Schema.decodeUnknownEffect(frozenJson)(row.intent).pipe(Effect.mapError(inconsistent));
    const { intent, reviewId } = stored;
    if (
      !matchesLookup(stored, input) ||
      intent.submissionId !== alias.submissionId ||
      (input.reference !== reviewId && input.reference !== intent.submissionId)
    ) {
      return unknown;
    }
    const attempt = yield* submissionAttempt(intent, reviewId);
    if (attempt === undefined) {
      // A stop excludes late preparation. It cannot certify settlement by the other owners.
      return { status: row.stoppedBy === null ? 'SUBMITTED' : 'PROCESSING' } as const;
    }
    const state = yield* load(yield* bindingFor(intent, attempt), false, recovery);
    if (
      row.stoppedBy !== null ||
      Option.isNone(state) ||
      !sameIntent(intent, yield* confirmedIntentOf(state.value.bundle))
    ) {
      return unknown;
    }
    const { attempt: current, order } = state.value;
    if (order !== null) {
      return { orderNumber: order.orderNumber, status: 'ACCEPTED' } as const;
    }
    if (current.status === 'CANCELLED') {
      const [closing] = yield* transaction
        .select({ kind: history.kind })
        .from(history)
        .where(
          and(
            eq(history.tenantId, owner.tenantId),
            eq(history.legalEntityId, owner.legalEntityId),
            eq(history.attemptId, current.attemptId),
            eq(history.revision, current.revision),
          ),
        )
        .pipe(Effect.mapError(unavailable));
      if (current.orderId !== null || closing?.kind !== 'CANCELLED') {
        return unknown;
      }
    }
    // A verified closure still awaits proof of refund and release (#2196).
    return { status: 'PROCESSING' } as const;
  });
  const resolveSubmission = Effect.fn('Order.resolveSubmission')(function* resolveSubmission(
    { reference, submission }: ReceiveOrderSubmissionPayload,
    stop: boolean,
  ) {
    const { closingRevisionId, intent, reviewId, sourceRevisionId } = submission;
    const owner = yield* authorize(intent);
    const { cartId, lines, orderCommitmentTime, submissionId } = intent;
    if (
      !matchesIntentPricing(intent) ||
      (reference !== submissionId && reference !== reviewId) ||
      sourceRevisionId === closingRevisionId ||
      intent.closedCartRevision !== intent.cartRevision + 1 ||
      new Set(lines.map((line) => line.occurrenceId)).size !== lines.length ||
      orderCommitmentTime > DateTime.formatIso(yield* trustedNow.pipe(Effect.mapError(unavailable)))
    ) {
      return yield* conflict();
    }
    let claimed = false;
    if (!stop) {
      const encoded = yield* Schema.encodeEffect(frozenJson)(submission).pipe(Effect.mapError(unavailable));
      // Claim both names in the same order, even when two conflicting commands reverse them.
      const names = [...new Set([submissionId, reviewId])].toSorted();
      const inserted = yield* transaction
        .insert(submissions)
        .values(
          names.map((name) => ({
            ...owner,
            receivedBy: operationId,
            reference: name,
            submissionId,
            ...(name === submissionId && { cartId, intent: encoded }),
          })),
        )
        .onConflictDoNothing()
        .returning({ reference: submissions.reference })
        .pipe(Effect.mapError(writeFailure));
      claimed = inserted.length > 0;
    }
    const current = yield* lockSubmission(owner, submissionId);
    if (!sameSubmission(current.submission, submission)) {
      return yield* conflict();
    }
    const [alias] = yield* transaction
      .select({ submissionId: submissions.submissionId })
      .from(submissions)
      .where(submissionKey(owner, reviewId))
      .pipe(Effect.mapError(unavailable));
    if (alias?.submissionId !== submissionId) {
      return yield* conflict();
    }
    const receipt = { orderCommitmentTime, submissionId };
    const attempt = yield* submissionAttempt(intent, reviewId);
    if (attempt !== undefined) {
      // A pre-receipt Attempt cannot prove which review and revisions were frozen.
      if (claimed) {
        return yield* conflict();
      }
      const binding = yield* bindingFor(intent, attempt);
      const state = yield* locked(binding);
      if (current.stopped || !sameIntent(intent, yield* confirmedIntentOf(state.bundle))) {
        return yield* conflict();
      }
      return { ...receipt, binding, status: 'ATTEMPT_EXISTS' } as const;
    }
    if (stop && !current.stopped) {
      yield* transaction
        .update(submissions)
        .set({ stoppedBy: operationId })
        .where(submissionKey(owner, submissionId))
        .pipe(Effect.mapError(writeFailure));
    }
    return { ...receipt, status: stop || current.stopped ? 'STOPPED' : 'RECEIVED' } as const;
  });
  const append = (binding: DirectBinding, kind: Attempt['status'] | 'PREPARED', revision: number, at: Date) =>
    transaction
      .insert(history)
      .values({
        at,
        attemptId: binding.attemptId,
        kind: kind === 'READY' ? 'PREPARED' : kind,
        legalEntityId: binding.legalEntityId,
        operationId,
        revision,
        tenantId: binding.tenantId,
      })
      .pipe(Effect.mapError(writeFailure));
  const transition = Effect.fn('Order.advanceDirect')(function* transition(
    input: typeof MutateDirectSchema.Type,
    status: 'COMMITTED' | 'CANCELLED' | 'PRECOMMIT_FAILED',
    at: Date,
    orderId: string | null,
  ) {
    const { binding, expectedRevision } = input;
    const revision = expectedRevision + 1;
    const [row] = yield* transaction
      .update(attempts)
      .set({ orderId, revision, status, updatedAt: at })
      .where(and(byAttempt(binding), eq(attempts.revision, expectedRevision)))
      .returning({ revision: attempts.revision })
      .pipe(Effect.mapError(writeFailure));
    if (row === undefined) {
      return yield* conflict();
    }
    yield* append(binding, status, revision, at);
    return revision;
  });
  const prepare = Effect.fn('Order.prepareDirect')(function* prepare({
    binding,
    bundle,
  }: typeof PrepareDirectSchema.Type) {
    const owner = yield* authorize(binding);
    if (
      !(yield* verifyDirectPurchase(bundle, binding, 'NEW').pipe(Effect.mapError(unavailable))) ||
      (yield* directBundleHash(bundle)) !== binding.bundleHash
    ) {
      return yield* conflict();
    }
    const { attemptId, bundleHash, bundleId, submissionId } = binding;
    // An exact replay of a previously stored v2 Attempt also works for purchases made
    // before submission receipts were introduced. It cannot create any new effects.
    const existing = yield* load(binding, true);
    if (Option.isSome(existing)) {
      if (!sameBundle(bundle, existing.value.bundle)) {
        return yield* conflict();
      }
      return outcomeOf(existing.value);
    }
    const current = yield* lockSubmission(owner, submissionId);
    if (current.stopped || !sameIntent(current.submission.intent, yield* confirmedIntentOf(bundle))) {
      return yield* conflict();
    }
    const previous = yield* submissionAttempt(current.submission.intent);
    if (previous !== undefined && previous.attemptId !== attemptId) {
      return yield* conflict();
    }
    const buyerPrincipalId = bundle.purchase.buyer.principalId;
    const encoded = yield* Schema.encodeEffect(bundleJson)(bundle).pipe(Effect.mapError(unavailable));
    const now = DateTime.toDateUtc(yield* trustedNow.pipe(Effect.mapError(unavailable)));
    yield* transaction
      .insert(bundles)
      .values({ ...owner, bundleHash, bundleId, buyerPrincipalId, snapshot: encoded })
      .onConflictDoNothing()
      .pipe(Effect.mapError(writeFailure));
    const [inserted] = yield* transaction
      .insert(attempts)
      .values({
        ...owner,
        attemptId,
        bundleHash,
        bundleId,
        buyerPrincipalId,
        commitmentCorrelationId: submissionId,
        createdAt: now,
        revision: 1,
        status: 'READY',
        submissionId,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning({ id: attempts.attemptId })
      .pipe(Effect.mapError(writeFailure));
    const state = yield* locked(binding);
    if (!sameBundle(bundle, state.bundle)) {
      return yield* conflict();
    }
    if (inserted !== undefined) {
      yield* append(binding, 'PREPARED', 1, now);
    }
    return outcomeOf(state);
  });
  // The attempt lock serializes revisions. A retry may refresh owner observations, but
  // cannot replace the original inventory reservation, confirmation or protection.
  const checkInventoryLineage = Effect.fn('Order.checkInventoryLineage')(function* checkInventoryLineage(
    proofs: CommitDirect['proofs'],
  ) {
    const { binding, expectedRevision } = proofs;
    if (expectedRevision === 1) {
      return true;
    }
    const [prior] = yield* transaction
      .select({ hash: intents.inputHash, result: intents.result })
      .from(intents)
      .where(
        and(
          eq(intents.tenantId, binding.tenantId),
          eq(intents.legalEntityId, binding.legalEntityId),
          eq(intents.attemptId, binding.attemptId),
          eq(intents.stage, 'PROOF'),
          eq(intents.status, 'COMPLETE'),
        ),
      )
      .orderBy(desc(sql`(${intents.data}->>'expectedRevision')::int`))
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    if (prior === undefined) {
      return true;
    }
    if (
      prior.result === null ||
      (yield* hashOrderIdentity(prior.result).pipe(Effect.mapError(inconsistent))) !== prior.hash
    ) {
      return false;
    }
    const previous = yield* Schema.decodeUnknownEffect(proofJson)(prior.result).pipe(Effect.mapError(inconsistent));
    const [{ inventory }] = proofs.items;
    const [{ inventory: original }] = previous.items;
    if (
      !sameBinding(binding, previous.binding) ||
      inventory.reservationId !== original.reservationId ||
      inventory.confirmationId !== original.confirmationId ||
      inventory.proofId !== original.proofId ||
      !DateTime.Equivalence(inventory.issuedAt, original.issuedAt) ||
      !DateTime.Equivalence(inventory.expiresAt, original.expiresAt) ||
      (original.confirmationIssuedAt !== undefined &&
        (inventory.confirmationIssuedAt === undefined ||
          !DateTime.Equivalence(inventory.confirmationIssuedAt, original.confirmationIssuedAt))) ||
      (original.confirmationExpiresAt !== undefined &&
        (inventory.confirmationExpiresAt === undefined ||
          !DateTime.Equivalence(inventory.confirmationExpiresAt, original.confirmationExpiresAt)))
    ) {
      return false;
    }
    return true;
  });
  const record = Effect.fn('Order.recordDirectProofs')(function* record(proofs: CommitDirect['proofs']) {
    const { binding, expectedRevision, proofSetId, requestId, version } = proofs;
    const owner = yield* authorize(binding);
    const { attempt, bundle, order } = yield* locked(binding);
    if (order === null) {
      if (
        attempt.revision !== expectedRevision ||
        attempt.status === 'CANCELLED' ||
        !validDirectProofs(
          { binding, expectedRevision, proofs, purchaseValue: bundle.commercial.purchaseValue },
          bundle,
          DateTime.formatIso(yield* trustedNow.pipe(Effect.mapError(unavailable))),
        )
      ) {
        return yield* conflict();
      }
      if (!(yield* checkInventoryLineage(proofs))) {
        return yield* conflict();
      }
      const result = yield* Schema.encodeEffect(proofJson)(proofs).pipe(Effect.mapError(unavailable));
      const inputHash = yield* hashOrderIdentity(result).pipe(Effect.mapError(unavailable));
      yield* transaction
        .insert(intents)
        .values({
          ...owner,
          attemptId: binding.attemptId,
          businessKey: `direct:${binding.attemptId}:${expectedRevision}`,
          buyerPrincipalId: attempt.buyerPrincipalId,
          data: { binding, expectedRevision, version },
          inputHash,
          intentId: requestId,
          proofRef: proofSetId,
          result,
          stage: 'PROOF',
          status: 'COMPLETE',
        })
        .onConflictDoNothing()
        .pipe(Effect.mapError(writeFailure));
    }
    if (!sameProofs(yield* retained(proofs), proofs)) {
      return yield* conflict();
    }
    return { proofSetId, requestId, status: proofs.status };
  });
  const commit = Effect.fn('Order.commitDirect')(function* commit(input: CommitDirect) {
    const { binding, expectedRevision, proofs } = input;
    const owner = yield* authorize(binding);
    const { attempt, bundle, order } = yield* locked(binding);
    if (
      !purchaseValueMatchesFrozenBundle(input.purchaseValue, bundle.commercial.purchaseValue) ||
      !sameBinding(proofs.binding, binding) ||
      !sameProofs(yield* retained(proofs), proofs)
    ) {
      return yield* conflict();
    }
    if (order !== null) {
      if (
        expectedRevision !== order.expectedRevision ||
        !sameAuthority(input.authority, order.authority) ||
        order.paymentAuthorizationId !== proofs.payment.authorizationId ||
        order.requestId !== proofs.requestId ||
        order.proofSetId !== proofs.proofSetId
      ) {
        return yield* conflict();
      }
      return { first: false, result: resultOf(order) };
    }
    if (attempt.status === 'CANCELLED' || attempt.revision !== expectedRevision) {
      return yield* conflict();
    }
    const allocation = yield* allocateTimedOrderNumber(transaction, owner).pipe(Effect.mapError(writeFailure));
    const now = yield* trustedNow.pipe(Effect.mapError(unavailable));
    const committedAt = DateTime.formatIso(now);
    if (
      allocation === undefined ||
      !validCommitAuthority(input, bundle, committedAt) ||
      !validDirectProofs(input, bundle, committedAt)
    ) {
      return yield* new OrderCommitmentRejected({
        code: 'order_commitment_ineligible',
        reason: 'The purchase guarantees are not current',
      });
    }
    // The database sample precedes the application check. Translating only the remaining
    // duration to that clock charges all subsequent waits, including the outbox write.
    const { databaseTimeMs, orderNumber } = allocation;
    const remainingMs = directProofExpiryMs(input, bundle) - DateTime.toEpochMillis(now);
    const accepted: typeof DirectOrderSchema.Type = {
      acceptedAt: DateTime.makeUnsafe(bundle.orderCommitmentTime),
      authority: input.authority,
      binding,
      commitDeadline: DateTime.makeUnsafe(databaseTimeMs + remainingMs),
      committedAt: now,
      expectedRevision,
      orderNumber,
      orderRef: {
        moduleId: 'commerce.order',
        resourceId: `order:${operationId}`,
        resourceType: 'commerce.order.order',
        tenantId: owner.tenantId,
      },
      paymentAuthorizationId: proofs.payment.authorizationId,
      proofSetId: proofs.proofSetId,
      recordedBy: scope.principalId,
      requestId: proofs.requestId,
      revision: expectedRevision + 1,
      status: 'COMMITTED',
      version: 'accepted-order.v2',
    };
    const value = yield* Schema.encodeEffect(DirectOrderSchema)(accepted).pipe(Effect.mapError(unavailable));
    const orderId = accepted.orderRef.resourceId;
    const at = DateTime.toDateUtc(now);
    yield* transaction
      .insert(orders)
      .values({
        ...owner,
        attemptId: binding.attemptId,
        committedAt: at,
        orderId,
        orderNumber,
        snapshot: value,
        submissionId: binding.submissionId,
      })
      .pipe(Effect.mapError(writeFailure));
    yield* transition(input, 'COMMITTED', at, orderId);
    return { first: true, result: resultOf(accepted) };
  });
  const finish = (status: 'CANCELLED' | 'PRECOMMIT_FAILED') =>
    Effect.fn('Order.finishDirect')(function* finishAttempt(input: typeof MutateDirectSchema.Type) {
      const state = yield* locked(input.binding);
      if (state.order !== null || state.attempt.status === 'CANCELLED') {
        return outcomeOf(state);
      }
      if (state.attempt.revision !== input.expectedRevision) {
        return yield* conflict();
      }
      const revision = yield* transition(
        input,
        status,
        DateTime.toDateUtc(yield* trustedNow.pipe(Effect.mapError(unavailable))),
        null,
      );
      return outcomeOf({ ...state, attempt: { ...state.attempt, revision, status } });
    });
  const outcome = (binding: DirectBinding) =>
    load(binding, false).pipe(
      Effect.map((state): DirectOutcome => (Option.isNone(state) ? { status: 'UNKNOWN' } : outcomeOf(state.value))),
      Effect.catchIf(
        (error) => error.code === 'order_commitment_conflict',
        () => Effect.succeed({ status: 'INCONSISTENT' } as const),
      ),
    );
  return {
    close: finish('CANCELLED'),
    commit,
    fail: finish('PRECOMMIT_FAILED'),
    outcome,
    prepare,
    receive: (input: ReceiveOrderSubmissionPayload) => resolveSubmission(input, false),
    record,
    stopSubmission: (input: ReceiveOrderSubmissionPayload) => resolveSubmission(input, true),
    submissionOutcome,
  };
};

export const loadCancellableLine = Effect.fn('Order.loadCancellableLine')(function* loadCancellableLine(
  transaction: ScopedTransactionExecutor,
  scope: Scope,
  orderId: string,
  lineId: string,
) {
  const [row] = yield* transaction
    .select({ hash: bundles.bundleHash, snapshot: bundles.snapshot })
    .from(orders)
    .innerJoin(
      attempts,
      and(
        scopeOf(attempts, scope),
        eq(attempts.orderId, orders.orderId),
        eq(attempts.attemptId, orders.attemptId),
        eq(attempts.status, 'COMMITTED'),
      ),
    )
    .innerJoin(bundles, and(scopeOf(bundles, scope), eq(bundles.bundleId, attempts.bundleId)))
    .where(and(scopeOf(orders, scope), eq(orders.orderId, orderId)))
    .for('update', { of: attempts })
    .pipe(Effect.mapError(unavailable));
  if (row === undefined) {
    return yield* denied();
  }
  const bundle = yield* decodeDirectBundle(row.snapshot, row.hash);
  const line = bundle.purchase.lines.find((item) => item.lineId === lineId);
  if (line === undefined) {
    return yield* denied();
  }
  return { quantity: line.quantity, unit: line.unit };
});

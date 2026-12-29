import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { and, eq } from 'drizzle-orm';
import { DateTime, Effect, Schema, Struct } from 'effect';

import type { DirectBundle } from '../../shared/domain/direct-order.ts';
import { DirectOrderSchema, validCommitAuthority, verifyDirectPurchase } from '../../shared/domain/direct-order.ts';
import {
  CommittedOrderSchema,
  OrderAcceptanceBundleSchema,
  OrderCommitmentRejected,
} from '../../shared/domain/order-commitment.ts';
import { OrderRefSchema } from '../../shared/resources/order.ts';
import { acceptanceBundles, commitmentAttempts, committedOrders, consumptionObligations } from '../db/schema.ts';
import { hashOrderIdentity, sameOrderBinding } from './order-commitment-persistence.ts';
import { decodeDirectBundle } from './direct-order-persistence.ts';

const acceptedOrderColumns = {
  approvalRequestId: committedOrders.approvalRequestId,
  attemptId: committedOrders.attemptId,
  bundle: acceptanceBundles.snapshot,
  bundleApprovalRequestId: acceptanceBundles.approvalRequestId,
  bundleHash: acceptanceBundles.bundleHash,
  bundleId: acceptanceBundles.bundleId,
  buyerPrincipalId: acceptanceBundles.buyerPrincipalId,
  commitmentCorrelationId: commitmentAttempts.commitmentCorrelationId,
  committedAt: committedOrders.committedAt,
  completedAt: consumptionObligations.completedAt,
  consumptionIntent: consumptionObligations.consumptionIntent,
  legalEntityId: committedOrders.legalEntityId,
  orderId: committedOrders.orderId,
  orderNumber: committedOrders.orderNumber,
  snapshot: committedOrders.snapshot,
  submissionId: committedOrders.submissionId,
  tenantId: committedOrders.tenantId,
};

export const acceptedRows = (transaction: ScopedTransactionExecutor) =>
  transaction
    .select(acceptedOrderColumns)
    .from(committedOrders)
    .innerJoin(
      commitmentAttempts,
      and(
        eq(commitmentAttempts.tenantId, committedOrders.tenantId),
        eq(commitmentAttempts.legalEntityId, committedOrders.legalEntityId),
        eq(commitmentAttempts.attemptId, committedOrders.attemptId),
      ),
    )
    .innerJoin(
      acceptanceBundles,
      and(
        eq(acceptanceBundles.tenantId, commitmentAttempts.tenantId),
        eq(acceptanceBundles.legalEntityId, commitmentAttempts.legalEntityId),
        eq(acceptanceBundles.bundleId, commitmentAttempts.bundleId),
        eq(acceptanceBundles.bundleHash, commitmentAttempts.bundleHash),
      ),
    )
    .leftJoin(
      consumptionObligations,
      and(
        eq(consumptionObligations.tenantId, committedOrders.tenantId),
        eq(consumptionObligations.legalEntityId, committedOrders.legalEntityId),
        eq(consumptionObligations.orderId, committedOrders.orderId),
      ),
    );

export interface StoredAcceptedOrder {
  readonly approvalRequestId: string | null;
  readonly attemptId: string;
  readonly bundle: Schema.Json;
  readonly bundleApprovalRequestId: string | null;
  readonly bundleHash: string;
  readonly bundleId: string;
  readonly buyerPrincipalId: string | null;
  readonly commitmentCorrelationId: string;
  readonly committedAt: Date;
  readonly consumptionIntent: string | null;
  readonly legalEntityId: string;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly snapshot: unknown;
  readonly submissionId: string | null;
  readonly tenantId: string;
}

const legacyVersion = 'order-acceptance-bundle.v1';
const VersionSchema = Schema.Struct({
  bundleVersion: Schema.Literals([legacyVersion, 'order-acceptance-bundle.v2']),
});
const LegacyIdentitySchema = Schema.StructWithRest(
  Schema.Struct({ bundleHash: Schema.String, bundleVersion: Schema.Literal(legacyVersion) }),
  [Schema.Record(Schema.String, Schema.Json)],
);
const TimesSchema = Schema.Struct({
  acceptedAt: Schema.DateTimeUtcFromString,
  committedAt: Schema.DateTimeUtcFromString,
});
// Order number and consumption status live outside the immutable v1 snapshot.
const LegacyCommitSchema = Schema.toCodecJson(
  Schema.Struct(Struct.omit(CommittedOrderSchema.fields, ['orderNumber', 'consumptionStatus'])),
);
const LegacyBundleSchema = Schema.Struct({
  approvalRequestRef: OrderAcceptanceBundleSchema.fields.approvalRequestRef,
  bundleRef: OrderAcceptanceBundleSchema.fields.bundleRef,
  buyerPrincipalId: OrderAcceptanceBundleSchema.fields.buyerPrincipalId,
  legalEntityId: OrderAcceptanceBundleSchema.fields.legalEntityId,
  orderCommitmentTime: OrderAcceptanceBundleSchema.fields.orderCommitmentTime,
});
const invalid = () =>
  new OrderCommitmentRejected({
    code: 'order_commitment_unavailable',
    reason: 'Accepted Order binding is unavailable',
  });
const invalidBy = (cause: unknown) => Object.defineProperty(invalid(), 'cause', { value: cause });

const mismatchedProofs = (row: StoredAcceptedOrder, commit: typeof LegacyCommitSchema.Type) => {
  const { approvalIssuer, approvalProof, binding, commitmentCorrelationId, pricingProof } = commit;
  const price = pricingProof.confirmation.binding;
  const { evidence } = approvalProof;
  const finalBinding = evidence.finalBindingEvidence?.binding;
  return (
    approvalProof.status !== 'APPROVAL_VALID' ||
    approvalIssuer.buyerPrincipalId !== row.buyerPrincipalId ||
    evidence.actorPrincipalId !== row.buyerPrincipalId ||
    commitmentCorrelationId !== row.commitmentCorrelationId ||
    evidence.commitmentCorrelationId !== commitmentCorrelationId ||
    approvalProof.requestRef.tenantId !== row.tenantId ||
    approvalProof.requestRef.resourceId !== row.approvalRequestId ||
    finalBinding === undefined ||
    !sameOrderBinding(binding, finalBinding) ||
    price.attemptRef !== row.attemptId ||
    price.decisionBundleRef !== row.bundleId ||
    price.decisionBundleHash !== row.bundleHash ||
    price.decisionBundleVersion !== binding.bundleVersion
  );
};

const validateLegacy = Effect.fn('AcceptedOrder.validateLegacy')(function* validateLegacy(
  row: StoredAcceptedOrder,
  times: typeof TimesSchema.Type,
) {
  const matches = (ref: { readonly resourceId: string; readonly tenantId: string }, id: string | null) =>
    ref.tenantId === row.tenantId && ref.resourceId === id;
  // Hash the original JSON without imposing today's projection shape on historical optional fields.
  const { bundleHash, ...identity } = yield* Schema.decodeUnknownEffect(LegacyIdentitySchema)(row.bundle);
  const legacy = yield* Schema.decodeUnknownEffect(LegacyBundleSchema)(identity);
  const commit = yield* Schema.decodeUnknownEffect(LegacyCommitSchema)(row.snapshot);
  const { approvalRequestRef, binding, consumptionIntent, orderRef: storedRef } = commit;
  if (
    mismatchedProofs(row, commit) ||
    consumptionIntent !== row.consumptionIntent ||
    !matches(storedRef, row.orderId) ||
    !matches(binding.attemptRef, row.attemptId) ||
    !matches(binding.bundleRef, row.bundleId) ||
    binding.bundleHash !== row.bundleHash ||
    !matches(legacy.bundleRef, row.bundleId) ||
    legacy.legalEntityId !== row.legalEntityId ||
    legacy.buyerPrincipalId !== row.buyerPrincipalId ||
    !matches(approvalRequestRef, row.approvalRequestId) ||
    !matches(legacy.approvalRequestRef, row.approvalRequestId) ||
    row.bundleApprovalRequestId !== row.approvalRequestId ||
    DateTime.toEpochMillis(times.acceptedAt) !== DateTime.toEpochMillis(legacy.orderCommitmentTime) ||
    row.submissionId !== null ||
    bundleHash !== row.bundleHash ||
    (yield* hashOrderIdentity(identity)) !== row.bundleHash
  ) {
    return yield* invalid();
  }
  return row.bundle;
});

interface AcceptedOrderFacts {
  readonly acceptedAt: DateTime.Utc;
  readonly committedAt: DateTime.Utc;
  readonly orderNumber: string;
  readonly orderRef: typeof OrderRefSchema.Type;
}

/** An accepted Order with its frozen purchase: the immutable v1 snapshot as stored, or the decoded v2 bundle. */
export type AcceptedOrder =
  | (AcceptedOrderFacts & { readonly bundle: Schema.Json; readonly bundleVersion: typeof legacyVersion })
  | (AcceptedOrderFacts & { readonly bundle: DirectBundle; readonly bundleVersion: 'order-acceptance-bundle.v2' });

export const acceptedOrderOf = Effect.fn('AcceptedOrder.read')(function* acceptedOrderOf(
  row: StoredAcceptedOrder,
): Effect.fn.Return<AcceptedOrder, OrderCommitmentRejected | Schema.SchemaError> {
  const { bundleVersion } = yield* Schema.decodeUnknownEffect(VersionSchema)(row.bundle);
  const orderRef = yield* Schema.decodeUnknownEffect(OrderRefSchema)({
    moduleId: 'commerce.order',
    resourceId: row.orderId,
    resourceType: 'commerce.order.order',
    tenantId: row.tenantId,
  });
  const times = yield* Schema.decodeUnknownEffect(TimesSchema)(row.snapshot);
  if (
    DateTime.isLessThan(times.committedAt, times.acceptedAt) ||
    DateTime.toEpochMillis(times.committedAt) !== DateTime.toEpochMillis(DateTime.makeUnsafe(row.committedAt))
  ) {
    return yield* invalid();
  }
  const common = { ...times, orderNumber: row.orderNumber, orderRef };
  if (bundleVersion === legacyVersion) {
    const bundle = yield* validateLegacy(row, times);
    return { ...common, bundle, bundleVersion } as const;
  }
  const commit = yield* Schema.decodeUnknownEffect(Schema.toCodecJson(DirectOrderSchema))(row.snapshot);
  const bundle = yield* decodeDirectBundle(row.bundle, row.bundleHash);
  const { purchase } = bundle;
  const { binding } = commit;
  if (
    row.commitmentCorrelationId !== row.submissionId ||
    commit.expectedRevision + 1 !== commit.revision ||
    !validCommitAuthority(commit, bundle, DateTime.formatIso(commit.committedAt)) ||
    [row.consumptionIntent, row.approvalRequestId, row.bundleApprovalRequestId].some((value) => value !== null) ||
    row.buyerPrincipalId !== purchase.buyer.principalId ||
    row.submissionId !== purchase.submissionId ||
    DateTime.formatIso(commit.acceptedAt) !== bundle.orderCommitmentTime ||
    commit.orderNumber !== row.orderNumber ||
    !Schema.toEquivalence(OrderRefSchema)(commit.orderRef, orderRef) ||
    binding.tenantId !== row.tenantId ||
    binding.legalEntityId !== row.legalEntityId ||
    // A stored Order keeps the rules it was accepted under and is never recomputed (#2394, #2183).
    !(yield* verifyDirectPurchase(bundle, binding, 'RETAINED').pipe(Effect.mapError(invalidBy))) ||
    binding.attemptId !== row.attemptId ||
    binding.bundleHash !== row.bundleHash ||
    binding.bundleId !== row.bundleId
  ) {
    return yield* invalid();
  }
  return { ...common, bundle, bundleVersion } as const;
});

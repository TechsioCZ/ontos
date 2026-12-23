import { DateTime, Effect, Schema } from 'effect';

import { DirectBindingSchema, DirectOrderSchema } from '../../shared/domain/direct-order.ts';
import {
  CommittedOrderSchema,
  OrderAcceptanceBundleSchema,
  OrderCommitmentRejected,
} from '../../shared/domain/order-commitment.ts';
import { OrderRefSchema } from '../../shared/resources/order.ts';
import { acceptanceBundles, committedOrders } from '../db/schema.ts';
import { hashOrderIdentity } from './order-commitment-persistence.ts';
import { decodeDirectBundle } from './direct-order-persistence.ts';

export const acceptedOrderColumns = {
  approvalRequestId: committedOrders.approvalRequestId,
  attemptId: committedOrders.attemptId,
  bundle: acceptanceBundles.snapshot,
  bundleApprovalRequestId: acceptanceBundles.approvalRequestId,
  bundleHash: acceptanceBundles.bundleHash,
  bundleId: acceptanceBundles.bundleId,
  buyerPrincipalId: acceptanceBundles.buyerPrincipalId,
  committedAt: committedOrders.committedAt,
  legalEntityId: committedOrders.legalEntityId,
  orderId: committedOrders.orderId,
  orderNumber: committedOrders.orderNumber,
  snapshot: committedOrders.snapshot,
  submissionId: committedOrders.submissionId,
  tenantId: committedOrders.tenantId,
};

export interface StoredAcceptedOrder {
  readonly approvalRequestId: string | null;
  readonly attemptId: string;
  readonly bundle: Schema.Json;
  readonly bundleApprovalRequestId: string | null;
  readonly bundleHash: string;
  readonly bundleId: string;
  readonly buyerPrincipalId: string | null;
  readonly committedAt: Date;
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
const LegacyCommitSchema = Schema.Struct({
  approvalRequestRef: CommittedOrderSchema.fields.approvalRequestRef,
  binding: CommittedOrderSchema.fields.binding,
  orderRef: OrderRefSchema,
});
const LegacyBundleSchema = Schema.Struct({
  approvalRequestRef: OrderAcceptanceBundleSchema.fields.approvalRequestRef,
  bundleRef: OrderAcceptanceBundleSchema.fields.bundleRef,
  buyerPrincipalId: OrderAcceptanceBundleSchema.fields.buyerPrincipalId,
  legalEntityId: OrderAcceptanceBundleSchema.fields.legalEntityId,
  orderCommitmentTime: OrderAcceptanceBundleSchema.fields.orderCommitmentTime,
});
const DirectCommitSchema = Schema.Struct({
  ...TimesSchema.fields,
  binding: DirectBindingSchema,
  orderNumber: Schema.String,
  orderRef: OrderRefSchema,
  version: DirectOrderSchema.fields.version,
});

const invalid = () =>
  new OrderCommitmentRejected({
    code: 'order_commitment_unavailable',
    reason: 'Accepted Order binding is unavailable',
  });

const validateLegacy = Effect.fn('AcceptedOrder.validateLegacy')(function* validateLegacy(
  row: StoredAcceptedOrder,
  times: typeof TimesSchema.Type,
) {
  const matches = (ref: { readonly resourceId: string; readonly tenantId: string }, id: string | null) =>
    ref.tenantId === row.tenantId && ref.resourceId === id;
  // Hash the original JSON without imposing today's projection shape on historical optional fields.
  const { bundleHash, ...identity } = yield* Schema.decodeUnknownEffect(LegacyIdentitySchema)(row.bundle);
  const legacy = yield* Schema.decodeUnknownEffect(LegacyBundleSchema)(identity);
  const {
    approvalRequestRef,
    binding,
    orderRef: storedRef,
  } = yield* Schema.decodeUnknownEffect(LegacyCommitSchema)(row.snapshot);
  if (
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
    DateTime.toEpochMillis(times.committedAt) < DateTime.toEpochMillis(times.acceptedAt) ||
    row.submissionId !== null ||
    bundleHash !== row.bundleHash ||
    (yield* hashOrderIdentity(identity)) !== row.bundleHash
  ) {
    return yield* invalid();
  }
  return row.bundle;
});

export const acceptedOrderOf = Effect.fn('AcceptedOrder.read')(function* acceptedOrderOf(row: StoredAcceptedOrder) {
  const { bundleVersion } = yield* Schema.decodeUnknownEffect(VersionSchema)(row.bundle);
  const orderRef = yield* Schema.decodeUnknownEffect(OrderRefSchema)({
    moduleId: 'commerce.order',
    resourceId: row.orderId,
    resourceType: 'commerce.order.order',
    tenantId: row.tenantId,
  });
  const times = yield* Schema.decodeUnknownEffect(TimesSchema)(row.snapshot);
  if (DateTime.toEpochMillis(times.committedAt) !== DateTime.toEpochMillis(DateTime.makeUnsafe(row.committedAt))) {
    return yield* invalid();
  }
  const common = { ...times, orderNumber: row.orderNumber, orderRef };
  if (bundleVersion === legacyVersion) {
    const bundle = yield* validateLegacy(row, times);
    return { ...common, bundle, bundleVersion } as const;
  }
  const commit = yield* Schema.decodeUnknownEffect(DirectCommitSchema)(row.snapshot);
  const bundle = yield* decodeDirectBundle(row.bundle, row.bundleHash);
  const { purchase } = bundle;
  const { binding } = commit;
  if (
    row.submissionId !== purchase.submissionId ||
    DateTime.formatIso(commit.acceptedAt) !== bundle.orderCommitmentTime ||
    commit.orderNumber !== row.orderNumber ||
    commit.orderRef.tenantId !== row.tenantId ||
    commit.orderRef.resourceId !== row.orderId ||
    binding.tenantId !== row.tenantId ||
    binding.legalEntityId !== row.legalEntityId ||
    binding.continuityId !== purchase.authority.proof.id ||
    binding.attemptId !== row.attemptId ||
    binding.bundleHash !== row.bundleHash ||
    binding.bundleId !== row.bundleId ||
    binding.submissionId !== purchase.submissionId ||
    purchase.tenantId !== row.tenantId ||
    purchase.legalEntityId !== row.legalEntityId
  ) {
    return yield* invalid();
  }
  return { ...common, bundle, bundleVersion } as const;
});

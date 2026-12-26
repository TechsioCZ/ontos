import { OrderNumberSchema } from '@app/commerce-order-contracts/order-invoice';
import { DateTime, Effect, Match, Option, Schema } from 'effect';
import { OrderRefSchema } from '../resources/order.ts';
import { AcceptedPurchaseSchema, isAcceptedPurchaseValid } from './accepted-purchase.ts';
import { AcceptedCommercialSchema, commercialTrustOf, isAcceptedCommercialValid } from './accepted-commercial.ts';
import type { CommercialAdmission, CommercialTrust } from './accepted-commercial.ts';
import {
  AcceptedPricingSchema,
  isAcceptedPricingValid,
  PreparedPricingSchema,
  preparedPricingOf,
  requiresPricingHandoff,
} from './accepted-pricing.ts';

const id = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(256));
const revision = Schema.Int.check(Schema.isGreaterThan(0));
const instant = id.check(
  Schema.makeFilter((value) => Option.exists(DateTime.make(value), (date) => DateTime.formatIso(date) === value)),
);
const hash = id.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const selection = {
  occurrenceId: id.pipe(Schema.brand('PurchaseDemandOccurrenceId')),
  selectionId: id.pipe(Schema.brand('SelectionId')),
  selectionRevision: revision,
};
export const DirectBindingSchema = Schema.Struct({
  attemptId: id.pipe(Schema.brand('AttemptId')),
  bundleHash: hash,
  bundleId: id.pipe(Schema.brand('BundleId')),
  continuityId: id.pipe(Schema.brand('ContinuityId')),
  legalEntityId: id.check(Schema.isUUID()).pipe(Schema.brand('LegalEntityId')),
  submissionId: id.pipe(Schema.brand('OrderSubmissionRef')),
  tenantId: id.check(Schema.isUUID()).pipe(Schema.brand('TenantId')),
});
export type DirectBinding = typeof DirectBindingSchema.Type;

/** Only purchase facts known before the Gate creates an Attempt belong to this identity. */
export const DirectBundleSchema = Schema.Struct({
  bundleVersion: Schema.Literal('order-acceptance-bundle.v2'),
  candidateHash: hash,
  candidateId: id.pipe(Schema.brand('CandidateId')),
  commercial: AcceptedCommercialSchema,
  orderCommitmentTime: instant,
  preparedPricing: Schema.optionalKey(PreparedPricingSchema),
  prospective: Schema.NonEmptyArray(
    Schema.Struct({
      ...selection,
      assortmentRef: id,
      availabilityRef: id,
    }),
  ),
  purchase: AcceptedPurchaseSchema,
});
export type DirectBundle = typeof DirectBundleSchema.Type;
export const PrepareDirectSchema = Schema.Struct({ binding: DirectBindingSchema, bundle: DirectBundleSchema });
export const MutateDirectSchema = Schema.Struct({ binding: DirectBindingSchema, expectedRevision: revision });

const proof = {
  attemptId: id.pipe(Schema.brand('AttemptId')),
  bundleHash: hash,
  expiresAt: Schema.DateTimeUtcFromString,
  issuedAt: Schema.DateTimeUtcFromString,
  proofId: id.pipe(Schema.brand('ProofId')),
  verifiedAt: Schema.DateTimeUtcFromString,
};
const amountMinor = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
);
const paymentCondition = Schema.Union([
  Schema.TaggedStruct('PREPAID_COLLECTION', {
    collectOperationId: id.pipe(Schema.brand('CollectOperationId')),
    coverageRevision: revision,
    coveredMinor: amountMinor,
  }),
  Schema.TaggedStruct('ZERO_PAYABLE', {}),
  Schema.TaggedStruct('DEFERRED_NET_DAYS', { entitlementEvidenceRef: id, netDays: Schema.Int }),
  Schema.TaggedStruct('COD_DELIVERY_OFFER', { capabilityEvidenceRef: id, deliveryOfferRef: id }),
  Schema.TaggedStruct('PICKUP_CAPABILITY', { capabilityEvidenceRef: id, pickupCapabilityRef: id }),
]);

/** The Gate supplies the completed request. Individual issuers bind their guarantees to the same Attempt. */
export const DirectProofsSchema = Schema.Struct({
  binding: DirectBindingSchema,
  expectedRevision: revision,
  items: Schema.NonEmptyArray(
    Schema.Struct({
      ...selection,
      assortment: Schema.Struct({
        ...proof,
        componentVariantIds: Schema.Array(id.pipe(Schema.brand('VariantId'))),
        issuer: Schema.Literal('commerce.assortment'),
        kind: Schema.Literals(['PURCHASE', 'COMMITMENT_CONFIRMATION']),
      }),
      inventory: Schema.Struct({
        ...proof,
        confirmationId: id.pipe(Schema.brand('ConfirmationId')),
        issuer: Schema.Literal('commerce.inventory'),
        kind: Schema.Literal('COMMITMENT_PROTECTION'),
        quantity: id,
        reservationId: id.pipe(Schema.brand('ReservationId')),
        unit: id,
      }),
    }),
  ),
  payment: Schema.Struct({
    ...proof,
    amountMinor,
    authorizationId: id.pipe(Schema.brand('AuthorizationId')),
    condition: paymentCondition,
    currency: Schema.Literal('CZK'),
    issuer: Schema.Literal('commerce.payment'),
    method: AcceptedCommercialSchema.fields.payment.fields.method,
    orderCommitmentTime: instant,
    termId: id.pipe(Schema.brand('TermId')),
    termRevision: id,
  }),
  pricing: AcceptedPricingSchema,
  promotion: Schema.optionalKey(
    Schema.Struct({
      ...proof,
      issuer: Schema.Literal('commerce.promotion'),
      promotionResultRef: id,
    }),
  ),
  proofSetId: id.pipe(Schema.brand('ProofSetId')),
  requestId: id.pipe(Schema.brand('RequestId')),
  status: Schema.Literal('COMPLETE'),
  version: Schema.Literal('order-commitment-proof-set.v2'),
});
// The verified Gate obtains a fresh decision for this exact revision, covering the write even after a lock wait.
const CommitAuthoritySchema = Schema.Struct({
  ...proof,
  decision: Schema.Literals(['GRANTED', 'REVOKED']),
  expectedRevision: revision,
  issuer: Schema.Literal('commerce.customer-context'),
  protectedThroughCommit: Schema.Boolean,
  submissionProof: AcceptedPurchaseSchema.fields.authority.fields.proof,
});
export const CommitDirectSchema = Schema.Struct({
  authority: CommitAuthoritySchema,
  ...MutateDirectSchema.fields,
  proofs: DirectProofsSchema,
  purchaseValue: AcceptedCommercialSchema.fields.purchaseValue,
});
export type CommitDirect = typeof CommitDirectSchema.Type;
export const DirectReceiptSchema = Schema.Struct({
  orderNumber: OrderNumberSchema,
  orderRef: OrderRefSchema,
  revision,
  status: Schema.Literal('COMMITTED'),
});
export const DirectOutcomeSchema = Schema.Union([
  DirectReceiptSchema,
  Schema.Struct({ revision, status: Schema.Literals(['READY', 'RETRYABLE', 'CLOSED']) }),
  Schema.Struct({ status: Schema.Literals(['UNKNOWN', 'INCONSISTENT']) }),
]);
export type DirectOutcome = typeof DirectOutcomeSchema.Type;
export const DirectOrderSchema = Schema.Struct({
  ...DirectReceiptSchema.fields,
  ...MutateDirectSchema.fields,
  acceptedAt: Schema.DateTimeUtcFromString,
  authority: CommitAuthoritySchema,
  committedAt: Schema.DateTimeUtcFromString,
  paymentAuthorizationId: DirectProofsSchema.fields.payment.fields.authorizationId,
  proofSetId: DirectProofsSchema.fields.proofSetId,
  recordedBy: id,
  requestId: DirectProofsSchema.fields.requestId,
  version: Schema.Literal('accepted-order.v2'),
});

const sameBinding = Schema.toEquivalence(DirectBindingSchema);
type Line = DirectBundle['purchase']['lines'][number];
const matches = (line: Line) => (item: DirectBundle['prospective'][number] | CommitDirect['proofs']['items'][number]) =>
  item.occurrenceId === line.occurrenceId &&
  item.selectionId === line.selectionId &&
  item.selectionRevision === line.selectionRevision;

const validDirectPurchase = (bundle: DirectBundle, binding: DirectBinding, trust: CommercialTrust) => {
  const { commercial, orderCommitmentTime, prospective, purchase } = bundle;
  return (
    (bundle.preparedPricing === undefined
      ? !requiresPricingHandoff(commercial.pricing)
      : preparedPricingOf(bundle) !== undefined) &&
    DateTime.formatIso(purchase.operationTime) === orderCommitmentTime &&
    purchase.tenantId === binding.tenantId &&
    purchase.legalEntityId === binding.legalEntityId &&
    purchase.submissionId === binding.submissionId &&
    purchase.authority.proof.id === binding.continuityId &&
    isAcceptedPurchaseValid(purchase) &&
    isAcceptedCommercialValid(commercial, purchase, orderCommitmentTime, trust) &&
    prospective.length === purchase.lines.length &&
    purchase.lines.every((line) => prospective.some(matches(line)))
  );
};

/** `validDirectPurchase` with the trusted facts it needs; a new admission and a retained Bundle differ (#2394). */
export const verifyDirectPurchase = (bundle: DirectBundle, binding: DirectBinding, admission: CommercialAdmission) =>
  commercialTrustOf(bundle.purchase, admission).pipe(
    Effect.map((trust) => validDirectPurchase(bundle, binding, trust)),
  );

type Evidence =
  | CommitDirect['authority']
  | NonNullable<CommitDirect['proofs']['promotion']>
  | CommitDirect['proofs']['payment']
  | CommitDirect['proofs']['items'][number]['assortment']
  | CommitDirect['proofs']['items'][number]['inventory'];
const current = (value: Evidence, binding: DirectBinding, now: string) =>
  value.attemptId === binding.attemptId &&
  value.bundleHash === binding.bundleHash &&
  DateTime.toEpochMillis(value.issuedAt) <= DateTime.toEpochMillis(value.verifiedAt) &&
  DateTime.formatIso(value.verifiedAt) <= now &&
  now < DateTime.formatIso(value.expiresAt);

const paymentMatches = (bundle: DirectBundle, authorization: CommitDirect['proofs']['payment']) => {
  const { delivery, payable, payment } = bundle.commercial;
  const { method, resolution } = payment;
  const { condition } = authorization;
  const [whole = '0', fraction = ''] = payable.amount.split('.');
  const minor = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  if (
    !('definition' in resolution) ||
    authorization.termId !== resolution.definition.paymentTermRef.resourceId ||
    authorization.termRevision !== resolution.definition.semanticRevisionId ||
    authorization.method !== method ||
    authorization.orderCommitmentTime !== bundle.orderCommitmentTime ||
    authorization.currency !== payable.currency ||
    BigInt(authorization.amountMinor) !== minor
  ) {
    return false;
  }
  return Match.value(condition).pipe(
    Match.tag('ZERO_PAYABLE', () => minor === 0n),
    Match.tag(
      'PREPAID_COLLECTION',
      (c) =>
        minor > 0n &&
        (method === 'ONLINE_GATEWAY' || method === 'BANK_TRANSFER_ADVANCE') &&
        c.coveredMinor === authorization.amountMinor,
    ),
    Match.tag(
      'COD_DELIVERY_OFFER',
      (c) => minor > 0n && method === 'CASH_ON_DELIVERY' && c.deliveryOfferRef === delivery?.offerId,
    ),
    Match.tag(
      'DEFERRED_NET_DAYS',
      (c) =>
        minor > 0n &&
        method === 'DEFERRED_INVOICE' &&
        resolution.definition.semantics.kind === 'NET_DAYS' &&
        c.netDays === resolution.definition.semantics.days,
    ),
    Match.tag(
      'PICKUP_CAPABILITY',
      (c) => minor > 0n && method === 'PAY_ON_PICKUP_OR_ON_SITE' && c.pickupCapabilityRef === delivery?.collectionRef,
    ),
    Match.exhaustive,
  );
};

const coverageMatches = (proofs: CommitDirect['proofs'], bundle: DirectBundle, now: string) => {
  const { items, promotion } = proofs;
  const { promotionResultRef } = bundle.commercial.pricing;
  return (
    (promotion === undefined
      ? promotionResultRef === undefined
      : promotion.promotionResultRef === promotionResultRef && current(promotion, proofs.binding, now)) &&
    new Set(items.map((item) => item.inventory.confirmationId)).size === items.length &&
    new Set(items.map((item) => item.inventory.proofId)).size === items.length &&
    items.every(
      (item) =>
        DateTime.formatIso(item.inventory.issuedAt) >= bundle.orderCommitmentTime &&
        DateTime.formatIso(item.assortment.issuedAt) >= bundle.orderCommitmentTime,
    )
  );
};

const sameSubmission = Schema.toEquivalence(CommitAuthoritySchema.fields.submissionProof);
export const validCommitAuthority = (
  { authority, binding, expectedRevision }: Pick<CommitDirect, 'authority' | 'binding' | 'expectedRevision'>,
  bundle: DirectBundle,
  now: string,
) =>
  authority.decision === 'GRANTED' &&
  authority.protectedThroughCommit &&
  authority.expectedRevision === expectedRevision &&
  sameSubmission(authority.submissionProof, bundle.purchase.authority.proof) &&
  DateTime.isGreaterThanOrEqualTo(authority.issuedAt, bundle.purchase.authority.checkedAt) &&
  current(authority, binding, now);
export const validDirectProofs = (input: Omit<CommitDirect, 'authority'>, bundle: DirectBundle, now: string) => {
  const { binding, expectedRevision, proofs } = input;
  const {
    purchase: { authority, lines },
  } = bundle;
  return (
    sameBinding(binding, proofs.binding) &&
    expectedRevision === proofs.expectedRevision &&
    bundle.orderCommitmentTime <= now &&
    DateTime.formatIso(authority.checkedAt) <= now &&
    now < DateTime.formatIso(authority.expiresAt) &&
    isAcceptedPricingValid(proofs.pricing, bundle, binding, now) &&
    coverageMatches(proofs, bundle, now) &&
    DateTime.formatIso(proofs.payment.issuedAt) >= bundle.orderCommitmentTime &&
    current(proofs.payment, binding, now) &&
    paymentMatches(bundle, proofs.payment) &&
    lines.length === proofs.items.length &&
    lines.every((line) => {
      const item = proofs.items.find(matches(line));
      if (item === undefined || !current(item.assortment, binding, now) || !current(item.inventory, binding, now)) {
        return false;
      }
      const components = (line.set?.components ?? []).map((part) => part.variant.id);
      return (
        item.inventory.quantity === line.quantity &&
        item.inventory.unit === line.unit &&
        components.length === item.assortment.componentVariantIds.length &&
        components.every((variant, index) => variant === item.assortment.componentVariantIds[index])
      );
    })
  );
};

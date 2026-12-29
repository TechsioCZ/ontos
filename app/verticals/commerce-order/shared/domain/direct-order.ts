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
  pricingExpiryMs,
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

const assortment = {
  ...proof,
  issuer: Schema.Literal('commerce.assortment'),
  kind: Schema.Literals(['PURCHASE', 'COMMITMENT_CONFIRMATION']),
};
const component = Schema.Struct({
  ...assortment,
  productId: id.pipe(Schema.brand('ProductId')),
  variantId: id.pipe(Schema.brand('VariantId')),
  variantRevision: revision,
});
// `issuedAt` is the actual Protection establishment. The Confirmation window is optional only so proof sets
// recorded before it was retained stay readable; a proof set without it never commits.
const reservation = {
  ...proof,
  confirmationExpiresAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  confirmationId: id.pipe(Schema.brand('ConfirmationId')),
  confirmationIssuedAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  issuer: Schema.Literal('commerce.inventory'),
  kind: Schema.Literal('COMMITMENT_PROTECTION'),
  reservationId: id.pipe(Schema.brand('ReservationId')),
};

/** The Gate supplies the completed request. Individual issuers bind their guarantees to the same Attempt. */
export const DirectProofsSchema = Schema.Struct({
  binding: DirectBindingSchema,
  expectedRevision: revision,
  items: Schema.NonEmptyArray(
    Schema.Struct({
      ...selection,
      assortment: Schema.Struct(assortment),
      /** A pinned Set needs a separate proof for every required component, never a component list (#2160). */
      components: component.pipe(Schema.NonEmptyArray, Schema.optionalKey),
      /** The Stock Requirement of this occurrence, covered by the Attempt's only Reservation (ADR-0026). */
      inventory: Schema.Struct({ ...reservation, quantity: id, unit: id }),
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
  // The DB checks this at transaction end. Orders retained before the guard have no deadline.
  commitDeadline: Schema.optionalKey(Schema.DateTimeUtcFromString),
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

type Item = CommitDirect['proofs']['items'][number];
/** `validDirectPurchase` with the trusted facts it needs; a new admission and a retained Bundle differ (#2394). */
export const verifyDirectPurchase = (bundle: DirectBundle, binding: DirectBinding, admission: CommercialAdmission) =>
  commercialTrustOf(bundle.purchase, admission).pipe(
    Effect.map((trust) => validDirectPurchase(bundle, binding, trust)),
  );

type Evidence =
  | CommitDirect['authority']
  | NonNullable<CommitDirect['proofs']['promotion']>
  | CommitDirect['proofs']['payment']
  | Item['assortment']
  | NonNullable<Item['components']>[number]
  | Item['inventory'];
const current = (value: Evidence, binding: DirectBinding, now: string) =>
  value.attemptId === binding.attemptId &&
  value.bundleHash === binding.bundleHash &&
  DateTime.toEpochMillis(value.issuedAt) <= DateTime.toEpochMillis(value.verifiedAt) &&
  DateTime.formatIso(value.verifiedAt) <= now &&
  now < DateTime.formatIso(value.expiresAt);
/** Each owner sets its own validity; there is no shared proof lifetime (#2163). */
const lasts = ({ expiresAt, issuedAt }: Evidence, minimum: number, maximum: number) => {
  const length = DateTime.toEpochMillis(expiresAt) - DateTime.toEpochMillis(issuedAt);
  return minimum <= length && length <= maximum;
};
/** A guarantee issued for this Attempt exists only after its Order Commitment Time T. */
const issuedAfter = (time: string) => (value: Evidence) => DateTime.formatIso(value.issuedAt) >= time;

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

const sameReservation = Schema.toEquivalence(Schema.Struct(reservation));
/**
 * One Reservation, Confirmation and Protection serve the whole Attempt (ADR-0026). Protection must be established
 * while the Confirmation is valid; once established in time it outlives that Confirmation and is itself current.
 */
const protectedInTime = (items: CommitDirect['proofs']['items'], binding: DirectBinding, time: string, now: string) => {
  const [{ inventory }] = items;
  const { confirmationExpiresAt: until, confirmationIssuedAt: from, issuedAt: establishedAt } = inventory;
  return (
    from !== undefined &&
    until !== undefined &&
    DateTime.formatIso(from) >= time &&
    DateTime.toEpochMillis(from) <= DateTime.toEpochMillis(establishedAt) &&
    DateTime.toEpochMillis(establishedAt) < DateTime.toEpochMillis(until) &&
    current(inventory, binding, now) &&
    items.every((item) => sameReservation(item.inventory, inventory))
  );
};

// Every Set, component and line has its own proof; a bounded Confirmation lasts at most thirty seconds (#2163).
const assortmentAdmits = (
  items: CommitDirect['proofs']['items'],
  binding: DirectBinding,
  time: string,
  now: string,
) => {
  const proofs = items.flatMap((item) => [item.assortment, ...(item.components ?? [])]);
  return (
    new Set(proofs.map((value) => value.proofId)).size === proofs.length &&
    proofs.every(
      (value) =>
        issuedAfter(time)(value) &&
        (value.kind === 'PURCHASE' || lasts(value, 1, 30_000)) &&
        current(value, binding, now),
    )
  );
};
const constituentsMatch = (line: Line, { components }: Item) => {
  const parts = line.set?.components;
  if (parts === undefined || components === undefined) {
    return parts === components;
  }
  return (
    components.length === parts.length &&
    parts.every(
      ({ product, variant }) =>
        components.filter(
          (value) =>
            value.productId === product.id &&
            value.variantId === variant.id &&
            value.variantRevision === variant.revision,
        ).length === 1,
    )
  );
};

const coverageMatches = (proofs: CommitDirect['proofs'], bundle: DirectBundle, now: string) => {
  const { binding, items, promotion } = proofs;
  const { orderCommitmentTime: time } = bundle;
  const { promotionResultRef } = bundle.commercial.pricing;
  return (
    (promotion === undefined
      ? promotionResultRef === undefined
      : promotion.promotionResultRef === promotionResultRef && current(promotion, binding, now)) &&
    assortmentAdmits(items, binding, time, now) &&
    protectedInTime(items, binding, time, now)
  );
};

// Inventory Confirmation need only cover the establishment of Protection. The Protection itself,
// the purchase right and all other guarantees must still be valid when the transaction finishes.
export const directProofExpiryMs = ({ authority, proofs }: CommitDirect, bundle: DirectBundle) => {
  const { items, payment, pricing, promotion } = proofs;
  let end = Math.min(pricingExpiryMs(pricing), DateTime.toEpochMillis(bundle.purchase.authority.expiresAt));
  const required: Evidence[] = [
    authority,
    payment,
    ...items.flatMap((item) => [item.inventory, item.assortment, ...(item.components ?? [])]),
  ];
  if (promotion !== undefined) {
    required.push(promotion);
  }
  for (const guarantee of required) {
    end = Math.min(end, DateTime.toEpochMillis(guarantee.expiresAt));
  }
  return end;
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
    issuedAfter(bundle.orderCommitmentTime)(proofs.payment) &&
    lasts(proofs.payment, 1000, 900_000) &&
    current(proofs.payment, binding, now) &&
    paymentMatches(bundle, proofs.payment) &&
    lines.length === proofs.items.length &&
    lines.every((line) => {
      const item = proofs.items.find(matches(line));
      return (
        item !== undefined &&
        item.inventory.quantity === line.quantity &&
        item.inventory.unit === line.unit &&
        constituentsMatch(line, item)
      );
    })
  );
};

import { CATALOG_SEARCH_PRICING_TARGET_LIMIT } from '@app/catalog-selection-contracts/catalog-search-pricing';
import { CatalogSelectionWithQuantitySchema } from '@app/catalog-selection-contracts/catalog-selection-evidence';
import { ProductUnitRefSchema } from '@app/catalog-selection-contracts/resources/product-unit';
import {
  PurchaseCandidateDigestSchema,
  PurchaseGuestEvidenceRefSchema,
  PurchasePrincipalIdSchema,
  PurchasePurposeContextRefSchema,
  PurchasePurposeContextRequestSchema,
  PurchasePurposeOperationSchema,
} from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { DateTime, Option, Schema, SchemaGetter } from 'effect';

/*
 * The public values of Availability's current availability read. A consumer sees the decision and what it rests on,
 * never owner internals; Availability's own domain uses these same declarations.
 */

const nonEmpty = Schema.String.check(Schema.isMinLength(1), Schema.isTrimmed());
const reference = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300), Schema.isTrimmed());
const positiveDecimal = Schema.makeFilter((quantity: { readonly amount: string }) =>
  /^(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(quantity.amount) && /[1-9]/u.test(quantity.amount)
    ? undefined
    : 'Requested quantity must be a positive exact decimal',
);

/** A canonical UTC instant with millisecond precision, kept as its wire text. */
export const AvailabilityInstantSchema = Schema.toEncoded(
  Schema.String.check(
    Schema.makeFilter((value) => {
      const parsed = DateTime.make(value);
      return Option.isSome(parsed) && DateTime.formatIso(parsed.value) === value
        ? undefined
        : 'must be a valid canonical UTC instant with millisecond precision';
    }),
  ).pipe(
    Schema.decodeTo(Schema.toType(Schema.DateTimeUtc), {
      decode: SchemaGetter.transform(DateTime.makeUnsafe),
      encode: SchemaGetter.transform(DateTime.formatIso),
    }),
  ),
);

/** Evidence health is not a fourth business outcome, nor a proven negative promise. */
export const AvailabilityDecisionOutcomeSchema = Schema.Literals(['AVAILABLE', 'UNAVAILABLE', 'INDETERMINATE']);

export const AvailabilityDecisionReasonSchema = Schema.Literals([
  'WHOLE_REQUEST_SUPPORTED',
  'INSUFFICIENT_REUSABLE_QUANTITY',
  'INDEPENDENT_SUPPORT_INSUFFICIENT',
  'CURRENT_ZERO',
  'COMPLETE_EMPTY_SET',
  'OWNER_QUALIFICATION_MISMATCH',
  'SET_COMPLETENESS_UNPROVEN',
  'SET_SCOPE_MISMATCH',
  'STALE',
  'INDETERMINATE',
  'UNKNOWN',
  'MISSING',
  'CONFLICT',
  'SOURCE_UNAVAILABLE',
  'SOURCE_COVERAGE_UNCERTAIN',
  'UNRESOLVED_RESERVATION_EFFECT',
  'REUSABLE_QUANTITY_UNPROVEN',
  'POSITION_USABILITY_UNCERTAIN',
  'DUPLICATE_POSITION',
  'POSITION_SCOPE_MISMATCH',
  'OWNER_EVIDENCE_INVALID',
  'SELECTED_AUTHORITY_MISMATCH',
  'SELECTED_AUTHORITY_UNPROVEN',
  'POLICY_DENIED',
  'POLICY_INDETERMINATE',
]);

export const availabilityMaterialOwners = [
  'CATALOG',
  'COMMERCE_PURCHASING_CONTEXT',
  'ASSORTMENT',
  'INVENTORY',
  'AVAILABILITY_POLICY',
] as const;

/** Revisions are provenance; the issuing owner decides whether the represented facts remain usable. */
export const AvailabilityMaterialEvidenceSchema = Schema.Struct({
  businessAt: AvailabilityInstantSchema,
  contractRef: nonEmpty,
  evidenceRef: nonEmpty,
  invalidationConditions: Schema.Array(nonEmpty).check(Schema.isMinLength(1)),
  observedAt: AvailabilityInstantSchema,
  owner: Schema.Literals(availabilityMaterialOwners),
  sourceRevisionRefs: Schema.Array(nonEmpty).check(Schema.isMinLength(1)),
  validFrom: AvailabilityInstantSchema,
  validUntil: Schema.optionalKey(AvailabilityInstantSchema),
});

/**
 * Every Availability outcome concerns the general prospective purchase promise: neither an exact destination, a
 * carrier nor fulfillment is assessed.
 */
export const AvailabilityDeliveryBoundarySchema = Schema.Struct({
  carrierAndMethod: Schema.Literal('NOT_ASSESSED'),
  exactDestination: Schema.Literal('NOT_ASSESSED'),
  fulfillmentExecution: Schema.Literal('NOT_ASSESSED'),
  physicalDeliveryPrerequisite: Schema.Literal('NOT_REQUIRED'),
  promiseScope: Schema.Literal('GENERAL_PROSPECTIVE_PURCHASE'),
});

/** Requested use remains explicit; no recent evaluation is implicitly authority for a later use. */
export const AvailabilityUseBoundarySchema = Schema.Struct({
  kind: Schema.Literals(['INFORMATIONAL', 'CART_PREPARATION', 'CHECKOUT_SUBMISSION', 'ORDER_COMMITMENT']),
  requiredAt: AvailabilityInstantSchema,
});

/**
 * The uses Availability decides for one exact purchase candidate (E29 #1954, E33 #2148): the Cart preparation, and the
 * checkout submission of the same candidate. A decision for one never stands for the other.
 */
export const AvailabilityCandidateUseSchema = Schema.Literals(['CART_PREPARATION', 'CHECKOUT_SUBMISSION']);
export type AvailabilityCandidateUse = typeof AvailabilityCandidateUseSchema.Type;

/**
 * Whether a request asks about one exact purchase candidate: a Cart preparation always does, a checkout submission does
 * when it names the candidate's purchase-purpose context. Any other request is decided without a candidate.
 */
export const asksAboutPurchaseCandidate = (request: {
  readonly purchaseContext?: unknown;
  readonly requestedUse: typeof AvailabilityUseBoundarySchema.Type.kind;
}): boolean =>
  request.requestedUse === 'CART_PREPARATION' ||
  (request.requestedUse === 'CHECKOUT_SUBMISSION' && request.purchaseContext !== undefined);

export const AvailabilityRequestedQuantitySchema = Schema.Struct({
  ...CatalogSelectionWithQuantitySchema.fields.quantity.fields,
  unitRef: ProductUnitRefSchema,
});

/**
 * One independent Purchase Demand Occurrence of a Cart for the exact Selection a request names. Cart keeps its identity;
 * Availability only sums what the occurrences ask for together.
 */
export const AvailabilityPurchaseDemandOccurrenceSchema = Schema.Struct({
  occurrenceRef: reference,
  quantity: AvailabilityRequestedQuantitySchema.check(positiveDecimal),
});
export type AvailabilityPurchaseDemandOccurrence = typeof AvailabilityPurchaseDemandOccurrenceSchema.Type;

/** The most occurrences one preparation request may carry; a Cart far beyond it is not a purchase proposal. */
export const AVAILABILITY_PURCHASE_DEMAND_MAX_OCCURRENCES = 100;

const sameUnit = (left: typeof ProductUnitRefSchema.Type, right: typeof ProductUnitRefSchema.Type): boolean =>
  left.moduleId === right.moduleId &&
  left.resourceId === right.resourceId &&
  left.resourceType === right.resourceType &&
  left.tenantId === right.tenantId;

const DECIMAL_AMOUNT = /^(?:0|[1-9]\d*)(?:\.\d+)?$/u;

/** An exact decimal as an integer over a power of ten; `undefined` for anything that is not a plain decimal. */
const parseDecimalAmount = (text: string): { readonly digits: bigint; readonly scale: number } | undefined => {
  if (!DECIMAL_AMOUNT.test(text)) {
    return undefined;
  }
  const [whole = '0', fraction = ''] = text.split('.');
  return { digits: BigInt(whole + fraction), scale: fraction.length };
};

const alignDecimalAmounts = (left: string, right: string) => {
  const parsedLeft = parseDecimalAmount(left);
  const parsedRight = parseDecimalAmount(right);
  if (parsedLeft === undefined || parsedRight === undefined) {
    return Option.none();
  }
  const scale = Math.max(parsedLeft.scale, parsedRight.scale);
  const scaled = ({ digits, scale: own }: typeof parsedLeft) => digits * 10n ** BigInt(scale - own);
  return Option.some({ left: scaled(parsedLeft), right: scaled(parsedRight), scale });
};

/** Two decimal amounts are the same exact value, whatever their trailing zeros; an invalid amount equals nothing. */
export const sameDecimalAmount = (left: string, right: string): boolean => {
  const aligned = alignDecimalAmounts(left, right);
  return Option.isSome(aligned) && aligned.value.left === aligned.value.right;
};

/** The same exact decimal value in the same Unit. */
export const sameAvailabilityQuantity = (
  left: AvailabilityPurchaseDemandOccurrence['quantity'],
  right: AvailabilityPurchaseDemandOccurrence['quantity'],
): boolean => sameUnit(left.unitRef, right.unitRef) && sameDecimalAmount(left.amount, right.amount);

/** Adds two decimal amounts exactly; no trailing fractional zeros and no binary floating point; `undefined` if invalid. */
const addDecimalAmounts = (left: string, right: string): string | undefined => {
  const alignedOption = alignDecimalAmounts(left, right);
  if (Option.isNone(alignedOption)) {
    return undefined;
  }
  const aligned = alignedOption.value;
  const { scale } = aligned;
  const sum = (aligned.left + aligned.right).toString().padStart(scale + 1, '0');
  const whole = sum.slice(0, sum.length - scale);
  let fraction = sum.slice(sum.length - scale);
  while (fraction.endsWith('0')) {
    fraction = fraction.slice(0, -1);
  }
  return fraction === '' ? whole : `${whole}.${fraction}`;
};

/**
 * The whole quantity the occurrences of one exact Selection ask for together, in their one Unit. `None` when there is
 * no occurrence, an occurrence repeats, or the Units differ: quantities of other Units or bases are never pooled.
 */
export const totalAvailabilityDemand = (
  occurrences: readonly AvailabilityPurchaseDemandOccurrence[],
): Option.Option<AvailabilityPurchaseDemandOccurrence['quantity']> => {
  const [first, ...rest] = occurrences;
  if (
    first === undefined ||
    new Set(occurrences.map(({ occurrenceRef }) => occurrenceRef)).size !== occurrences.length ||
    rest.some(({ quantity }) => !sameUnit(quantity.unitRef, first.quantity.unitRef))
  ) {
    return Option.none();
  }
  let amount: string | undefined =
    parseDecimalAmount(first.quantity.amount) === undefined ? undefined : first.quantity.amount;
  for (const { quantity } of rest) {
    amount = amount === undefined ? undefined : addDecimalAmounts(amount, quantity.amount);
  }
  return amount === undefined ? Option.none() : Option.some({ amount, unitRef: first.quantity.unitRef });
};

const channelReference = reference.pipe(Schema.brand('AvailabilityChannelId'), Schema.decodeTo(Schema.String));
const legalEntityReference = reference.pipe(Schema.brand('AvailabilityLegalEntityId'), Schema.decodeTo(Schema.String));
const marketReference = reference.pipe(Schema.brand('AvailabilityMarketId'), Schema.decodeTo(Schema.String));
const tenantReference = reference.pipe(Schema.brand('AvailabilityTenantId'), Schema.decodeTo(Schema.String));

/** What the caller's verified purchasing context was, as owner references only. */
export const AvailabilityDecisionContextSchema = Schema.Struct({
  contextRef: reference,
  contextRevision: reference,
  dimensions: Schema.optionalKey(
    Schema.Struct({
      cartRef: Schema.optionalKey(reference),
      choicesEvidenceRef: Schema.optionalKey(reference),
      locale: Schema.optionalKey(reference),
      ownerRef: reference,
      ownerRevisionRef: reference,
      storefrontRef: Schema.optionalKey(reference),
    }),
  ),
  scope: Schema.Struct({
    channelId: channelReference,
    legalEntityId: legalEntityReference,
    marketId: marketReference,
    tenantId: tenantReference,
  }),
  verificationRef: reference,
});

/**
 * Identifiers request owner resolution; no client proof, context scope or timestamp is trusted.
 *
 * OWNER SIGN-OFF REQUIRED (#1954, E29): `CART_PREPARATION`, `demand`, `assortmentEvidenceRef`, `purchaseContext`, the
 * 100-occurrence cap, the answer's `cartEvidence` and the `verify-cart-availability-evidence` operation widen the public
 * Availability contract that Commerce Storefront API (D24) and the Cart are admitted to. The product owner ordered them
 * built; #1954 still requires Availability-owner review of the contract and forbids claiming production readiness
 * without it, so the marker stays. The read answers AVAILABLE for a Cart preparation only when Assortment verifies the
 * PURCHASE evidence of exactly this candidate and Customer Context verifies its purchase-purpose context; the holder that
 * context names, not a display context, is the purchasing subject. A `CHECKOUT_SUBMISSION` that names the same three
 * (E33 #2148) is decided the same way for its own use, and its evidence states that use; it extends the same sign-off.
 */
/**
 * The purchase-purpose context of one Cart candidate: what the verified-context claim states and the sealed reference
 * Customer Context issued for it. Availability verifies it and binds the stock evidence it issues to its candidate digest.
 */
export const AvailabilityPurchaseContextSchema = Schema.Struct({
  claim: PurchasePurposeContextRequestSchema,
  contextRef: PurchasePurposeContextRefSchema,
});
export type AvailabilityPurchaseContext = typeof AvailabilityPurchaseContextSchema.Type;

const UUID_TEXT = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
export const AVAILABILITY_CART_EVIDENCE_REF_PREFIX = 'availability:cart:';

/** Opaque to every consumer; Availability reads its own binding by the identifier it carries. */
export const AvailabilityCartEvidenceRefSchema = Schema.String.check(
  Schema.isPattern(new RegExp(`^${AVAILABILITY_CART_EVIDENCE_REF_PREFIX}${UUID_TEXT}$`, 'u')),
);

/**
 * The candidate-bound evidence Availability issues with a Cart preparation answer (E29 #1954, ADR-0041): the stock
 * decision of one exact Selection and summed demand, bound to the digest of the whole Cart candidate. It states no
 * reservation. The Cart verifies it with the Availability verification Read; it never trusts it on sight.
 */
export const AvailabilityCartEvidenceSchema = Schema.Struct({
  candidateDigest: PurchaseCandidateDigestSchema,
  evidenceRef: AvailabilityCartEvidenceRefSchema,
  validUntil: AvailabilityInstantSchema,
});
export type AvailabilityCartEvidence = typeof AvailabilityCartEvidenceSchema.Type;

/** Whom the evidence was issued to: the verified holder of the purchase-purpose context, by references only. */
export const AvailabilityCartEvidenceIssuedToSchema = Schema.Union([
  Schema.Struct({ guestEvidenceRef: PurchaseGuestEvidenceRefSchema, kind: Schema.Literal('GUEST') }),
  Schema.Struct({
    kind: Schema.Literal('RETAIL_PROFILE'),
    principalId: PurchasePrincipalIdSchema,
    profileRef: reference,
  }),
  Schema.Struct({
    counterpartyRef: reference,
    kind: Schema.Literal('COUNTERPARTY'),
    principalId: PurchasePrincipalIdSchema,
  }),
]);
export type AvailabilityCartEvidenceIssuedTo = typeof AvailabilityCartEvidenceIssuedToSchema.Type;

/** What a registered workload states and asks: the reference, the candidate and the context it acts for. */
export const AvailabilityCartEvidenceVerifyRequestSchema = Schema.Struct({
  candidateDigest: PurchaseCandidateDigestSchema,
  evidenceRef: AvailabilityCartEvidenceRefSchema,
  purchaseContext: AvailabilityPurchaseContextSchema,
});
export type AvailabilityCartEvidenceVerifyRequest = typeof AvailabilityCartEvidenceVerifyRequestSchema.Type;

/**
 * `CURRENT` only when the reference was issued for exactly this candidate, operation and holder, is within its
 * validity, and the stock proof it rests on holds now. Customer Context and Assortment are not asked again: the Cart
 * verifies each of those owners' references itself. `STALE` is evidence whose proofs changed or whose
 * validity ended. `MISMATCH` is a reference of another candidate, context, operation or holder. Anything Availability
 * could not ask or verify is `UNAVAILABLE`; it is never stated CURRENT.
 */
export const AvailabilityCartEvidenceVerifyResponseSchema = Schema.Union([
  Schema.Struct({
    candidateDigest: PurchaseCandidateDigestSchema,
    evidenceRef: AvailabilityCartEvidenceRefSchema,
    issuedTo: AvailabilityCartEvidenceIssuedToSchema,
    operation: PurchasePurposeOperationSchema,
    outcome: Schema.Literals(['AVAILABLE', 'UNAVAILABLE']),
    quantity: AvailabilityRequestedQuantitySchema,
    /**
     * The exact use the evidence was issued for and decided again for now. Availability always states it; an answer
     * without it is a Cart preparation's, and only `CHECKOUT_SUBMISSION` evidence can stand for a checkout submission.
     */
    requestedUse: Schema.optionalKey(AvailabilityCandidateUseSchema),
    selection: CatalogSelectionWithQuantitySchema.fields.selection,
    status: Schema.Literal('CURRENT'),
    validUntil: AvailabilityInstantSchema,
  }),
  Schema.Struct({ status: Schema.Literal('STALE') }),
  Schema.Struct({
    reason: Schema.Literals(['CANDIDATE', 'CONTEXT', 'OPERATION', 'SUBJECT']),
    status: Schema.Literal('MISMATCH'),
  }),
  Schema.Struct({ status: Schema.Literal('UNAVAILABLE') }),
]);
export type AvailabilityCartEvidenceVerifyResponse = typeof AvailabilityCartEvidenceVerifyResponseSchema.Type;

export const AvailabilityConsumerRequestSchema = Schema.Struct({
  /** A candidate use only: the owner-issued Assortment PURCHASE evidence reference for this exact Selection and context. */
  assortmentEvidenceRef: Schema.optionalKey(reference),
  contextResolutionRef: reference,
  /** A candidate use only: the independent occurrences of this exact Selection; `quantity` is their exact sum. */
  demand: Schema.optionalKey(
    Schema.Array(AvailabilityPurchaseDemandOccurrenceSchema).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(AVAILABILITY_PURCHASE_DEMAND_MAX_OCCURRENCES),
    ),
  ),
  previousResultRef: Schema.optionalKey(reference),
  /**
   * A candidate use only: the purchase-purpose context of the candidate, as D24 holds it, and its claim. A Cart
   * preparation always names it; a checkout submission names it to be decided for that exact candidate (#2148).
   */
  purchaseContext: Schema.optionalKey(AvailabilityPurchaseContextSchema),
  quantity: AvailabilityRequestedQuantitySchema.check(positiveDecimal),
  representedInBundle: Schema.Boolean,
  requestedUse: AvailabilityUseBoundarySchema.fields.kind,
  selection: CatalogSelectionWithQuantitySchema.fields.selection,
}).check(
  Schema.makeFilter((request) => {
    const names = [request.demand, request.assortmentEvidenceRef, request.purchaseContext].filter(
      (named) => named !== undefined,
    ).length;
    if (request.requestedUse !== 'CART_PREPARATION' && request.requestedUse !== 'CHECKOUT_SUBMISSION') {
      return names === 0
        ? undefined
        : 'Purchase demand, Assortment evidence and a purchase context belong only to a purchase candidate use';
    }
    if (
      request.demand === undefined ||
      request.assortmentEvidenceRef === undefined ||
      request.purchaseContext === undefined
    ) {
      // A checkout submission that names none of its candidate is decided without one, as before.
      return request.requestedUse === 'CHECKOUT_SUBMISSION' && names === 0
        ? undefined
        : 'A purchase candidate use names its occurrences, the purchase context and the Assortment PURCHASE evidence it rests on';
    }
    const total = totalAvailabilityDemand(request.demand);
    return Option.isSome(total) &&
      sameAvailabilityQuantity(total.value, request.quantity) &&
      request.demand.every(({ quantity }) => quantity.unitRef.tenantId === request.selection.productRef.tenantId)
      ? undefined
      : 'The requested quantity must equal the exact sum of the occurrences of one Unit';
  }),
);
export type AvailabilityConsumerRequest = typeof AvailabilityConsumerRequestSchema.Type;

export const AvailabilityConsumerDecisionSchema = Schema.Struct({
  authority: Schema.Literals(['INFORMATIONAL_ONLY', 'CURRENT_EXACT_USE', 'HISTORICAL_ONLY', 'UNPROVEN']),
  currentness: Schema.Literals(['OWNER_VERIFIED_CURRENT', 'INDETERMINATE']),
  deliveryBoundary: AvailabilityDeliveryBoundarySchema,
  evaluatedAt: AvailabilityInstantSchema,
  materialEvidence: Schema.Array(AvailabilityMaterialEvidenceSchema),
  outcome: AvailabilityDecisionOutcomeSchema,
  purchasingContext: AvailabilityDecisionContextSchema,
  quantity: AvailabilityRequestedQuantitySchema,
  reasons: Schema.Array(AvailabilityDecisionReasonSchema),
  reservationProof: Schema.Literal('NOT_PROVIDED'),
  selection: CatalogSelectionWithQuantitySchema.fields.selection,
  useBoundary: AvailabilityUseBoundarySchema,
});
export const AvailabilityConsumerResponseSchema = Schema.Struct({
  bundleDisposition: Schema.Literals(['NOT_REPRESENTED', 'UNCHANGED', 'REPLACEMENT_REQUIRED']),
  /** A candidate use only: present when a known outcome of the exact use was bound to the candidate. */
  cartEvidence: Schema.optionalKey(AvailabilityCartEvidenceSchema),
  currentDecision: AvailabilityConsumerDecisionSchema,
  originalDecision: Schema.optional(AvailabilityConsumerDecisionSchema),
});
export type AvailabilityConsumerResponse = typeof AvailabilityConsumerResponseSchema.Type;

/**
 * One listing page of at most 24 Products names at most this many Catalog Selections, the same bound Catalog sets for
 * one page roster.
 */
export const CURRENT_AVAILABILITY_SET_MAXIMUM = CATALOG_SEARCH_PRICING_TARGET_LIMIT;

const setSubject = Schema.Struct({
  selection: CatalogSelectionWithQuantitySchema.fields.selection,
  unitRef: ProductUnitRefSchema,
});
const setQuestion = Schema.Struct({
  ...setSubject.fields,
  /**
   * The whole quantity, in `unitRef`, that confirmed current stock has to cover (#2466): the larger of the Variant's
   * first orderable quantity and any minimum of the caller's own. Its answer states `coverage`. Without it an item asks
   * about one unit.
   */
  requiredAmount: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(80), Schema.isPattern(/^(?:0(?=\.\d*[1-9])|[1-9]\d*)(?:\.\d+)?$/u)),
  ),
});
const sameSetQuestion = Schema.toEquivalence(setSubject);
const distinctSetQuestions = Schema.makeFilter(
  (items: readonly (typeof setQuestion.Type)[]) =>
    items.every((item, index) => items.findIndex((other) => sameSetQuestion(item, other)) === index) ||
    'Each Selection and Unit item may appear only once',
);

export const AvailabilitySetRequestSchema = Schema.Struct({
  contextResolutionRef: reference,
  items: Schema.Array(setQuestion).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(CURRENT_AVAILABILITY_SET_MAXIMUM),
    distinctSetQuestions,
  ),
});
export type AvailabilitySetRequest = typeof AvailabilitySetRequestSchema.Type;

const stockAmount = Schema.Struct({
  amount: Schema.String.check(Schema.isPattern(/^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/u)),
  unitRef: ProductUnitRefSchema,
});

/**
 * Whether confirmed current stock covers the whole `requiredAmount`. `INSUFFICIENT` has some stock, stated in `available`,
 * but less than required; `SOLD_OUT` has none. Goods that can only be ordered from a supplier have no stock: no owner
 * states a supplier promise, so they are never `COVERED` and are not told apart from `SOLD_OUT`.
 */
export const AvailabilityStockCoverageSchema = Schema.Literals(['COVERED', 'INSUFFICIENT', 'SOLD_OUT', 'UNVERIFIABLE']);
export type AvailabilityStockCoverage = typeof AvailabilityStockCoverageSchema.Type;

const coverageStates = {
  COVERED: 'IN_STOCK',
  INSUFFICIENT: 'IN_STOCK',
  SOLD_OUT: 'OUT_OF_STOCK',
  UNVERIFIABLE: 'UNKNOWN',
} as const satisfies Record<AvailabilityStockCoverage, string>;

export const AvailabilitySetItemSchema = Schema.Struct({
  ...setQuestion.fields,
  available: Schema.optionalKey(stockAmount),
  /** Present exactly when the item named a `requiredAmount`. */
  coverage: Schema.optionalKey(AvailabilityStockCoverageSchema),
  state: Schema.Literals(['IN_STOCK', 'OUT_OF_STOCK', 'UNKNOWN']),
}).check(
  Schema.makeFilter(
    ({ available, state, unitRef }) =>
      ((state === 'UNKNOWN') === (available === undefined) &&
        (available === undefined || sameUnit(available.unitRef, unitRef))) ||
      'Unknown state carries no available amount, and a proven state carries it in the requested Unit',
  ),
  Schema.makeFilter(
    ({ coverage, requiredAmount, state }) =>
      ((coverage === undefined) === (requiredAmount === undefined) &&
        (coverage === undefined || coverageStates[coverage] === state)) ||
      'Coverage answers exactly a required amount and agrees with the stated stock',
  ),
);
export type AvailabilitySetItem = typeof AvailabilitySetItemSchema.Type;

export const AvailabilitySetResponseSchema = Schema.Struct({
  evaluatedAt: AvailabilityInstantSchema,
  items: Schema.Array(AvailabilitySetItemSchema).check(Schema.isMaxLength(CURRENT_AVAILABILITY_SET_MAXIMUM)),
  purchasingContext: AvailabilityDecisionContextSchema,
});
export type AvailabilitySetResponse = typeof AvailabilitySetResponseSchema.Type;

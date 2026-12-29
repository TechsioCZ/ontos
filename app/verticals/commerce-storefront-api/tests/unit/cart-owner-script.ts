import { Option, Schema } from 'effect';

import { json } from './storefront-wire-edge.ts';
import type { OwnerRequest } from './storefront-wire-edge.ts';

/*
 * The owners of a Cart candidate as they answer on the wire (ADR-0041): Catalog's quantity, the first hops of Assortment,
 * Availability and Pricing, and the Cart's own verification. Each can be scripted to answer, refuse or fail, so a test
 * proves what the edge does with one owner's answer, in which order it asked, and that nothing is made up.
 */

/** The owners that admit a signed-in customer's candidate (E29 Q2), by the audience prefix of their path. */
export const AdmissionOwnerSchema = Schema.Literals(['assortment', 'availability', 'pricing', 'promotion', 'tax']);
export type AdmissionOwner = typeof AdmissionOwnerSchema.Type;

export interface EvidenceScript {
  /** What each owner's admission Read answers instead of `ADMITTED`: a refusal (403) or an outage (503). */
  readonly admission?: Partial<Record<AdmissionOwner, 'REFUSED' | 'UNAVAILABLE'>>;
  readonly assortment?: 'ELIGIBLE' | 'INDETERMINATE' | 'INELIGIBLE' | 'REJECTED' | 'UNAVAILABLE';
  readonly availability?: 'AVAILABLE' | 'NO_EVIDENCE';
  readonly catalog?: 'READY' | 'NOT_READY' | 'SHORT' | 'REVERSED';
  /** What Promotion's confirmation of a signed-in holder's Voucher choices answers instead of `CONFIRMED`. */
  readonly confirmation?: 'REJECTED' | 'UNAVAILABLE';
  readonly currency?: 'RESOLVED' | 'UNAVAILABLE';
  /**
   * What the Cart's verification of a candidate with owner evidence answers; a verified candidate is answered with
   * `RECEIPT`. The first read, which verifies the READ context alone, is answered by `discovery`.
   */
  readonly discovery?: 'REJECTED' | 'UNVERIFIABLE' | 'VERIFIED';
  /**
   * What TAX's GROSS basis Read answers (PO decision H4): the basis (NET 100, Tax 21, GROSS 121 per line), that the customer
   * is shown NET, a missing fact, an outage, or a basis TAX stated for another candidate.
   */
  readonly grossBasis?: 'GROSS_BASIS' | 'MISSING_FACT' | 'NET_BASIS_APPLIES' | 'OTHER_CANDIDATE' | 'UNAVAILABLE';
  readonly paymentTerms?: 'RESOLVED' | 'UNAVAILABLE';
  readonly pricing?: 'BASIS_MISSING' | 'NOT_PRICED' | 'PRICED' | 'UNAVAILABLE';
  readonly quantity?: 'PERMITTED' | 'REFUSED' | 'UNAVAILABLE';
  /** Why Customer Context's Quantity Resolution refuses (with `quantity: 'REFUSED'`); the owner's own reason class. */
  readonly quantityReason?:
    | 'ABOVE_MAXIMUM'
    | 'BELOW_MINIMUM'
    | 'NORMALIZATION_REQUIRED'
    | 'NOT_MULTIPLE'
    | 'PHYSICAL_NOT_MULTIPLE';
  /** The quantity Catalog's Unit rule results in, when it is not the one asked. */
  readonly resulting?: string;
  /**
   * What Catalog's Set composition Read answers for a Set candidate: the pinned composition, one that is not found, one of
   * another revision or Tenant, or one that names a component twice.
   */
  readonly setComposition?: 'ANOTHER_REVISION' | 'ANOTHER_TENANT' | 'COMPOSED' | 'DUPLICATE_COMPONENT' | 'NOT_FOUND';
  /** What TAX's merchandise Tax answers: a Tax it decided, or that it cannot give one (an outage). */
  readonly tax?: 'TAXED' | 'UNAVAILABLE';
  readonly verify?: 'CONFLICT' | 'REJECTED' | 'UNVERIFIABLE' | 'VERIFIED';
  /** The owner the Cart's verification names when it refuses (default Pricing). */
  readonly verifyOwner?: 'PRICING' | 'QUANTITY_RESOLUTION';
}

export const RECEIPT = 'cart:candidate-receipt:eyJib2R5IjoxfQ.0123456789012345678901234567890123456789012';
export const EVIDENCE_PATH = {
  admission: '/reads/admit-purchase-candidate',
  assortment: '/reads/issue-purchase-eligibility',
  availability: '/reads/current-availability',
  catalog: 'quantity-preparation',
  confirmation: '/reads/confirm-voucher-choices',
  currency: '/reads/purchase-currency-resolution',
  grossBasis: '/reads/purchase-purpose-gross-basis',
  guestPaymentTerms: '/reads/guest-payment-terms-resolution',
  paymentTerms: '/reads/payment-terms-resolution',
  pricing: '/reads/purchase-purpose-pricing',
  quantity: '/reads/commerce-quantity-resolution',
  setComposition: '/reads/assortment-set-composition-v1',
  tax: '/reads/purchase-purpose-tax',
  verify: '/reads/verify-purchase-candidate',
} as const;

const observedAt = '2026-12-21T08:00:00.000Z';
const validUntil = '2026-12-21T08:15:00.000Z';
const UNIT_ID = '13000000-0000-4000-8000-000000000001';
const CATALOG = 'commerce.catalog';
const PRODUCT_TYPE = 'commerce.catalog.product';
const VARIANT_TYPE = 'commerce.catalog.variant';
const decodeJson = Schema.decodeUnknownSync(Schema.Json);
const AskedId = Schema.String.pipe(Schema.brand('AskedId'));
const answer = (body: Schema.Json) => json(200, decodeJson(body));
const uuid = (tail: string) => `1a000000-0000-4000-8000-${tail.padStart(12, '0')}`;

interface Ids {
  readonly tenantId: string;
}

const refOf = (tenantId: string, resourceType: string, resourceId: string) => ({
  moduleId: CATALOG,
  resourceId,
  resourceType,
  tenantId,
});

const AskedQuantitySchema = Schema.Struct({
  amount: Schema.String,
  purpose: Schema.Literals(['CART_VALIDATION', 'PRICING']),
  selection: Schema.Struct({
    productRef: Schema.Struct({ resourceId: AskedId }),
    variantRef: Schema.Struct({ resourceId: AskedId }),
  }),
});
const AskedSetCompositionSchema = Schema.Struct({
  request: Schema.Struct({
    compositionRef: Schema.Struct({ resourceId: AskedId, tenantId: AskedId }),
    productRef: Schema.Struct({ resourceId: AskedId }),
    requestedRevision: Schema.Number,
    variantRef: Schema.Struct({ resourceId: AskedId }),
  }),
});
const AskedClaimSchema = Schema.Struct({ claim: Schema.Struct({ candidateDigest: Schema.String }) });
const AskedPricingSchema = Schema.Struct({
  candidateDigest: Schema.String,
  decision: Schema.Struct({ lines: Schema.Array(Schema.Struct({ occurrenceId: AskedId })) }),
  operation: Schema.String,
  scope: Schema.Struct({
    holder: Schema.Struct({
      continuity: Schema.optionalKey(Schema.Struct({ guestSessionRef: Schema.String })),
      kind: Schema.String,
      principalId: Schema.optionalKey(AskedId),
      purchasingSubject: Schema.optionalKey(Schema.Struct({ profileResourceId: Schema.optionalKey(AskedId) })),
    }),
  }),
});
const AskedAvailabilitySchema = Schema.Struct({
  purchaseContext: Schema.Struct({ claim: Schema.Struct({ candidateDigest: Schema.String }) }),
  quantity: Schema.Json,
  selection: Schema.Json,
});
const AskedDigestSchema = Schema.Struct({ candidateDigest: Schema.String });
const AskedBindingSchema = Schema.Struct({ candidate: AskedDigestSchema });
const AskedCurrencySchema = Schema.Struct({ purchasingContext: AskedDigestSchema });

/** What the owners were asked is kept, so a test can prove which claims reached which owner. */
export const askedOwners: { readonly body: Schema.Json; readonly pathname: string }[] = [];

const candidateEvidence = (kind: 'currency' | 'payment-terms' | 'quantity', candidateDigest: string, tail: string) => ({
  candidateDigest,
  evidenceRef: `ccc:${kind}:${uuid(tail)}`,
  operation: 'PREPARE',
  validUntil,
});

const quantityAnswer = (script: EvidenceScript, body: Schema.Json) => {
  const outcome = script.quantity ?? 'PERMITTED';
  if (outcome === 'UNAVAILABLE') {
    return { _tag: 'COMMERCE_QUANTITY_POLICY_UNVERIFIABLE' };
  }
  const { candidate } = Schema.decodeUnknownSync(AskedBindingSchema)(body);
  const evidence = candidateEvidence('quantity', candidate.candidateDigest, '3');
  return outcome === 'PERMITTED'
    ? { _tag: 'COMMERCE_QUANTITY_PERMITTED', evidence }
    : { _tag: 'COMMERCE_QUANTITY_REJECTED', evidence, reason: script.quantityReason ?? 'NOT_MULTIPLE' };
};

const currencyAnswer = (script: EvidenceScript, body: Schema.Json) => {
  if (script.currency === 'UNAVAILABLE') {
    return { _tag: 'NO_USABLE_CURRENCY' };
  }
  const { purchasingContext } = Schema.decodeUnknownSync(AskedCurrencySchema)(body);
  return {
    _tag: 'PURCHASE_CURRENCY_RESOLVED',
    candidateEvidence: candidateEvidence('currency', purchasingContext.candidateDigest, '4'),
    currencyCode: 'CZK',
  };
};

const paymentTermsAnswer = (script: EvidenceScript, body: Schema.Json) => {
  if (script.paymentTerms === 'UNAVAILABLE') {
    return { _tag: 'PAYMENT_TERM_POLICY_UNVERIFIABLE' };
  }
  const { candidate } = Schema.decodeUnknownSync(AskedBindingSchema)(body);
  return {
    _tag: 'EXPLICIT_CHOICE',
    candidateEvidence: candidateEvidence('payment-terms', candidate.candidateDigest, '5'),
  };
};

const readyQuantity = ({ tenantId }: Ids, asked: typeof AskedQuantitySchema.Type, resulting?: string) => {
  const productRef = refOf(tenantId, PRODUCT_TYPE, asked.selection.productRef.resourceId);
  const variantRef = refOf(tenantId, VARIANT_TYPE, asked.selection.variantRef.resourceId);
  const unitRef = refOf(tenantId, 'commerce.catalog.product-unit', UNIT_ID);
  const selection = { productRef, variantRef };
  const product = { resourceRef: productRef, revision: 1 };
  const variant = { resourceRef: variantRef, revision: 2 };
  return {
    completeness: {
      nextApplicabilityBoundary: '2027-01-01T00:00:00.000Z',
      observedAt,
      ownerRevision: 'catalog-quantity:1',
      scope: { kind: 'EXACT_PREDICATE', predicateRef: 'commerce.catalog.quantity-basis-predicate:test' },
    },
    divisible: false,
    equivalentSelectionKey: `pricing-purpose:${variantRef.resourceId}`,
    evidence: {
      assessedAt: observedAt,
      basis: [
        { role: 'PRODUCT', source: product },
        { role: 'VARIANT', source: variant },
        {
          provenance: 'CATALOG_OWNER_CONFIRMED_UNTYPED_DECISION',
          role: 'PRODUCT_TYPE_UNTYPED_DECISION',
          source: product,
        },
      ],
      membership: {
        attestationId: '77777777-7777-4777-8777-777777777777',
        observedAt,
        productRef,
        source: 'CATALOG_OWNER_CURRENT_READ',
        variant,
      },
      purpose: asked.purpose,
      selection,
      status: 'VALID',
      validUntil: '2027-01-01T00:00:00.000Z',
    },
    hierarchyRevision: 'catalog-hierarchy:1',
    ownerRevision: 'catalog-quantity:1',
    quantity: {
      changed: false,
      notice: null,
      requested: asked.amount,
      resulting: resulting ?? asked.amount,
      rounding: 'HALF_UP',
      status: 'VALID',
      step: '1',
      targetId: variantRef.resourceId,
      tenantId,
      unitId: unitRef.resourceId,
      unitRuleRevision: 1,
    },
    quantityBasis: { targetDivisibilityRevision: 1, targetRef: variantRef, unitRef, unitRuleRevision: 1 },
    selection,
    status: 'READY',
    unitRef,
  };
};

const subjectOf = ({ holder }: typeof AskedPricingSchema.Type.scope) => {
  if (holder.kind === 'GUEST') {
    return { guestSessionRef: holder.continuity?.guestSessionRef ?? '', kind: 'GUEST' };
  }
  return {
    kind: 'PROFILE',
    principalId: holder.principalId ?? '',
    subjectResourceId: holder.purchasingSubject?.profileResourceId ?? '',
  };
};

const pricedAnswer = (body: Schema.Json) => {
  const asked = Schema.decodeUnknownSync(AskedPricingSchema)(body);
  const termsRef = `pricing:terms:${'a'.repeat(64)}`;
  const lines = asked.decision.lines.map(({ occurrenceId }) => ({
    occurrenceId,
    publishedLineValue: { amount: '100', currencyCode: 'CZK' },
  }));
  return {
    candidateDigest: asked.candidateDigest,
    evaluatedAt: observedAt,
    evidenceRef: termsRef,
    operation: asked.operation,
    purpose: 'PURCHASE',
    status: 'PRICED',
    subject: subjectOf(asked.scope),
    terms: {
      authority: { kind: 'ORDINARY_CURRENT' },
      contributions: [],
      materialSnapshotId: 'snapshot-1',
      promotion: { kind: 'PROMOTION_NOT_ASKED' },
      result: {
        candidateRef: 'candidate',
        currencyCode: 'CZK',
        lines,
        monetaryBoundary: 'PRE_TAX',
        pricingNetCommercialTotal: { amount: String(lines.length * 100), currencyCode: 'CZK' },
      },
      termsRef,
    },
    validUntil,
  };
};

const availabilityAnswer = (script: EvidenceScript, body: Schema.Json, ids: Ids) => {
  const asked = Schema.decodeUnknownSync(AskedAvailabilitySchema)(body);
  const decision = {
    authority: 'CURRENT_EXACT_USE',
    currentness: 'OWNER_VERIFIED_CURRENT',
    deliveryBoundary: {
      carrierAndMethod: 'NOT_ASSESSED',
      exactDestination: 'NOT_ASSESSED',
      fulfillmentExecution: 'NOT_ASSESSED',
      physicalDeliveryPrerequisite: 'NOT_REQUIRED',
      promiseScope: 'GENERAL_PROSPECTIVE_PURCHASE',
    },
    evaluatedAt: observedAt,
    materialEvidence: [],
    outcome: 'AVAILABLE',
    purchasingContext: {
      contextRef: 'context',
      contextRevision: '1',
      scope: { channelId: 'B2C', legalEntityId: 'legal', marketId: 'market', tenantId: ids.tenantId },
      verificationRef: 'verification',
    },
    quantity: asked.quantity,
    reasons: ['WHOLE_REQUEST_SUPPORTED'],
    reservationProof: 'NOT_PROVIDED',
    selection: asked.selection,
    useBoundary: { kind: 'CART_PREPARATION', requiredAt: observedAt },
  };
  const evidence = {
    candidateDigest: asked.purchaseContext.claim.candidateDigest,
    evidenceRef: `availability:cart:${uuid('1')}`,
    validUntil,
  };
  const stated = { bundleDisposition: 'NOT_REPRESENTED', currentDecision: decision };
  return script.availability === 'NO_EVIDENCE' ? stated : { ...stated, cartEvidence: evidence };
};

const assortmentAnswer = (script: EvidenceScript, body: Schema.Json) => {
  const outcome = script.assortment ?? 'ELIGIBLE';
  if (outcome === 'ELIGIBLE' || outcome === 'INELIGIBLE') {
    return {
      candidateDigest: Schema.decodeUnknownSync(AskedClaimSchema)(body).claim.candidateDigest,
      evidenceRef: `assortment:purchase:${uuid('2')}`,
      outcome,
      purpose: 'PURCHASE',
      status: 'ANSWERED',
      validUntil,
    };
  }
  return outcome === 'REJECTED' ? { reason: 'CONTEXT_NOT_AUTHORIZED', status: 'REJECTED' } : { status: outcome };
};

/** The ids of the two required components a scripted Set composition names. */
export const SET_COMPONENT_VARIANT_IDS = [
  '1b000000-0000-4000-8000-000000000001',
  '1b000000-0000-4000-8000-000000000002',
];
const SET_COMPONENT_PRODUCT_ID = '1b000000-0000-4000-8000-0000000000aa';
const OTHER_TENANT = '1c000000-0000-4000-8000-000000000009';

const setCompositionAnswer = (script: EvidenceScript, body: Schema.Json, { tenantId }: Ids) => {
  const { request } = Schema.decodeUnknownSync(AskedSetCompositionSchema)(body);
  const outcome = script.setComposition ?? 'COMPOSED';
  if (outcome === 'NOT_FOUND') {
    return json(404, {
      _tag: 'AssortmentSetCompositionV1NotFoundProblem',
      detail: 'not found',
      status: 404,
      title: 'not found',
      type: 'https://ontos.dev/problems/owner',
    });
  }
  const tenant = outcome === 'ANOTHER_TENANT' ? OTHER_TENANT : tenantId;
  const compositionRef = refOf(tenant, 'commerce.catalog.set-composition', request.compositionRef.resourceId);
  const component = (variantId: string) => ({
    componentId: uuid(variantId.slice(-4)),
    quantity: { amount: '1', unitRef: refOf(tenant, 'commerce.catalog.product-unit', UNIT_ID) },
    selection: {
      productRef: refOf(tenant, PRODUCT_TYPE, SET_COMPONENT_PRODUCT_ID),
      variantRef: refOf(tenant, VARIANT_TYPE, variantId),
    },
  });
  const [first = '', second = ''] = SET_COMPONENT_VARIANT_IDS;
  return answer({
    observation: {
      composition: {
        components: [component(first), component(outcome === 'DUPLICATE_COMPONENT' ? first : second)],
        productRef: refOf(tenant, PRODUCT_TYPE, request.productRef.resourceId),
        reference: {
          resourceRef: compositionRef,
          revision: outcome === 'ANOTHER_REVISION' ? request.requestedRevision + 1 : request.requestedRevision,
        },
        variantRef: refOf(tenant, VARIANT_TYPE, request.variantRef.resourceId),
      },
      requestedRevision: request.requestedRevision,
    },
    operation: 'OBSERVE',
  });
};

const pricingAnswer = (script: EvidenceScript, body: Schema.Json) => {
  const outcome = script.pricing ?? 'PRICED';
  if (outcome === 'PRICED') {
    return pricedAnswer(body);
  }
  const { candidateDigest } = Schema.decodeUnknownSync(AskedDigestSchema)(body);
  if (outcome === 'BASIS_MISSING') {
    return { candidateDigest, outcome: 'PROMOTION_BASIS_MISSING', retryable: false, status: 'NOT_PRICED' };
  }
  return outcome === 'NOT_PRICED'
    ? { candidateDigest, outcome: 'NO_APPLICABLE_PRICE', retryable: false, status: 'NOT_PRICED' }
    : { candidateDigest, reason: 'CONTEXT_OWNER_UNAVAILABLE', retryable: true, status: 'UNAVAILABLE' };
};

const AskedTaxSchema = Schema.Struct({
  pricing: Schema.Struct({
    candidateDigest: Schema.String,
    scope: AskedPricingSchema.fields.scope,
    termsRef: Schema.String,
  }),
});

/** TAX's own answer: what the edge asked is the exact purchase and the Pricing terms, nothing TAX itself decides. */
export const TAX_EVIDENCE_REF = `tax:merchandise:${'c'.repeat(64)}`;
const taxAnswer = (script: EvidenceScript, body: Schema.Json) => {
  const { pricing } = Schema.decodeUnknownSync(AskedTaxSchema)(body);
  const answered = { candidateDigest: pricing.candidateDigest, pricingTermsRef: pricing.termsRef };
  if (script.tax === 'UNAVAILABLE') {
    return { ...answered, retryable: true, source: 'TAX_STATE', status: 'UNAVAILABLE' };
  }
  return {
    ...answered,
    displayMode: 'NO_TAX_ADDED',
    evidenceOrigins: {
      catalog: 'OWNER_VERIFIED',
      eligibility: 'OWNER_VERIFIED',
      pricing: 'OWNER_VERIFIED',
      sellerPlace: 'OWNER_VERIFIED',
    },
    evidenceRef: TAX_EVIDENCE_REF,
    status: 'TAXED',
    subject: subjectOf(pricing.scope),
    tax: { _tag: 'SELLER_NOT_VAT_PAYER', contractVersion: 2 },
    verifiedForReadiness: true,
    verifiedZero: false,
  };
};

const AskedGrossBasisSchema = Schema.Struct({
  pricing: Schema.Struct({
    candidateDigest: Schema.String,
    decision: AskedPricingSchema.fields.decision,
    scope: AskedPricingSchema.fields.scope,
    termsRef: Schema.String,
  }),
});

/** The evidence reference TAX states for the GROSS basis, and the NET, Tax and GROSS it states for every line. */
export const GROSS_BASIS_EVIDENCE_REF = `tax:gross-basis:${'e'.repeat(64)}`;
const grossBasisAnswer = (script: EvidenceScript, body: Schema.Json) => {
  const { pricing } = Schema.decodeUnknownSync(AskedGrossBasisSchema)(body);
  const answered = { candidateDigest: pricing.candidateDigest, pricingTermsRef: pricing.termsRef };
  const outcome = script.grossBasis ?? 'GROSS_BASIS';
  if (outcome === 'UNAVAILABLE') {
    return { ...answered, retryable: true, source: 'TAX_STATE', status: 'UNAVAILABLE' };
  }
  if (outcome === 'NET_BASIS_APPLIES') {
    return { ...answered, displayMode: 'NET', status: 'NET_BASIS_APPLIES' };
  }
  if (outcome === 'MISSING_FACT') {
    return { ...answered, fact: 'TAX_ELIGIBILITY_EVIDENCE', status: 'MISSING_FACT' };
  }
  return {
    ...answered,
    candidateDigest: outcome === 'OTHER_CANDIDATE' ? 'f'.repeat(64) : pricing.candidateDigest,
    currencyCode: 'CZK',
    displayMode: 'GROSS',
    evidenceRef: GROSS_BASIS_EVIDENCE_REF,
    holder: subjectOf(pricing.scope),
    lines: pricing.decision.lines.map(({ occurrenceId }) => ({
      amount: '121',
      netAmount: '100',
      occurrenceId,
      taxAmount: '21',
    })),
    observedAt,
    status: 'GROSS_BASIS',
    validUntil: '2026-12-21T08:05:00.000Z',
  };
};

const AskedVerificationSchema = Schema.Struct({
  base: Schema.optionalKey(Schema.Struct({ kind: Schema.String })),
  change: Schema.optionalKey(Schema.Struct({ kind: Schema.String })),
});

const verifyAnswer = (script: EvidenceScript, body: Schema.Json) => {
  const asked = Schema.decodeUnknownSync(AskedVerificationSchema)(body);
  // The first read learns the revision: it states no open Cart and verifies the READ context alone.
  const discovering = asked.change?.kind === 'READ' && asked.base?.kind === 'NO_OPEN_CART';
  const outcome = (discovering ? script.discovery : script.verify) ?? 'VERIFIED';
  if (outcome === 'VERIFIED') {
    return { candidateReceipt: RECEIPT, expiresAt: validUntil, status: 'VERIFIED' };
  }
  return outcome === 'CONFLICT' ? { status: 'CONFLICT' } : { owner: script.verifyOwner ?? 'PRICING', status: outcome };
};

const admissionAnswer = (script: EvidenceScript, pathname: string) => {
  const owner = Schema.decodeUnknownOption(AdmissionOwnerSchema)(pathname.split('/')[1]?.replace(/-api$/u, ''));
  const outcome = Option.isSome(owner) ? script.admission?.[owner.value] : undefined;
  if (outcome === undefined) {
    return json(200, { status: 'ADMITTED', validUntil });
  }
  const status = outcome === 'REFUSED' ? 403 : 503;
  return json(status, {
    _tag: outcome === 'REFUSED' ? 'AdmitPurchaseCandidateForbiddenProblem' : 'AdmitPurchaseCandidateUnavailableProblem',
    detail: outcome,
    status,
    title: outcome,
    type: 'https://ontos.dev/problems/owner',
  });
};

const confirmationAnswer = (script: EvidenceScript, body: Schema.Json) => {
  const candidateDigest = Schema.decodeUnknownOption(
    Schema.Struct({ claim: Schema.Struct({ candidateDigest: Schema.String }) }),
  )(body).pipe(
    Option.map(({ claim }) => claim.candidateDigest),
    Option.getOrElse(() => ''),
  );
  if (script.confirmation === 'REJECTED') {
    return json(200, { candidateDigest, reason: 'ACTOR_MISMATCH', status: 'REJECTED' });
  }
  if (script.confirmation === 'UNAVAILABLE') {
    return json(200, { candidateDigest, reason: 'CONTEXT_OWNER_UNAVAILABLE', retryable: true, status: 'UNAVAILABLE' });
  }
  return json(200, { candidateDigest, status: 'CONFIRMED', validUntil });
};

/** The answer of one evidence owner, or `null` when the request is none of theirs. */
export const evidenceAnswer = (request: OwnerRequest, script: EvidenceScript, ids: Ids): Response | null => {
  const { pathname } = request;
  const body = decodeJson(request.body ?? null);
  if (pathname.endsWith(EVIDENCE_PATH.admission)) {
    askedOwners.push({ body, pathname });
    return admissionAnswer(script, pathname);
  }
  if (pathname.endsWith(EVIDENCE_PATH.confirmation)) {
    askedOwners.push({ body, pathname });
    return confirmationAnswer(script, body);
  }
  if (pathname.endsWith(EVIDENCE_PATH.catalog)) {
    askedOwners.push({ body, pathname });
    const { items } = Schema.decodeUnknownSync(
      Schema.Struct({ items: Schema.Array(AskedQuantitySchema).check(Schema.isMinLength(1), Schema.isMaxLength(30)) }),
    )(body);
    const answers = items.map((item) =>
      script.catalog === 'NOT_READY'
        ? { reason: 'EVIDENCE_UNAVAILABLE', status: 'UNVERIFIABLE' }
        : readyQuantity(ids, item, script.resulting),
    );
    if (script.catalog === 'SHORT') {
      return answer({ items: answers.slice(1) });
    }
    return answer({ items: script.catalog === 'REVERSED' ? answers.toReversed() : answers });
  }
  if (pathname.endsWith(EVIDENCE_PATH.setComposition)) {
    askedOwners.push({ body, pathname });
    return setCompositionAnswer(script, body, ids);
  }
  if (pathname.endsWith(EVIDENCE_PATH.quantity)) {
    askedOwners.push({ body, pathname });
    return answer(quantityAnswer(script, body));
  }
  if (pathname.endsWith(EVIDENCE_PATH.currency)) {
    askedOwners.push({ body, pathname });
    return answer(currencyAnswer(script, body));
  }
  if (pathname.endsWith(EVIDENCE_PATH.paymentTerms) || pathname.endsWith(EVIDENCE_PATH.guestPaymentTerms)) {
    askedOwners.push({ body, pathname });
    return answer(paymentTermsAnswer(script, body));
  }
  if (pathname.endsWith(EVIDENCE_PATH.assortment)) {
    askedOwners.push({ body, pathname });
    return answer(assortmentAnswer(script, body));
  }
  if (pathname.endsWith(EVIDENCE_PATH.availability)) {
    askedOwners.push({ body, pathname });
    return answer(availabilityAnswer(script, body, ids));
  }
  if (pathname.endsWith(EVIDENCE_PATH.pricing)) {
    return answer(pricingAnswer(script, body));
  }
  if (pathname.endsWith(EVIDENCE_PATH.tax)) {
    askedOwners.push({ body, pathname });
    return answer(taxAnswer(script, body));
  }
  if (pathname.endsWith(EVIDENCE_PATH.grossBasis)) {
    askedOwners.push({ body, pathname });
    return answer(grossBasisAnswer(script, body));
  }
  return pathname.endsWith(EVIDENCE_PATH.verify) ? answer(verifyAnswer(script, body)) : null;
};

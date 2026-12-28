import { executeAdmitPurchaseCandidateWithAuthorization as executeAssortmentAdmission } from '@app/assortment-contracts/admit-purchase-candidate/client';
import { executeAssortmentSetCompositionViewWithAuthorization } from '@app/catalog-selection-contracts/assortment-set-composition-view/client';
import { executeIssuePurchaseEligibilityWithAuthorization } from '@app/assortment-contracts/issue-purchase-eligibility/client';
import { PurchaseEligibilityIssueRequestSchema } from '@app/assortment-contracts/purchase-evidence-wire';
import { executeAdmitPurchaseCandidateWithAuthorization as executeAvailabilityAdmission } from '@app/availability-contracts/admit-purchase-candidate/client';
import { CurrentAvailabilityRequestSchema } from '@app/availability-contracts/current-availability';
import { executeCurrentAvailabilityWithAuthorization } from '@app/availability-contracts/current-availability/client';
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import { CartOwnerEvidenceSchema } from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import type { CartOwnerEvidence } from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import type { CartChoices } from '@app/commerce-cart-contracts/domain/cart-choices';
import { CommerceQuantityResolutionRequestViewSchema } from '@app/commerce-customer-context-contracts/domain/purchase-candidate-resolutions';
import {
  executeCommerceQuantityResolutionViewWithAuthorization,
  executeGuestPaymentTermsResolutionViewWithAuthorization,
  executePaymentTermsResolutionViewWithAuthorization,
  executePurchaseCurrencyResolutionViewWithAuthorization,
} from '@app/commerce-customer-context-contracts/candidate-resolutions/client';
import { PURCHASE_PURPOSE_CONTEXT_REVISION } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type { PurchasePurposeContextRequest } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { STOREFRONT_DISPLAY_PRICE_REQUEST } from '@app/commerce-storefront-api-contracts/price';
import type { PricingGrossBasisEvidence } from '@app/pricing-contracts/domain/promotion-application-set';
import type {
  PurchasePurposePreviousTerms,
  PurchasePurposePricingVerificationRequest,
} from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import { purchasePurposeDecisionContextRef } from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import { executeAdmitPurchaseCandidateWithAuthorization as executePricingAdmission } from '@app/pricing-contracts/admit-purchase-candidate/client';
import { executeAdmitPurchaseCandidateWithAuthorization as executePromotionAdmission } from '@app/promotion-contracts/admit-purchase-candidate/client';
import { ConfirmVoucherChoicesRequestSchema } from '@app/promotion-contracts/confirm-voucher-choices';
import { executeConfirmVoucherChoicesWithAuthorization } from '@app/promotion-contracts/confirm-voucher-choices/client';
import { PricingCatalogQuantityHandoffSchema } from '@app/pricing-contracts/pricing-decision';
import { PurchasePurposePricingRequestSchema } from '@app/pricing-contracts/purchase-purpose-pricing';
import { executePurchasePurposePricingWithAuthorization } from '@app/pricing-contracts/purchase-purpose-pricing/client';
import { executeAdmitPurchaseCandidateWithAuthorization as executeTaxAdmission } from '@app/tax-contracts/admit-purchase-candidate/client';
import { executePurchasePurposeGrossBasisWithAuthorization } from '@app/tax-contracts/purchase-purpose-gross-basis/client';
import { guestPurchaseRefOf } from '@app/tax-contracts/domain/guest-purchase-binding';
import { PurchasePurposeTaxInputSchema } from '@app/tax-contracts/domain/purchase-purpose-tax-contracts';
import type { PurchasePurposeTaxVerificationRequest } from '@app/tax-contracts/domain/purchase-purpose-tax-contracts';
import { executePurchasePurposeTaxWithAuthorization } from '@app/tax-contracts/purchase-purpose-tax/client';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { DateTime, Effect, Match, Option, Redacted, Result, Schema } from 'effect';
import type { Types } from 'effect';

import { executeCartQuantityPreparationViewWithAuthorization } from '@app/commerce-cart-contracts/catalog-quantity-preparation-view/client';
import type { CandidateOccurrence } from './cart-candidate.ts';
import type { CartScopeClaim } from './cart-composition.ts';
import { callStorefrontOwner, channelOutboundTransport } from './channel-gateway.ts';
import { mapOwnerReadFailure } from './owner-outcome-mapping.ts';
import { signedInVoucherChoicesEnabled } from './signed-in-vouchers.ts';
import { ownerOptions } from './product-price-tax.ts';
import type { IssuedPriceContext } from './product-price.ts';

/*
 * The first hop of every owner for one exact Cart candidate (ADR-0041, AD-1). One request asks each owner, in its own
 * declared call and with a fresh credential for that audience, for evidence bound to the candidate digest and the
 * purchase-purpose context: Catalog's quantity of each occurrence (which Pricing is decided on), Assortment's purchase
 * eligibility of each exact selection, Availability's stock decision of each selection with the summed demand,
 * Pricing's terms of the whole candidate and TAX's merchandise Tax of those terms.
 *
 * Two credentials reach the four owners that decide for a customer (Assortment, Availability, Pricing, TAX), and for a
 * signed-in customer each has its own job (E29 Q2). The customer's own fresh credential, issued from the same verified
 * Customer Session for that owner's audience, goes first and only to the owner's admission Read: the owner records who
 * asked about which candidate and context, and relays nothing. The storefront workload's credential then finds the
 * owner's facts, and the owner answers it only for a customer it admitted itself. A Guest has no customer credential and
 * makes no admission call. Customer Context's holder and context issue and the Cart are asked with the customer's own
 * credential. The edge decides nothing from an answer: it hands the references on to the Cart, which verifies each of
 * them with its owner and seals the receipt the customer's own Action opens. A step that has no published owner
 * operation yet is recorded as missing and never made up; the Cart then cannot verify the candidate.
 */

type Channel = StorefrontChannelRequestContext;

/** The owners whose first hop the edge asks, and why it stopped: an owner that refused the candidate or could not answer. */
export const EvidenceOwnerSchema = Schema.Literals([
  'ASSORTMENT',
  'AVAILABILITY',
  'CATALOG',
  'CURRENCY',
  'PAYMENT_TERMS',
  'PRICING',
  'PROMOTION',
  'QUANTITY',
  'TAX',
]);
export const StopReasonSchema = Schema.Literals(['CHOICES_NOT_ADMITTED', 'INELIGIBLE', 'REFUSED', 'UNAVAILABLE']);

/**
 * The first owner that could not give evidence for the candidate. It ends the composition: a later owner is never asked
 * for a candidate an earlier one did not cover, and nothing stands in for the missing answer.
 */
export class EvidenceStopped extends Schema.TaggedError<EvidenceStopped>()('EvidenceStopped', {
  owner: EvidenceOwnerSchema,
  /** The class an owner's known refusal is told in: the held Voucher's discount basis Pricing does not hold (#1808). */
  reason: StopReasonSchema,
  refusal: Schema.optionalKey(Schema.Literal('VOUCHER_BASIS_MISSING')),
}) {}

/*
 * TAX's merchandise Tax (#1958, #892) is asked after Pricing, with the storefront workload's credential, and the edge hands
 * the Cart what TAX answered, never what it decided: TAX itself fetches the Catalog category and the seller's place, decides
 * the eligibility and takes its own time, so the request carries only the exact purchase. TAX is a condition of continuing,
 * not of adding, so a TAX that cannot give a Tax never stops the composition: the Cart verifies the Tax with TAX again and
 * states the four answers (a verified zero, an unsupported case, an outage, a missing fact) as TAX itself gives them.
 */

export interface CollectedEvidence {
  /**
   * What the Cart's request carries, in its wire form: an instant of the GROSS basis TAX stated for a held Voucher is text
   * there, and the request is decoded from it.
   */
  readonly ownerEvidence: typeof CartOwnerEvidenceSchema.Encoded;
  /** Why Customer Context's Quantity Resolution refused the candidate, when it did: the Cart's own refusal is then the Quantity's. */
  readonly quantityRefusal?: string | undefined;
  /** The references each owner stated, in the order they were asked, for the owners the Cart cannot yet take. */
  readonly stated: readonly { readonly owner: string; readonly ref: string }[];
}

export interface CandidateEvidenceInput {
  /**
   * Whether the candidate is asked for a Checkout submission (E33 #2148, #2151): Availability then decides its own
   * `CHECKOUT_SUBMISSION` use of exactly this candidate, which a Cart preparation's decision never stands for.
   */
  readonly checkoutSubmission?: boolean | undefined;
  readonly choices?: CartChoices | undefined;
  readonly claim: PurchasePurposeContextRequest;
  readonly contextRef: string;
  readonly display: IssuedPriceContext;
  /** The terms the customer last confirmed on the held Cart, when it holds any: Pricing compares its own proposal with them. */
  readonly heldTerms?: PurchasePurposePreviousTerms | undefined;
  readonly occurrences: readonly CandidateOccurrence[];
  readonly scope: CartScopeClaim;
}

const CATALOG_MODULE = 'commerce.catalog';
const CUSTOMER_CONTEXT = 'commerce-customer-context';
const UNIT = 'commerce.catalog.product-unit';

const stop = (owner: typeof EvidenceOwnerSchema.Type, reason: typeof StopReasonSchema.Type) =>
  new EvidenceStopped({ owner, reason });

const catalogRefOf = (resourceType: string, resourceId: string, tenantId: string) =>
  ({
    moduleId: CATALOG_MODULE,
    resourceId,
    resourceType,
    tenantId,
  }) as const;

/** Whole-Selection identity: the same Variant of another Package Option, Configuration or Set is another Selection. */
const selectionKey = ({ selection }: CandidateOccurrence) => computeCanonicalValueHash(selection);

/** The exact moment the owners are asked, in the canonical form their schemas state. */
const nowText = DateTime.now.pipe(Effect.map(DateTime.formatIso));

/** What the Catalog handoff of one occurrence states of its quantity, and the handoff Pricing is decided on. */
interface CatalogLine {
  readonly handoff: Effect.Success<ReturnType<typeof catalogHandoffOf>>;
  readonly occurrence: CandidateOccurrence;
  /** The handoff Catalog issued for the PRICING purpose: the only one Pricing's Catalog equivalence accepts. */
  readonly pricingHandoff: Effect.Success<ReturnType<typeof pricingHandoffOf>>;
}

/**
 * Catalog's quantity of one occurrence, asked for the Cart's own purpose with the whole Selection; a quantity Catalog
 * does not state ends the request. Pricing is decided on the very handoff the Cart prepares again.
 */
const catalogHandoffOf = Effect.fn('CartEvidence.catalog')(function* handoffOf(
  channel: Channel,
  occurrence: CandidateOccurrence,
) {
  const delegation = yield* channel.delegate('catalog');
  const prepared = yield* callStorefrontOwner(
    channel,
    executeCartQuantityPreparationViewWithAuthorization(
      { amount: occurrence.requested.amount, purpose: 'CART_VALIDATION', selection: occurrence.selection },
      delegation.authorization,
      channel.correlationId,
      ownerOptions(delegation),
    ),
    mapOwnerReadFailure,
  );
  const handoff =
    prepared.status === 'READY'
      ? Option.getOrUndefined(Schema.decodeUnknownOption(PricingCatalogQuantityHandoffSchema)(prepared))
      : undefined;
  return handoff ?? (yield* stop('CATALOG', 'UNAVAILABLE'));
});

/**
 * Catalog's quantity of one occurrence for the PRICING purpose. Pricing re-reads every handoff it is decided on through
 * Catalog's equivalence, which accepts nothing but handoffs issued for that purpose; the Cart's own handoff is not one.
 */
const pricingHandoffOf = Effect.fn('CartEvidence.catalogPricing')(function* handoffOf(
  channel: Channel,
  occurrence: CandidateOccurrence,
) {
  const delegation = yield* channel.delegate('catalog');
  const prepared = yield* callStorefrontOwner(
    channel,
    executeCartQuantityPreparationViewWithAuthorization(
      { amount: occurrence.requested.amount, purpose: 'PRICING', selection: occurrence.selection },
      delegation.authorization,
      channel.correlationId,
      ownerOptions(delegation),
    ),
    mapOwnerReadFailure,
  );
  const handoff =
    prepared.status === 'READY'
      ? Option.getOrUndefined(Schema.decodeUnknownOption(PricingCatalogQuantityHandoffSchema)(prepared))
      : undefined;
  return handoff ?? (yield* stop('CATALOG', 'UNAVAILABLE'));
});

/** The holder the candidate binds the owner resolutions to: the Guest continuity or the Counterparty of the context. */
const bindingOf = (input: CandidateEvidenceInput) => {
  const { holder } = input.scope;
  const base = {
    candidateDigest: input.claim.candidateDigest,
    contextRef: input.contextRef,
    operation: input.claim.operation,
  };
  if (holder.kind === 'GUEST') {
    return { ...base, continuity: holder.continuity };
  }
  return holder.purchasingSubject.kind === 'COUNTERPARTY'
    ? { ...base, counterpartyResourceId: holder.purchasingSubject.counterpartyResourceId }
    : base;
};

const quantitySubjectOf = (subject: IssuedPriceContext['purchasingContext']['subject']) => {
  if (subject.kind === 'GUEST') {
    return { kind: 'GUEST' };
  }
  const kind =
    subject.profileRef.resourceType === 'commerce.customer-context.retail-customer-profile' ? 'RETAIL' : 'COUNTERPARTY';
  return { kind, profileRef: subject.profileRef };
};

interface QuantityEvidence {
  readonly evidenceRef: string;
  /** The owner's reason class, when its resolution refused the candidate. */
  readonly refusal?: string | undefined;
}

/** Customer Context's Commerce Quantity of the whole candidate; each line is named by the occurrence identity. */
const quantityEvidenceOf = Effect.fn('CartEvidence.quantity')(function* quantityOf(
  channel: Channel,
  input: CandidateEvidenceInput,
  lines: readonly CatalogLine[],
) {
  const { display, scope } = input;
  const { subject } = display.purchasingContext;
  const request = yield* Schema.decodeUnknownEffect(CommerceQuantityResolutionRequestViewSchema)({
    at: yield* nowText,
    candidate: bindingOf(input),
    // The value Catalog prepared for the occurrence (#1949): the commercial rule judges it as it is, so that a physical
    // normalization Catalog permits is not refused as a second one; the customer's own ask stays the Cart's requested amount.
    lines: lines.map(({ handoff, occurrence }) => ({
      lineId: occurrence.occurrenceId,
      requestedQuantity: handoff.quantity.resulting,
      selection: occurrence.selection,
    })),
    purchasingContext: {
      channelId: scope.channelId,
      commerceMarketId: scope.marketId,
      sellingLegalEntityId: scope.sellingLegalEntityId,
      storefrontId: scope.storefrontId,
      tenantId: scope.tenantId,
    },
    subject: quantitySubjectOf(subject),
  }).pipe(Effect.catchTag('SchemaError', () => stop('QUANTITY', 'UNAVAILABLE')));
  const delegation = yield* channel.delegate(CUSTOMER_CONTEXT);
  const answer = yield* callStorefrontOwner(
    channel,
    executeCommerceQuantityResolutionViewWithAuthorization(
      request,
      delegation.authorization,
      channel.correlationId,
      ownerOptions(delegation),
    ),
    mapOwnerReadFailure,
  );
  return yield* Match.value(answer).pipe(
    // A rejected resolution is evidence too: the Cart states which line the Quantity rule refuses.
    Match.tag('COMMERCE_QUANTITY_PERMITTED', ({ evidence }) =>
      evidence === undefined
        ? Effect.fail(stop('QUANTITY', 'UNAVAILABLE'))
        : Effect.succeed<QuantityEvidence>({ evidenceRef: evidence.evidenceRef }),
    ),
    Match.tag('COMMERCE_QUANTITY_REJECTED', ({ evidence, reason }) =>
      evidence === undefined
        ? Effect.fail(stop('QUANTITY', 'UNAVAILABLE'))
        : Effect.succeed({ evidenceRef: evidence.evidenceRef, refusal: reason }),
    ),
    Match.tag('COMMERCE_QUANTITY_POLICY_UNVERIFIABLE', () => Effect.fail(stop('QUANTITY', 'UNAVAILABLE'))),
    Match.orElse(() => Effect.fail(stop('QUANTITY', 'REFUSED'))),
  );
});

/** Customer Context's Purchase Currency of the candidate that holds a choice. */
const currencyEvidenceOf = Effect.fn('CartEvidence.currency')(function* currencyOf(
  channel: Channel,
  input: CandidateEvidenceInput,
) {
  const { display, scope } = input;
  const { subject } = display.purchasingContext;
  const request = {
    contextRevision: input.contextRef,
    purchasingContext: {
      candidateDigest: input.claim.candidateDigest,
      candidateOperation: input.claim.operation,
      channelId: scope.channelId,
      marketId: scope.marketId,
      sellingLegalEntityId: scope.sellingLegalEntityId,
      storefrontId: scope.storefrontId,
      tenantId: scope.tenantId,
    },
    requestedAt: yield* nowText,
    subject,
  };
  const delegation = yield* channel.delegate(CUSTOMER_CONTEXT);
  const answer = yield* callStorefrontOwner(
    channel,
    executePurchaseCurrencyResolutionViewWithAuthorization(
      request,
      delegation.authorization,
      channel.correlationId,
      ownerOptions(delegation),
    ),
    mapOwnerReadFailure,
  );
  return yield* Match.value(answer).pipe(
    Match.tag('PURCHASE_CURRENCY_RESOLVED', ({ candidateEvidence }) =>
      candidateEvidence === undefined
        ? Effect.fail(stop('CURRENCY', 'UNAVAILABLE'))
        : Effect.succeed(candidateEvidence.evidenceRef),
    ),
    Match.orElse(() => Effect.fail(stop('CURRENCY', 'REFUSED'))),
  );
});

/** Customer Context's Payment Term of the candidate that holds one, for a profile and for a Guest. */
const paymentTermsEvidenceOf = Effect.fn('CartEvidence.paymentTerms')(function* paymentTermsOf(
  channel: Channel,
  input: CandidateEvidenceInput,
  held: NonNullable<CartChoices['paymentTerm']>,
) {
  const { display, scope } = input;
  const { subject } = display.purchasingContext;
  const common = {
    at: yield* nowText,
    candidate: bindingOf(input),
    explicitChoice: held,
    purchasingContext: {
      channelId: scope.channelId,
      contextRevision: display.purchasingContext.contextRevision,
      marketId: scope.marketId,
      sellingLegalEntityId: scope.sellingLegalEntityId,
      storefrontId: scope.storefrontId,
    },
  };
  const delegation = yield* channel.delegate(CUSTOMER_CONTEXT);
  const credential = delegation.authorization;
  const options = ownerOptions(delegation);
  const answer =
    subject.kind === 'GUEST'
      ? yield* callStorefrontOwner(
          channel,
          executeGuestPaymentTermsResolutionViewWithAuthorization(common, credential, channel.correlationId, options),
          mapOwnerReadFailure,
        )
      : yield* callStorefrontOwner(
          channel,
          executePaymentTermsResolutionViewWithAuthorization(
            { ...common, authorizationSubject: subject.authorizationSubject, profileRef: subject.profileRef },
            credential,
            channel.correlationId,
            options,
          ),
          mapOwnerReadFailure,
        );
  return yield* Match.value(answer).pipe(
    Match.tag('EXPLICIT_CHOICE', 'PREFERRED_ENTITLEMENT', 'POLICY_FALLBACK', ({ candidateEvidence }) =>
      candidateEvidence === undefined
        ? Effect.fail(stop('PAYMENT_TERMS', 'UNAVAILABLE'))
        : Effect.succeed(candidateEvidence.evidenceRef),
    ),
    Match.tag('PAYMENT_TERM_POLICY_UNVERIFIABLE', () => Effect.fail(stop('PAYMENT_TERMS', 'UNAVAILABLE'))),
    Match.orElse(() => Effect.fail(stop('PAYMENT_TERMS', 'REFUSED'))),
  );
});

const referenceOf = (revision: number, revisionId: string | undefined) => revisionId ?? String(revision);

type OccurrenceSelection = CandidateOccurrence['selection'];

/**
 * The Assortment meaning of one exact Selection: its Variant, Configuration and Package Option as Catalog states them.
 * A Set also states its pinned composition revision; its required components are Catalog's own and are asked of Catalog
 * (`setCompositionOf`) before Assortment is, never guessed from the Set's Variant.
 */
const configurationOf = (configuration: OccurrenceSelection['configuration']) =>
  configuration === undefined
    ? { kind: 'NONE' }
    : {
        definitionRevision: {
          ownerModuleId: CATALOG_MODULE,
          revision: referenceOf(configuration.definition.revision, configuration.definition.revisionId),
          sourceRef: configuration.definition.resourceRef,
        },
        kind: 'CONFIGURED',
        value: Object.fromEntries(configuration.choices.map(({ choiceKey, value }) => [choiceKey, value])),
      };

const packageOptionOf = (packageOption: OccurrenceSelection['packageOption']) =>
  packageOption === undefined
    ? undefined
    : {
        contentRevision: {
          ownerModuleId: CATALOG_MODULE,
          revision: referenceOf(packageOption.contentRevision.revision, packageOption.contentRevision.revisionId),
          sourceRef: packageOption.contentRevision.resourceRef,
        },
        packageOptionRef: packageOption.optionRef,
      };

const setRevisionOf = (pinned: NonNullable<OccurrenceSelection['setComposition']>) => ({
  ownerModuleId: CATALOG_MODULE,
  revision: referenceOf(pinned.revision, pinned.revisionId),
  sourceRef: pinned.resourceRef,
});

/** The Assortment meaning of a Selection: an atomic Variant, or a Set with its pinned composition revision. */
const assortmentSelectionOf = ({ selection }: { readonly selection: OccurrenceSelection }) => {
  const translated = {
    configuration: configurationOf(selection.configuration),
    productRef: selection.productRef,
    variantRef: selection.variantRef,
  };
  const packageOption = packageOptionOf(selection.packageOption);
  const stated = packageOption === undefined ? translated : { ...translated, packageOption };
  return selection.setComposition === undefined
    ? { ...stated, variantKind: 'ATOMIC' }
    : { ...stated, setCompositionRevision: setRevisionOf(selection.setComposition), variantKind: 'SET' };
};

/**
 * Whether the Assortment meaning states the Selection exactly: a Configuration choice tied to an Attribute Definition or
 * Unit revision, or a revision that carries an owner revision identifier, cannot be stated without losing that revision.
 */
const statesExactly = (selection: OccurrenceSelection): boolean =>
  (selection.configuration?.choices.every(
    ({ attributeDefinition, unit }) => attributeDefinition === undefined && unit === undefined,
  ) ??
    true) &&
  selection.configuration?.definition.revisionId === undefined &&
  selection.packageOption?.contentRevision.revisionId === undefined;

const isNotFound = Schema.is(Schema.Struct({ status: Schema.Literal(404) }));
const sameSelection = Schema.toEquivalence(CatalogSelectionSchema);

/**
 * The required components of the Set a candidate occurrence selects, as Catalog's pinned composition states them, in the
 * shape Assortment decides each constituent on. Catalog is asked for exactly the pinned revision with the storefront
 * workload's credential. A composition that is not found, is another revision, Set, Variant or Tenant, or holds a
 * component twice is a refusal, and a component Assortment cannot be told exactly is no guess: nothing stands in for it.
 */
const setCompositionOf = Effect.fn('CartEvidence.setComposition')(function* compositionOf(
  channel: Channel,
  selection: OccurrenceSelection,
  pinned: NonNullable<OccurrenceSelection['setComposition']>,
) {
  const delegation = yield* channel.delegate('catalog');
  const observed = yield* callStorefrontOwner(
    channel,
    executeAssortmentSetCompositionViewWithAuthorization(
      {
        request: {
          compositionRef: pinned.resourceRef,
          effectiveAt: yield* DateTime.now,
          operation: 'OBSERVE',
          productRef: selection.productRef,
          requestedRevision: pinned.revision,
          variantRef: selection.variantRef,
        },
      },
      delegation.authorization,
      channel.correlationId,
      ownerOptions(delegation),
    ).pipe(
      Effect.map(Option.some),
      Effect.catchIf(isNotFound, () => Effect.succeed(Option.none())),
    ),
    mapOwnerReadFailure,
  );
  if (Option.isNone(observed)) {
    return yield* stop('ASSORTMENT', 'REFUSED');
  }
  const { composition } = observed.value.observation;
  const { tenantId } = channel;
  const components = composition.components.map(({ selection: component }) => component);
  if (
    composition.reference.resourceRef.resourceId !== pinned.resourceRef.resourceId ||
    composition.reference.revision !== pinned.revision ||
    composition.productRef.resourceId !== selection.productRef.resourceId ||
    composition.variantRef.resourceId !== selection.variantRef.resourceId ||
    composition.reference.resourceRef.tenantId !== tenantId ||
    components.some(({ productRef }) => productRef.tenantId !== tenantId) ||
    components.some((component, index) =>
      components.slice(0, index).some((earlier) => sameSelection(earlier, component)),
    )
  ) {
    return yield* stop('ASSORTMENT', 'REFUSED');
  }
  if (!components.every(statesExactly)) {
    return yield* stop('ASSORTMENT', 'UNAVAILABLE');
  }
  return {
    requiredComponents: components.map((component) => ({
      catalogSelection: assortmentSelectionOf({ selection: component }),
      role: 'REQUIRED_COMPONENT',
    })),
    setCompositionRevision: setRevisionOf(pinned),
  };
});

/** Assortment's purchase eligibility of one exact selection: its evidence reference, or the owner that stopped it. */
const assortmentEvidenceOf = Effect.fn('CartEvidence.assortment')(function* assortmentOf(
  channel: Channel,
  input: CandidateEvidenceInput,
  occurrence: CandidateOccurrence,
) {
  const pinned = occurrence.selection.setComposition;
  const composition = pinned === undefined ? undefined : yield* setCompositionOf(channel, occurrence.selection, pinned);
  const request = yield* Schema.decodeUnknownEffect(PurchaseEligibilityIssueRequestSchema)({
    claim: input.claim,
    contextRef: input.contextRef,
    selection: assortmentSelectionOf(occurrence),
    ...(composition === undefined ? undefined : { setComposition: composition }),
  }).pipe(Effect.catchTag('SchemaError', () => stop('ASSORTMENT', 'UNAVAILABLE')));
  const delegation = yield* channel.delegate('assortment');
  const answer = yield* callStorefrontOwner(
    channel,
    executeIssuePurchaseEligibilityWithAuthorization(
      request,
      Redacted.value(delegation.authorization),
      channel.correlationId,
      ownerOptions(delegation),
    ),
    mapOwnerReadFailure,
  );
  if (answer.status === 'ANSWERED') {
    // A known refusal is an answer, not an outage: nothing later is asked for a Variant the owner will not sell here.
    return answer.outcome === 'INELIGIBLE' ? yield* stop('ASSORTMENT', 'INELIGIBLE') : answer.evidenceRef;
  }
  return yield* stop('ASSORTMENT', answer.status === 'REJECTED' ? 'REFUSED' : 'UNAVAILABLE');
});

/** Exact decimal sum of the amounts of one selection's occurrences (a plain digit string, never a float). */
const sumAmounts = (amounts: readonly string[]): string => {
  const scale = Math.max(0, ...amounts.map((amount) => amount.split('.')[1]?.length ?? 0));
  let total = 0n;
  for (const amount of amounts) {
    const [whole = '0', fraction = ''] = amount.split('.');
    total += BigInt(`${whole}${fraction.padEnd(scale, '0')}`);
  }
  const digits = total.toString().padStart(scale + 1, '0');
  return scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
};

/**
 * Availability's stock decision of one selection with the summed demand of its occurrences. The demand is the quantity
 * Catalog resulted in for each occurrence, exactly what the Cart sums again when it verifies the evidence.
 */
const availabilityEvidenceOf = Effect.fn('CartEvidence.availability')(function* availabilityOf(
  channel: Channel,
  input: CandidateEvidenceInput,
  lines: readonly CatalogLine[],
  occurrence: CandidateOccurrence,
  assortmentEvidenceRef: string,
) {
  const demand = lines.filter((line) => selectionKey(line.occurrence) === selectionKey(occurrence));
  const { tenantId } = channel;
  const unit = catalogRefOf(UNIT, occurrence.requested.unitRef.resourceId, tenantId);
  const request = yield* Schema.decodeUnknownEffect(CurrentAvailabilityRequestSchema)({
    assortmentEvidenceRef,
    contextResolutionRef: input.display.purchasingContext.contextRef,
    demand: demand.map(({ handoff, occurrence: held }) => ({
      occurrenceRef: held.occurrenceId,
      quantity: { amount: handoff.quantity.resulting, unitRef: unit },
    })),
    purchaseContext: { claim: input.claim, contextRef: input.contextRef },
    quantity: { amount: sumAmounts(demand.map(({ handoff }) => handoff.quantity.resulting)), unitRef: unit },
    representedInBundle: false,
    requestedUse: input.checkoutSubmission === true ? 'CHECKOUT_SUBMISSION' : 'CART_PREPARATION',
    selection: {
      productRef: catalogRefOf('commerce.catalog.product', occurrence.selection.productRef.resourceId, tenantId),
      variantRef: catalogRefOf('commerce.catalog.variant', occurrence.selection.variantRef.resourceId, tenantId),
    },
  }).pipe(Effect.catchTag('SchemaError', () => stop('AVAILABILITY', 'UNAVAILABLE')));
  const delegation = yield* channel.delegate('availability');
  const answer = yield* callStorefrontOwner(
    channel,
    executeCurrentAvailabilityWithAuthorization(
      request,
      Redacted.value(delegation.authorization),
      channel.correlationId,
      ownerOptions(delegation),
    ),
    mapOwnerReadFailure,
  );
  return answer.cartEvidence === undefined
    ? yield* stop('AVAILABILITY', 'UNAVAILABLE')
    : answer.cartEvidence.evidenceRef;
});

/** Pricing's terms of the whole candidate, as the verification request the Cart presents to Pricing's own verification. */
/** The evidence as Pricing's request states it: TAX's own lines and reference, the instant on the wire as text. */
const grossBasisWire = ({ validUntil, ...stated }: PricingGrossBasisEvidence) => ({
  ...stated,
  validUntil: DateTime.formatIso(validUntil),
});

/**
 * How the one Pricing hop is asked. The candidate that holds a Voucher choice is priced twice (PO decision H4): first for
 * its goods alone (`WITHOUT_VOUCHER`, no earlier terms to compare with), because TAX states the GROSS basis a Voucher
 * benefit is decided on only for terms Pricing already issued, then with the Voucher choice and TAX's evidence of that basis.
 */
interface PricingHop {
  readonly grossBasis?: PricingGrossBasisEvidence | undefined;
  readonly vouchers: 'HELD' | 'WITHOUT_VOUCHER';
}

const pricingEvidenceOf = Effect.fn('CartEvidence.pricing')(function* pricingOf(
  channel: Channel,
  input: CandidateEvidenceInput,
  lines: readonly CatalogLine[],
  hop: PricingHop,
) {
  const { display } = input;
  const decision = {
    commercialScope: {
      channelId: display.channelId,
      marketId: display.marketId,
      sellingLegalEntityId: channel.sellingLegalEntityId,
    },
    currencyCode: display.currencyCode,
    lines: lines.map(({ occurrence, pricingHandoff }) => ({
      catalog: pricingHandoff,
      occurrenceId: occurrence.occurrenceId,
      pricingBasis: {
        quantity: STOREFRONT_DISPLAY_PRICE_REQUEST.pricingBasisQuantity,
        unitRef: pricingHandoff.unitRef,
      },
    })),
    monetaryBoundary: STOREFRONT_DISPLAY_PRICE_REQUEST.monetaryBoundary,
    operationTime: lines
      .map(({ pricingHandoff }) => pricingHandoff.evidence.assessedAt)
      .toSorted()
      .at(-1),
    purchasingContext: {
      ...display.purchasingContext,
      contextRef: purchasePurposeDecisionContextRef(input.claim.candidateDigest),
      contextRevision: PURCHASE_PURPOSE_CONTEXT_REVISION,
    },
    tenantId: channel.tenantId,
    voucherChoices: hop.vouchers === 'HELD' ? input.choices?.vouchers : undefined,
  };
  const request = yield* Schema.decodeUnknownEffect(PurchasePurposePricingRequestSchema)({
    candidateDigest: input.claim.candidateDigest,
    contextRef: input.contextRef,
    decision: Object.fromEntries(Object.entries(decision).filter(([, value]) => value !== undefined)),
    ...(hop.grossBasis === undefined ? undefined : { grossBasis: grossBasisWire(hop.grossBasis) }),
    operation: input.claim.operation,
    ...(input.heldTerms === undefined || hop.vouchers === 'WITHOUT_VOUCHER'
      ? undefined
      : { previousTerms: input.heldTerms }),
    purpose: 'PURCHASE',
    scope: input.scope,
    subject: display.purchasingContext.subject,
  }).pipe(Effect.catchTag('SchemaError', () => stop('PRICING', 'UNAVAILABLE')));
  const delegation = yield* channel.delegate('pricing');
  const answer = yield* callStorefrontOwner(
    channel,
    executePurchasePurposePricingWithAuthorization(
      request,
      Redacted.value(delegation.authorization),
      channel.correlationId,
      ownerOptions(delegation),
    ),
    mapOwnerReadFailure,
  );
  if (answer.status === 'NOT_PRICED' && answer.outcome === 'PROMOTION_BASIS_MISSING') {
    return yield* new EvidenceStopped({ owner: 'PRICING', reason: 'REFUSED', refusal: 'VOUCHER_BASIS_MISSING' });
  }
  if (answer.status !== 'PRICED') {
    return yield* stop('PRICING', answer.status === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'REFUSED');
  }
  // The Cart verifies the very decision that was priced: the earlier terms were Pricing's to compare with, not the Cart's to verify.
  const { previousTerms: _previous, ...asked } = request;
  return { ...asked, termsRef: answer.evidenceRef };
});

/** The reference the edge hands the Cart when TAX issued none: no Tax TAX decides has it, so TAX can only state why. */
const TAX_NO_ISSUED_EVIDENCE_REF = `tax:merchandise:${'0'.repeat(64)}`;

/** The Catalog selection as TAX binds it to the line Pricing priced: the same exact Package Option, Configuration and Set. */
const taxSelectionOf = (selection: CatalogLine['handoff']['selection']) => {
  const { configuration, packageOption, setComposition } = selection;
  const variant = { productRef: selection.productRef.resourceId, variantRef: selection.variantRef.resourceId };
  const packed =
    packageOption === undefined
      ? variant
      : {
          ...variant,
          packageOption: {
            packageOptionRef: packageOption.optionRef.resourceId,
            pinnedContentRevisionRef: `${packageOption.optionRef.resourceId}@${packageOption.contentRevision.revision}`,
          },
        };
  const configured =
    configuration === undefined
      ? packed
      : {
          ...packed,
          productConfigurationRef: `${configuration.definition.resourceRef.resourceId}@${configuration.definition.revision}`,
        };
  return setComposition === undefined
    ? configured
    : {
        ...configured,
        setCompositionRevisionRef: {
          revision: setComposition.revision,
          setCompositionId: setComposition.resourceRef.resourceId,
        },
      };
};

/** The purchasing subject as the verified context states it: a Counterparty, or a Retail customer or Guest. */
const taxPurchasingSubjectOf = Effect.fn('CartEvidence.taxPurchaser')(function* purchaser(
  channel: Channel,
  subject: IssuedPriceContext['purchasingContext']['subject'],
) {
  if (subject.kind === 'GUEST') {
    const guestPurchaseRef = yield* guestPurchaseRefOf({
      guestSessionRef: subject.guestSessionRef,
      sellingLegalEntityRef: channel.sellingLegalEntityId,
      tenantId: channel.tenantId,
    });
    return { _tag: 'GUEST', guestPurchaseRef } as const;
  }
  return subject.authorizationSubject.kind === 'COUNTERPARTY'
    ? ({ _tag: 'COUNTERPARTY', counterpartyRef: subject.authorizationSubject.counterpartyRef.resourceId } as const)
    : ({ _tag: 'RETAIL_CUSTOMER', purchasingSubjectRef: subject.profileRef.resourceId } as const);
});

/** What TAX is told besides the Pricing terms: the exact purchase, as the same request of its Tax and of its GROSS basis. */
const taxInputOf = Effect.fn('CartEvidence.taxInput')(function* taxInput(
  channel: Channel,
  input: CandidateEvidenceInput,
  lines: readonly CatalogLine[],
  pricing: PurchasePurposePricingVerificationRequest,
) {
  const { display, scope } = input;
  const purchaser = yield* taxPurchasingSubjectOf(channel, display.purchasingContext.subject).pipe(Effect.option);
  if (Option.isNone(purchaser)) {
    return Option.none<typeof PurchasePurposeTaxInputSchema.Type>();
  }
  return yield* Schema.decodeUnknownEffect(PurchasePurposeTaxInputSchema)({
    decompositionNeed: 'PER_TAXABLE_SUPPLY_UNIT',
    purchase: {
      currency: display.currencyCode,
      pricingResultRef: { pricingResultId: pricing.termsRef, revision: 1 },
      purchaseCandidateRef: input.claim.candidateDigest,
      purchaseDemandOccurrences: lines.map(({ handoff, occurrence }) => ({
        catalogSelection: taxSelectionOf(handoff.selection),
        occurrenceId: occurrence.occurrenceId,
        quantity: { amount: handoff.quantity.resulting, unitRef: handoff.unitRef.resourceId },
      })),
      purchasingSubject: purchaser.value,
      sellingLegalEntityRef: channel.sellingLegalEntityId,
      tenantId: channel.tenantId,
      traceabilityContext: { storefrontRef: scope.storefrontId },
    },
  }).pipe(Effect.option);
});

/**
 * TAX's merchandise Tax of the candidate, as the verification request the Cart presents to TAX's own verification. A TAX
 * that answers `TAXED` states its reference; any other answer, or none, leaves the reference that no decided Tax has, so
 * TAX states for the Cart why it has none. Nothing here stops the composition.
 */
const taxEvidenceOf = Effect.fn('CartEvidence.tax')(function* taxOf(
  channel: Channel,
  input: CandidateEvidenceInput,
  lines: readonly CatalogLine[],
  pricing: PurchasePurposePricingVerificationRequest,
) {
  const tax = yield* taxInputOf(channel, input, lines, pricing);
  if (Option.isNone(tax)) {
    return Option.none<PurchasePurposeTaxVerificationRequest>();
  }
  const answered = yield* channel.delegate('tax').pipe(
    Effect.flatMap((delegation) =>
      executePurchasePurposeTaxWithAuthorization(
        { pricing, tax: tax.value },
        Redacted.value(delegation.authorization),
        channel.correlationId,
        ownerOptions(delegation),
      ).pipe(Effect.provideContext(channelOutboundTransport)),
    ),
    Effect.option,
  );
  const evidenceRef =
    Option.isSome(answered) && answered.value.status === 'TAXED'
      ? answered.value.evidenceRef
      : TAX_NO_ISSUED_EVIDENCE_REF;
  return Option.some<PurchasePurposeTaxVerificationRequest>({ evidenceRef, pricing, tax: tax.value });
});

/**
 * TAX's GROSS basis of the goods of a candidate that holds a Voucher choice (PO decision H4, #1957, #894, #1808), asked with
 * exactly the request of its Tax, for the terms Pricing just issued, with the storefront workload's credential, and never
 * kept: it lives 300 seconds, so every Voucher evaluation asks again right before its Pricing hop. Only a basis TAX
 * stated is handed on; a customer shown NET, a fact TAX misses or a case it does not support hands on none and Pricing and
 * Promotion say what the Voucher then is. A TAX that cannot answer ends the composition as unavailable, because a Voucher is
 * never priced as no discount.
 */
const grossBasisEvidenceOf = Effect.fn('CartEvidence.grossBasis')(function* grossBasisOf(
  channel: Channel,
  input: CandidateEvidenceInput,
  lines: readonly CatalogLine[],
  pricing: PurchasePurposePricingVerificationRequest,
) {
  const tax = yield* taxInputOf(channel, input, lines, pricing);
  if (Option.isNone(tax)) {
    return yield* stop('TAX', 'UNAVAILABLE');
  }
  const answered = yield* channel.delegate('tax').pipe(
    Effect.flatMap((delegation) =>
      executePurchasePurposeGrossBasisWithAuthorization(
        { pricing, tax: tax.value },
        Redacted.value(delegation.authorization),
        channel.correlationId,
        ownerOptions(delegation),
      ).pipe(Effect.provideContext(channelOutboundTransport)),
    ),
    Effect.option,
  );
  if (Option.isNone(answered) || answered.value.status === 'UNAVAILABLE') {
    return yield* stop('TAX', 'UNAVAILABLE');
  }
  const { value } = answered;
  if (value.status !== 'GROSS_BASIS' || value.candidateDigest !== input.claim.candidateDigest) {
    return Option.none<PricingGrossBasisEvidence>();
  }
  return Option.some<PricingGrossBasisEvidence>({
    candidateDigest: value.candidateDigest,
    evidenceRef: value.evidenceRef,
    lines: value.lines.map(({ amount, netAmount, occurrenceId, taxAmount }) => ({
      amount,
      netAmount,
      occurrenceId,
      taxAmount,
    })),
    validUntil: value.validUntil,
  });
});

const admissionOwners = [
  { audience: 'assortment', execute: executeAssortmentAdmission, owner: 'ASSORTMENT' },
  { audience: 'availability', execute: executeAvailabilityAdmission, owner: 'AVAILABILITY' },
  { audience: 'pricing', execute: executePricingAdmission, owner: 'PRICING' },
  { audience: 'tax', execute: executeTaxAdmission, owner: 'TAX' },
] as const;
/** Promotion is entered only for a candidate that holds a Voucher choice, and only where the operator enabled it. */
const promotionAdmission = { audience: 'promotion', execute: executePromotionAdmission, owner: 'PROMOTION' } as const;

const isDeclined = Schema.is(Schema.Struct({ status: Schema.Literals([400, 401, 403, 404, 409, 422]) }));

/** Whether the candidate holds a Voucher choice, in any slot. */
const holdsVoucherChoice = ({ choices }: Pick<CandidateEvidenceInput, 'choices'>): boolean => {
  const vouchers = choices?.vouchers;
  return (
    vouchers !== undefined &&
    (vouchers.cartVoucherId !== undefined || vouchers.shippingVoucherId !== undefined || vouchers.product.length > 0)
  );
};

/**
 * The signed-in customer's own entry at one owner for this candidate: a fresh credential from the same verified Customer
 * Session for the owner's audience. The owner answers a status only and stores who asked; an owner that declines the
 * customer's entry (a 4xx) is a refusal, one that cannot answer an outage, and either ends the composition as that owner
 * before any owner is asked for a decision.
 */
const admitAt = Effect.fn('CartEvidence.admit')(function* admit(
  channel: Channel,
  customer: NonNullable<Channel['customer']>,
  input: { readonly candidateDigest: string; readonly contextRef: string },
  { audience, execute, owner }: (typeof admissionOwners)[number] | typeof promotionAdmission,
) {
  const delegation = yield* customer.delegate(audience);
  return yield* execute(
    { candidateDigest: input.candidateDigest, contextRef: input.contextRef },
    Redacted.value(delegation.authorization),
    channel.correlationId,
    ownerOptions(delegation),
  ).pipe(
    Effect.provideContext(channelOutboundTransport),
    Effect.mapError((error) => stop(owner, isDeclined(error) ? 'REFUSED' : 'UNAVAILABLE')),
  );
});

/**
 * The signed-in customer's own entry of one candidate at Promotion, for the typed Voucher Code route that asks Promotion
 * before the candidate's evidence is collected. A decline is a refusal, an outage an outage.
 */
export const admitCustomerAtPromotion = (
  channel: Channel,
  customer: NonNullable<Channel['customer']>,
  input: { readonly candidateDigest: string; readonly contextRef: string },
) => admitAt(channel, customer, input, promotionAdmission);

/**
 * Every owner's admission of the signed-in customer, asked together; the first owner in order that did not admit stops.
 * A candidate that holds a Voucher choice is also entered at Promotion, where the operator enabled it; where not, the
 * choice is refused before any owner is asked (CHOICES_NOT_ADMITTED), never left for Pricing to refuse to price.
 */
const admitCustomer = Effect.fn('CartEvidence.admitCustomer')(function* admitAll(
  channel: Channel,
  input: CandidateEvidenceInput,
) {
  const { customer } = channel;
  if (customer === undefined) {
    return yield* Effect.void;
  }
  const withChoice = holdsVoucherChoice(input);
  if (withChoice) {
    const enabled = yield* signedInVoucherChoicesEnabled.pipe(
      Effect.catchTag('ConfigError', () => Effect.fail(stop('PROMOTION', 'UNAVAILABLE'))),
    );
    if (!enabled) {
      return yield* stop('PROMOTION', 'CHOICES_NOT_ADMITTED');
    }
  }
  const owners = withChoice ? [...admissionOwners, promotionAdmission] : admissionOwners;
  const answers = yield* Effect.forEach(
    owners,
    (owner) =>
      admitAt(
        channel,
        customer,
        { candidateDigest: input.claim.candidateDigest, contextRef: input.contextRef },
        owner,
      ).pipe(Effect.result),
    { concurrency: owners.length },
  );
  const stopped = answers.find(Result.isFailure);
  return stopped === undefined ? yield* Effect.void : yield* Effect.fail(stopped.failure);
});

/**
 * The storefront workload's confirmation, at Promotion, of exactly the Voucher choices of the signed-in holder whose own
 * entry was admitted above (E29, #1957). It runs before Pricing is asked, so a choice Promotion would not answer never
 * reaches a price. A Guest, and a signed-in candidate without a choice, confirm nothing.
 */
const confirmVoucherChoices = Effect.fn('CartEvidence.confirmVoucherChoices')(function* confirm(
  channel: Channel,
  input: CandidateEvidenceInput,
) {
  if (channel.customer === undefined || !holdsVoucherChoice(input)) {
    return yield* Effect.void;
  }
  const request = yield* Schema.decodeUnknownEffect(ConfirmVoucherChoicesRequestSchema)({
    claim: input.claim,
    contextRef: input.contextRef,
    voucherChoices: input.choices?.vouchers,
  }).pipe(Effect.catchTag('SchemaError', () => stop('PROMOTION', 'UNAVAILABLE')));
  const delegation = yield* channel.delegate('promotion');
  const answer = yield* callStorefrontOwner(
    channel,
    executeConfirmVoucherChoicesWithAuthorization(
      request,
      Redacted.value(delegation.authorization),
      channel.correlationId,
      ownerOptions(delegation),
    ),
    mapOwnerReadFailure,
  );
  if (answer.status !== 'CONFIRMED') {
    return yield* stop('PROMOTION', answer.status === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'REFUSED');
  }
  return yield* Effect.void;
});

/**
 * The Pricing hop of the candidate. A candidate without a Voucher choice is priced once. One that holds a Voucher choice is
 * priced for its goods first, TAX states its GROSS basis for those terms, and Pricing is asked again with the choice and
 * that evidence right away, so the evidence it carries is as fresh as TAX makes it (PO decision H4).
 */
const pricingHopOf = Effect.fn('CartEvidence.pricingHop')(function* pricingHop(
  channel: Channel,
  input: CandidateEvidenceInput,
  lines: readonly CatalogLine[],
) {
  if (!holdsVoucherChoice(input)) {
    return yield* pricingEvidenceOf(channel, input, lines, { vouchers: 'HELD' });
  }
  const goods = yield* pricingEvidenceOf(channel, input, lines, { vouchers: 'WITHOUT_VOUCHER' });
  const grossBasis = yield* grossBasisEvidenceOf(channel, input, lines, goods);
  return yield* pricingEvidenceOf(channel, input, lines, {
    grossBasis: Option.getOrUndefined(grossBasis),
    vouchers: 'HELD',
  });
});

/**
 * Asks every published owner for its evidence of the candidate, in the order Catalog, Customer Context's Quantity,
 * Assortment, Availability, Customer Context's Currency and Payment Terms where the candidate holds the choices that
 * need them, Pricing. The first owner that cannot give evidence ends the composition as `EvidenceStopped`; nothing is
 * filled in for it.
 */
export const collectCandidateEvidence = Effect.fn('CartEvidence.collect')(function* collect(
  channel: Channel,
  input: CandidateEvidenceInput,
) {
  yield* admitCustomer(channel, input);
  const lines = yield* Effect.forEach(
    input.occurrences,
    (occurrence) =>
      Effect.all([catalogHandoffOf(channel, occurrence), pricingHandoffOf(channel, occurrence)], {
        concurrency: 1,
      }).pipe(Effect.map(([handoff, pricingHandoff]): CatalogLine => ({ handoff, occurrence, pricingHandoff }))),
    { concurrency: 1 },
  );

  const { evidenceRef: quantityRef, refusal: quantityRefusal } = yield* quantityEvidenceOf(channel, input, lines);
  const selections = [...new Map(input.occurrences.map((occurrence) => [selectionKey(occurrence), occurrence]))];
  const assortment = yield* Effect.forEach(
    selections,
    ([key, occurrence]) =>
      assortmentEvidenceOf(channel, input, occurrence).pipe(Effect.map((ref) => [key, ref] as const)),
    { concurrency: 1 },
  );
  const refs = new Map(assortment);
  const availability = yield* Effect.forEach(
    selections,
    ([key, occurrence]) => availabilityEvidenceOf(channel, input, lines, occurrence, refs.get(key) ?? ''),
    { concurrency: 1 },
  );
  const currencyRef = input.choices === undefined ? undefined : yield* currencyEvidenceOf(channel, input);
  const heldTerm = input.choices?.paymentTerm;
  const paymentTermsRef = heldTerm === undefined ? undefined : yield* paymentTermsEvidenceOf(channel, input, heldTerm);
  yield* confirmVoucherChoices(channel, input);
  const pricing = yield* pricingHopOf(channel, input, lines);
  const tax = yield* taxEvidenceOf(channel, input, lines, pricing);
  const ownerEvidence: Types.Mutable<CartOwnerEvidence> = {
    assortment: assortment.map(([, evidenceRef]) => ({ evidenceRef })),
    availability: availability.map((evidenceRef) => ({ evidenceRef })),
    pricing,
    quantity: { evidenceRef: quantityRef },
  };
  if (Option.isSome(tax)) {
    ownerEvidence.tax = tax.value;
  }
  if (currencyRef !== undefined) {
    ownerEvidence.currency = { evidenceRef: currencyRef };
  }
  if (paymentTermsRef !== undefined) {
    ownerEvidence.paymentTerms = { evidenceRef: paymentTermsRef };
  }
  const wire = yield* Schema.encodeEffect(CartOwnerEvidenceSchema)(ownerEvidence).pipe(
    Effect.catchTag('SchemaError', () => stop('PRICING', 'UNAVAILABLE')),
  );
  return {
    ownerEvidence: wire,
    quantityRefusal,
    stated: [
      { owner: 'QUANTITY', ref: quantityRef },
      ...assortment.map(([, ref]) => ({ owner: 'ASSORTMENT', ref })),
      ...availability.map((ref) => ({ owner: 'AVAILABILITY', ref })),
      { owner: 'PRICING', ref: pricing.termsRef },
    ],
  } satisfies CollectedEvidence;
});

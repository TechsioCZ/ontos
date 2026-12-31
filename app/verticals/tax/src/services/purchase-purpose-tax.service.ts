/**
 * TAX's prospective merchandise Tax of one purchase candidate (#1958, #892, E29, ADR-0041 first hop).
 *
 * TAX verifies the Pricing terms with Pricing, binds the exact purchase it is told to those terms, and evaluates Tax on
 * the published lines Pricing states and on nothing a caller states about amounts. Every other fact it needs it fetches
 * or decides itself and stamps `OWNER_VERIFIED` only then (#892, #1958, E29): the Catalog tax category of each selection,
 * the seller's place from Core with TAX's own place rules, its own Launch eligibility and its own clock. The Delivery
 * Destination and the Invoice Recipient are not material to this preview (the final Tax is decided again at commitment).
 * What it decided is one of four answers that stay apart: a verified zero (Tax decided zero), an unsupported case, an
 * outage and a missing fact. Without a selected Delivery Offer it is the merchandise alone: an unknown Delivery Offer is
 * neither a zero nor a blocker. With one, the Delivery handoff of its shipping (#1966) is evaluated too; TAX has no Delivery
 * verification of it yet, so it is the one caller-supplied family and the answer is then not verified for readiness. The
 * purchase is bound to a Retail customer, a Counterparty or a Guest, each checked against the subject Pricing verified
 * (#2392); every input TAX used is stated with its origin (#2393).
 */
import { trustedNow } from '@app/core-runtime';
import type { IsPurchaseCandidateAdmitted } from '../persistence/purchase-candidate-admission-persistence.ts';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import type {
  PurchasePurposePricingVerificationRequest,
  PurchasePurposePricingVerificationResponse,
  PurchasePurposePricingVerifiedSubject,
} from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import type { PricingDecisionSubject } from '@app/pricing-contracts/current-pricing-decision';
import type { DateTime } from 'effect';
import { Effect, Match, Option, Schema } from 'effect';

import { catalogTaxCategoryKeyOf } from '../integrations/catalog-tax-category-owner.ts';
import type { PricingTermsVerifierUnavailable } from '../integrations/pricing-terms-verifier.ts';
import type { CatalogTaxCategoryAnswer, SellerPlaceAnswer } from '../integrations/purchase-owner-facts.ts';
import type {
  PurchasePurposeDisplayMode,
  PurchasePurposeTaxInput,
  PurchasePurposeTaxProvenance,
  PurchasePurposeTaxResponse,
  PurchasePurposeTaxVerificationResponse,
} from '@app/tax-contracts/domain/purchase-purpose-tax-contracts';
import { guestPurchaseRefOf } from '@app/tax-contracts/domain/guest-purchase-binding';
import type {
  TaxEvaluationResponseContract,
  TaxForeignEvidenceOrigin,
  TaxSupportedCaseEligibility,
} from '@app/tax-contracts/domain/tax-evaluation-contracts';
import { taxEvaluationIsOwnerVerified } from '@app/tax-contracts/domain/tax-evaluation-contracts';
import { PricingResultRefSchema } from '@app/tax-contracts/domain/tax-kernel/purchase-binding';
import { PublishedPricingLineSchema } from '@app/tax-contracts/domain/tax-kernel/taxable-basis';
import { taxExactRationalFromDecimal } from '@app/tax-contracts/domain/tax-kernel/tax-exact-rational';
import { TaxRelevantTimeSchema } from '@app/tax-contracts/domain/tax-kernel/tax-time';
import { LAUNCH_TAX_CATEGORY_FACT_KIND, TaxClassificationCodeSchema } from '../domain/tax-classification.ts';
import type { CatalogTaxCategoryQuestion } from '@app/catalog-selection-contracts/catalog-tax-category';
import type { TaxEvaluationRequest } from '../domain/tax-evaluation-request.ts';
import type { BuyerVatStatusAt } from '../domain/buyer-vat-status-timeline.ts';
import type { TaxEvaluations } from './tax-evaluation.service.ts';
import type { PersistenceUnavailable } from './tax-governance-persistence.ts';

/** What TAX reads of the Pricing request it passes on: the candidate, the terms and the lines of the Decision. */
export interface PricingCandidateView {
  readonly candidateDigest: string;
  readonly contextRef: string;
  readonly decision: {
    readonly commercialScope: { readonly sellingLegalEntityId: string };
    readonly currencyCode: string;
    readonly lines: readonly {
      readonly catalog: {
        readonly quantity: { readonly resulting: string };
        readonly selection: {
          readonly configuration?: unknown;
          readonly packageOption?: {
            readonly contentRevision: { readonly revision: number | string };
            readonly optionRef: { readonly resourceId: string };
          };
          readonly productRef: { readonly resourceId: string };
          readonly setComposition?: unknown;
          readonly variantRef: { readonly resourceId: string };
        };
        readonly unitRef: { readonly resourceId: string };
      };
      readonly occurrenceId: string;
    }[];
    readonly tenantId: string;
  };
  readonly scope: { readonly storefrontId: string };
  readonly subject: PricingDecisionSubject;
  readonly termsRef: string;
}

/** One purchase candidate: the Pricing request TAX passes on as it is, and what only TAX is told besides. */
export interface PurchasePurposeTaxCandidate<Pricing extends PricingCandidateView> {
  readonly pricing: Pricing;
  readonly tax: PurchasePurposeTaxInput;
}

/** The first-hop actor of this request, from the receiving operation's own verified context. */
export interface PurchasePurposeTaxTrustedScope {
  readonly legalEntityId: string;
  readonly principalId: string;
  readonly storefrontId: string | undefined;
  /** The receiving actor is the Storefront application's own workload, never a customer session. */
  readonly storefrontWorkload: boolean;
  readonly tenantId: string;
}

/**
 * What TAX itself fetched from the owners of the foreign facts before the transaction opened (a declared call never runs
 * inside one): the Catalog tax category of each selection of the candidate and the place of the seller. A caller states
 * none of it.
 */
export interface PurchasePurposeTaxOwnerFacts {
  readonly catalog: ReadonlyMap<string, CatalogTaxCategoryAnswer>;
  readonly sellerPlace: SellerPlaceAnswer;
}

export interface PurchasePurposeTaxPorts<
  Pricing extends PricingCandidateView = PurchasePurposePricingVerificationRequest,
> {
  /**
   * TAX's own declaration of the VAT status of the verified Counterparty buyer at an instant (#2284, D-D): read inside
   * the one transaction of TAX's own state, for the trusted Selling Legal Entity, and asked only of the Counterparty the
   * verified Pricing subject names.
   */
  readonly buyerVatStatus: (
    counterpartyRef: string,
    instant: DateTime.Utc,
  ) => Effect.Effect<BuyerVatStatusAt, PersistenceUnavailable>;
  readonly evaluate: TaxEvaluations['evaluate'];
  /** Whether this signed-in customer's own session admitted exactly this candidate and context at TAX (E29 Q2). */
  readonly isAdmitted: IsPurchaseCandidateAdmitted;
  readonly owners: PurchasePurposeTaxOwnerFacts;
  readonly trusted: PurchasePurposeTaxTrustedScope;
  readonly verifyPricing: (
    pricing: Pricing,
  ) => Effect.Effect<PurchasePurposePricingVerificationResponse, PricingTermsVerifierUnavailable>;
}

type Candidate = PurchasePurposeTaxCandidate<PricingCandidateView>;
type Evaluated = Extract<TaxEvaluationResponseContract, { readonly _tag: 'EVALUATED' }>;
export type PricingCurrent = Extract<PurchasePurposePricingVerificationResponse, { readonly status: 'CURRENT' }>;
type Taxed = Extract<PurchasePurposeTaxResponse, { readonly status: 'TAXED' }>;
type Answer = Exclude<PurchasePurposeTaxResponse, { readonly status: 'TAXED' }>;

interface Digested {
  readonly candidateDigest: string;
  readonly pricingTermsRef: string;
}

const digestedOf = ({ pricing }: Pick<Candidate, 'pricing'>): Digested => ({
  candidateDigest: pricing.candidateDigest,
  pricingTermsRef: pricing.termsRef,
});

/** What Pricing said, as TAX states it: only a CURRENT answer lets TAX go on. */
const pricingAnswerOf = (
  digested: Digested,
  pricing: PurchasePurposePricingVerificationResponse,
):
  | { readonly current: PricingCurrent; readonly kind: 'CURRENT' }
  | { readonly answer: Answer; readonly kind: 'ANSWER' } =>
  Match.value(pricing).pipe(
    Match.when({ status: 'CURRENT' }, (current) => ({ current, kind: 'CURRENT' as const })),
    Match.when({ status: 'STALE' }, () => ({
      answer: { ...digested, reason: 'STALE', status: 'PRICING_NOT_CURRENT' } satisfies Answer,
      kind: 'ANSWER' as const,
    })),
    Match.when({ status: 'NOT_PRICED' }, () => ({
      answer: { ...digested, reason: 'NOT_PRICED', status: 'PRICING_NOT_CURRENT' } satisfies Answer,
      kind: 'ANSWER' as const,
    })),
    Match.when({ status: 'REJECTED' }, () => ({
      answer: { ...digested, reason: 'REFUSED', status: 'PRICING_NOT_CURRENT' } satisfies Answer,
      kind: 'ANSWER' as const,
    })),
    Match.when({ status: 'UNAVAILABLE' }, () => ({
      answer: { ...digested, retryable: true, source: 'PRICING', status: 'UNAVAILABLE' } satisfies Answer,
      kind: 'ANSWER' as const,
    })),
    Match.exhaustive,
  );

type PricedSelection = PricingCandidateView['decision']['lines'][number]['catalog']['selection'];
type PurchaseSelection = TaxEvaluationRequest['purchase']['purchaseDemandOccurrences'][number]['catalogSelection'];

/** The reference TAX states of a Package Option content revision: the option and the revision Pricing priced it at. */
const pinnedPackageContentOf = (packageOption: NonNullable<PricedSelection['packageOption']>): string =>
  `${packageOption.optionRef.resourceId}@${packageOption.contentRevision.revision}`;

/**
 * The Package Option, Configuration and Set Composition of the purchase's selection are those of the priced line, and
 * none is added or dropped: Catalog's category of a pack is not its Variant's (#1745), so a Package Option the purchase
 * states and Pricing did not price (or the reverse) is another purchase, never the Variant's.
 */
const selectionBindsLine = (selection: PurchaseSelection, priced: PricedSelection): boolean =>
  (selection.packageOption === undefined
    ? priced.packageOption === undefined
    : priced.packageOption !== undefined &&
      selection.packageOption.packageOptionRef === priced.packageOption.optionRef.resourceId &&
      selection.packageOption.pinnedContentRevisionRef === pinnedPackageContentOf(priced.packageOption)) &&
  (selection.productConfigurationRef === undefined) === (priced.configuration === undefined) &&
  (selection.setCompositionRevisionRef === undefined) === (priced.setComposition === undefined);

/** The exact purchase TAX is told is the very candidate Pricing priced: same occurrences, selections, quantities. */
const purchaseBindsPricing = (request: Candidate, pricing: PricingCurrent): boolean => {
  const { purchase } = request.tax;
  const { decision } = request.pricing;
  const lines = new Map(decision.lines.map((line) => [line.occurrenceId, line.catalog] as const));
  const priced = new Set(pricing.terms.result.lines.map(({ occurrenceId }) => occurrenceId));
  return (
    purchase.tenantId === decision.tenantId &&
    purchase.sellingLegalEntityRef === decision.commercialScope.sellingLegalEntityId &&
    purchase.currency === decision.currencyCode &&
    purchase.purchaseCandidateRef === request.pricing.candidateDigest &&
    purchase.pricingResultRef.pricingResultId === pricing.terms.termsRef &&
    purchase.purchaseDemandOccurrences.length === lines.size &&
    purchase.purchaseDemandOccurrences.length === priced.size &&
    purchase.purchaseDemandOccurrences.every(({ catalogSelection, occurrenceId, quantity }) => {
      const catalog = lines.get(occurrenceId);
      return (
        catalog !== undefined &&
        priced.has(occurrenceId) &&
        catalogSelection.productRef === catalog.selection.productRef.resourceId &&
        catalogSelection.variantRef === catalog.selection.variantRef.resourceId &&
        selectionBindsLine(catalogSelection, catalog.selection) &&
        quantity.amount === catalog.quantity.resulting &&
        quantity.unitRef === catalog.unitRef.resourceId
      );
    })
  );
};

type VerifiedSubject = PurchasePurposePricingVerifiedSubject;

/** The Profile resource a Pricing subject names: the retail Profile or the Counterparty it purchases for. */
const subjectResourceIdOf = (subject: Extract<PricingDecisionSubject, { readonly kind: 'PROFILE' }>): string =>
  subject.authorizationSubject.kind === 'RETAIL'
    ? subject.profileRef.resourceId
    : subject.authorizationSubject.counterpartyRef.resourceId;

/** The subject the request states is the one Pricing verified: the same Guest continuity or the same Profile resource. */
const subjectIsVerified = (claimed: PricingDecisionSubject, verified: VerifiedSubject): boolean =>
  verified.kind === 'GUEST'
    ? claimed.kind === 'GUEST' && claimed.guestSessionRef === verified.guestSessionRef
    : claimed.kind === 'PROFILE' && subjectResourceIdOf(claimed) === verified.subjectResourceId;

/**
 * Whether the verified buyer is a Counterparty, from the subject Pricing verified and nothing the caller adds: the
 * resource the owner verified is the Counterparty the Pricing subject names, so the Counterparty test is the owner's.
 */
const isVerifiedCounterparty = (claimed: PricingDecisionSubject, verified: VerifiedSubject): boolean =>
  verified.kind === 'PROFILE' &&
  claimed.kind === 'PROFILE' &&
  claimed.authorizationSubject.kind === 'COUNTERPARTY' &&
  claimed.authorizationSubject.counterpartyRef.resourceId === verified.subjectResourceId;

/**
 * The purchaser TAX is told must be the very subject Pricing verified, never another (#2391, #2392): the same Counterparty,
 * the same Retail profile, or the same Guest continuity. A Guest is bound by TAX's own reference of the verified Guest
 * session in the trusted Tenant and Selling Legal Entity, derived here again: a session reference stated as a customer, a
 * Guest reference of another session or company, and a Guest claimed for a signed-in subject (or the reverse) are each
 * another purchase. `None` is an outage of TAX's own digest, never a refusal.
 */
const purchaserAgrees = (
  request: Candidate,
  verified: VerifiedSubject,
  counterparty: boolean,
  trusted: PurchasePurposeTaxTrustedScope,
): Effect.Effect<Option.Option<boolean>> =>
  Match.value(request.tax.purchase.purchasingSubject).pipe(
    Match.tag('COUNTERPARTY', ({ counterpartyRef }) =>
      Effect.succeedSome(counterparty && verified.kind === 'PROFILE' && counterpartyRef === verified.subjectResourceId),
    ),
    Match.tag('RETAIL_CUSTOMER', ({ purchasingSubjectRef }) =>
      Effect.succeedSome(
        !counterparty && verified.kind === 'PROFILE' && purchasingSubjectRef === verified.subjectResourceId,
      ),
    ),
    Match.tag('GUEST', ({ guestPurchaseRef }) =>
      verified.kind === 'GUEST'
        ? guestPurchaseRefOf({
            guestSessionRef: verified.guestSessionRef,
            sellingLegalEntityRef: trusted.legalEntityId,
            tenantId: trusted.tenantId,
          }).pipe(
            Effect.map((expected) => Option.some(expected === guestPurchaseRef)),
            Effect.orElseSucceed(() => Option.none<boolean>()),
          )
        : Effect.succeedSome(false),
    ),
    Match.exhaustive,
  );

const PRICING_RESULT_REVISION = 1;
const TAX_CURRENCY = 'CZK';

const decodePublishedLine = Schema.decodeUnknownOption(PublishedPricingLineSchema);
const decodePricingResultRef = Schema.decodeUnknownOption(PricingResultRefSchema);

/** The contributions Pricing states for one published line, as the breakdown evidence of that line. */
const breakdownOf = (
  pricing: PricingCurrent,
  occurrenceId: string,
): Option.Option<TaxEvaluationRequest['pricing']['publishedLines'][number]['breakdown']> =>
  Option.all(
    pricing.terms.contributions.flatMap(({ amount, contributionFamily, occurrenceId: stated }) =>
      stated === occurrenceId
        ? [
            Option.map(taxExactRationalFromDecimal(amount.amount), (exact) => ({
              amount: { amount: exact, currency: amount.currencyCode },
              contributionFamily,
              contributionRef: `${pricing.terms.termsRef}:${occurrenceId}:${contributionFamily}`,
            })),
          ]
        : [],
    ),
  );

/** The published lines of the verified terms as TAX's request states them: NET, as Pricing publishes, with their breakdown. */
const publishedLinesOf = (pricing: PricingCurrent): Option.Option<TaxEvaluationRequest['pricing']['publishedLines']> =>
  Option.all(
    pricing.terms.result.lines.map(({ occurrenceId, publishedLineValue }) =>
      Option.flatMap(taxExactRationalFromDecimal(publishedLineValue.amount), (amount) =>
        Option.flatMap(breakdownOf(pricing, occurrenceId), (breakdown) =>
          decodePublishedLine({
            breakdown,
            lineCommercialValue: { amount, amountBasis: 'NET', currency: TAX_CURRENCY },
            occurrenceId,
            pricingLineRef: `${pricing.terms.termsRef}:${occurrenceId}`,
          }),
        ),
      ),
    ),
  );

type Occurrence = TaxEvaluationRequest['purchase']['purchaseDemandOccurrences'][number];

const isSetOccurrence = ({ catalogSelection }: Occurrence): boolean =>
  catalogSelection.setCompositionRevisionRef !== undefined;

/**
 * The question TAX puts to Catalog for one occurrence, or none when Catalog publishes no category for its selection: a Set
 * and a Product Configuration have none (Catalog's category is the Variant's, or the pack's for a Package Option, #1745),
 * so TAX never asks it on their behalf and never takes the Variant's category for them.
 */
export const catalogQuestionOf = ({ catalogSelection }: Occurrence): Option.Option<CatalogTaxCategoryQuestion> => {
  if (
    catalogSelection.setCompositionRevisionRef !== undefined ||
    catalogSelection.productConfigurationRef !== undefined
  ) {
    return Option.none();
  }
  const variant = { productId: catalogSelection.productRef, variantId: catalogSelection.variantRef };
  return Option.some(
    catalogSelection.packageOption === undefined
      ? variant
      : { ...variant, packageDefinitionId: catalogSelection.packageOption.packageOptionRef },
  );
};

/** Every distinct question TAX asks Catalog for a purchase, keyed as the answers are kept. */
export const catalogQuestionsOf = (
  purchase: Pick<TaxEvaluationRequest['purchase'], 'purchaseDemandOccurrences'>,
): readonly (readonly [string, CatalogTaxCategoryQuestion])[] => [
  ...new Map(
    purchase.purchaseDemandOccurrences.flatMap((occurrence) =>
      Option.match(catalogQuestionOf(occurrence), {
        onNone: () => [],
        onSome: (question) => [[catalogTaxCategoryKeyOf(question), question] as const],
      }),
    ),
  ),
];

const isTaxClassificationCode = Schema.is(TaxClassificationCodeSchema);

/** The classification evidence TAX builds itself from what Catalog stated, as the public gross price does from a request. */
type StatedCategory = Extract<CatalogTaxCategoryAnswer, { readonly _tag: 'STATED' }>;

/** What Catalog stated for the occurrence's selection, when TAX asked and was answered. */
const catalogAnswerOf = (
  owners: PurchasePurposeTaxOwnerFacts,
  occurrence: Occurrence,
): Option.Option<CatalogTaxCategoryAnswer> =>
  catalogQuestionOf(occurrence).pipe(
    Option.flatMap((question) => Option.fromNullishOr(owners.catalog.get(catalogTaxCategoryKeyOf(question)))),
  );

const statedCategoryOf = (answer: CatalogTaxCategoryAnswer): Option.Option<StatedCategory> =>
  Match.value(answer).pipe(
    Match.tag('STATED', (value) => (isTaxClassificationCode(value.category) ? Option.some(value) : Option.none())),
    Match.orElse(() => Option.none<StatedCategory>()),
  );

/** Whether the occurrence lacks a category for a reason a retry may change: Catalog did not answer, or could not be asked. */
const categoryIsUnanswered = (owners: PurchasePurposeTaxOwnerFacts, occurrence: Occurrence): boolean =>
  Option.match(catalogQuestionOf(occurrence), {
    onNone: () => false,
    onSome: () =>
      Option.match(catalogAnswerOf(owners, occurrence), {
        // An answer TAX never received is an outage as well.
        onNone: () => true,
        onSome: (answer) =>
          Match.value(answer).pipe(
            Match.tag('NOT_STATED', () => false),
            Match.orElse(() => true),
          ),
      }),
  });

const catalogEvidenceOf = (
  occurrences: readonly Occurrence[],
  owners: PurchasePurposeTaxOwnerFacts,
): NonNullable<TaxEvaluationRequest['catalog']> =>
  occurrences.flatMap((occurrence) => {
    const stated = catalogAnswerOf(owners, occurrence).pipe(Option.flatMap(statedCategoryOf));
    if (Option.isNone(stated)) {
      return [];
    }
    const { category, factRef, factRevisionRef } = stated.value;
    return [
      {
        classificationInput: {
          catalogSelection: occurrence.catalogSelection,
          evidencePurpose: 'TAX' as const,
          materialCatalogEvidence: [
            {
              _tag: 'CURRENT' as const,
              catalogFactRef: factRef,
              catalogFactRevisionRef: factRevisionRef,
              factKind: LAUNCH_TAX_CATEGORY_FACT_KIND,
              factValue: category,
              ownerEvidenceRef: factRevisionRef,
            },
          ] as const,
          materialEvidenceCompleteness: { _tag: 'OWNER_VERIFIED_COMPLETE' as const, ownerEvidenceRef: factRevisionRef },
        },
        occurrenceId: occurrence.occurrenceId,
      },
    ];
  });

const LAUNCH_ELIGIBILITY_AUTHORITY = 'commerce.tax:launch-eligibility:v1';

/**
 * TAX's own Launch eligibility of this prospective candidate (E29 D-C): the ordinary domestic regime and the taxable
 * treatment, which is the whole of what Launch covers. The scope TAX cannot cover (a foreign place, another currency, a
 * Set, a missing seller regime) is decided by its own place rules, currency check and kernel, never by a caller's word.
 */
const eligibilityOf = (
  request: Candidate,
  time: TaxEvaluationRequest['taxRelevantTime'],
): TaxSupportedCaseEligibility => {
  const ownerEvidenceRef = `tax:launch-eligibility:${request.pricing.candidateDigest}`;
  return {
    _tag: 'CURRENT',
    authorityContractRef: LAUNCH_ELIGIBILITY_AUTHORITY,
    contract: 'TAX_LAUNCH_ELIGIBILITY_V1',
    evidencePurpose: 'TAX',
    materialEvidenceCompleteness: { _tag: 'OWNER_QUALIFIED_COMPLETE', ownerEvidenceRef },
    ownerEvidenceRef,
    ownerEvidenceRevisionRef: 'v1',
    purchase: request.tax.purchase,
    requiredTaxRegimes: ['ORDINARY_DOMESTIC'],
    requiredTaxTreatments: ['TAXABLE'],
    sourceOwner: 'commerce.tax',
    taxRelevantTime: time,
  };
};

type ResolvedSellerPlace = Extract<SellerPlaceAnswer, { readonly _tag: 'RESOLVED' }>;

const resolvedSellerPlaceOf = (place: SellerPlaceAnswer): Option.Option<ResolvedSellerPlace> =>
  Match.value(place).pipe(
    Match.tag('RESOLVED', (resolved) => Option.some(resolved)),
    Match.orElse(() => Option.none<ResolvedSellerPlace>()),
  );

/** Why the seller place is not usable: an outage is retried, an unknown seller is a missing fact. None when it is. */
const sellerPlaceRefusalOf = (digested: Digested, place: SellerPlaceAnswer): Option.Option<Answer> =>
  Match.value(place).pipe(
    Match.tag('RESOLVED', () => Option.none<Answer>()),
    Match.tag('UNAVAILABLE', () =>
      Option.some<Answer>({ ...digested, retryable: true, source: 'SELLER_PLACE', status: 'UNAVAILABLE' }),
    ),
    Match.tag('NOT_FOUND', () => Option.some<Answer>({ ...digested, fact: 'SELLER_PLACE', status: 'MISSING_FACT' })),
    Match.exhaustive,
  );

/**
 * TAX's own request: the amounts of the Pricing terms TAX verified and every other fact from TAX itself. The seller's place
 * is Core's (the caller is never asked), the Delivery Destination and the Invoice Recipient are not material to the Cart
 * preview and the time is TAX's own clock.
 */
const evaluationRequestOf = (
  request: Candidate,
  pricing: PricingCurrent,
  owners: PurchasePurposeTaxOwnerFacts,
  now: DateTime.Utc,
): Option.Option<TaxEvaluationRequest> => {
  const taxRelevantTime = TaxRelevantTimeSchema.make(now);
  const catalog = catalogEvidenceOf(request.tax.purchase.purchaseDemandOccurrences, owners);
  return Option.all({
    pricingResultRef: decodePricingResultRef({
      pricingResultId: pricing.terms.termsRef,
      revision: PRICING_RESULT_REVISION,
    }),
    publishedLines: publishedLinesOf(pricing),
    sellerPlace: resolvedSellerPlaceOf(owners.sellerPlace),
  }).pipe(
    Option.map(({ sellerPlace, ...evidence }): TaxEvaluationRequest => {
      const base = {
        decompositionNeed: request.tax.decompositionNeed,
        eligibility: eligibilityOf(request, taxRelevantTime),
        places: {
          deliveryDestination: { _tag: 'NOT_MATERIAL' as const },
          invoiceRecipient: { _tag: 'NOT_MATERIAL' as const },
          sellingLegalEntity: {
            _tag: 'OWNER_RESOLVED' as const,
            countryCode: sellerPlace.countryCode,
            ownerEvidenceRef: sellerPlace.evidenceRef,
          },
        },
        pricing: evidence,
        purchase: request.tax.purchase,
        taxRelevantTime,
      };
      const { shipping } = request.tax;
      const withShipping = shipping === undefined ? base : { ...base, shipping };
      return catalog.length === 0 ? withShipping : { ...withShipping, catalog };
    }),
  );
};

/**
 * The origin TAX states for its evaluation: every family TAX fetched or verified itself is owner-verified, and the shipping
 * of a Delivery handoff is not, because TAX has no Delivery verification of it yet (#2393, #1966). One caller-supplied
 * family makes the whole evaluation caller-supplied: it is never promoted by a label.
 */
const evaluationOriginOf = (request: Candidate): TaxForeignEvidenceOrigin =>
  request.tax.shipping === undefined ? 'OWNER_VERIFIED' : 'CALLER_SUPPLIED_UNVERIFIED';

type MissingFact = Extract<PurchasePurposeTaxResponse, { readonly status: 'MISSING_FACT' }>['fact'];

/**
 * Which fact a not-established Tax is waiting for; the evidence of the evaluation names the seller regime itself. A payer
 * seller waits for Catalog's category of an occurrence Catalog did not state: an outage of Catalog is retried and a category
 * Catalog does not state is a missing fact (never a default), the two staying apart.
 */
const missingFactOf = (
  request: Candidate,
  owners: PurchasePurposeTaxOwnerFacts,
  evaluated: Extract<TaxEvaluationResponseContract, { readonly _tag: 'EVALUATED' }>,
): MissingFact | 'CATALOG_UNAVAILABLE' => {
  if (evaluated.evidence.notDeterminedBecause === 'SELLER_VAT_REGIME_NOT_DECLARED') {
    return 'SELLER_VAT_REGIME';
  }
  const stated = new Set(
    catalogEvidenceOf(request.tax.purchase.purchaseDemandOccurrences, owners).map(({ occurrenceId }) => occurrenceId),
  );
  const unstated = request.tax.purchase.purchaseDemandOccurrences.filter(
    ({ occurrenceId }) => !stated.has(occurrenceId),
  );
  if (unstated.length === 0) {
    return 'REQUIRED_INPUT';
  }
  const unavailable = unstated.some((occurrence) => categoryIsUnanswered(owners, occurrence));
  return unavailable ? 'CATALOG_UNAVAILABLE' : 'CATALOG_TAX_CLASSIFICATION';
};

const isVatPayerSeller = (evaluated: Extract<TaxEvaluationResponseContract, { readonly _tag: 'EVALUATED' }>) =>
  Match.value(evaluated.evidence.sellerVatRegime.selection).pipe(
    Match.tag('DECLARED', ({ regime }) => regime === 'VAT_PAYER'),
    Match.tag('NOT_DECLARED', () => false),
    Match.exhaustive,
  );

/**
 * The customer display mode (#2284): a VAT-payer seller shows a Guest and a Retail customer GROSS; a seller who is no
 * payer adds no Tax at all. A B2B buyer of a VAT-payer seller is shown NET when a VAT payer and GROSS when not. That VAT
 * status is TAX's own declaration about the verified Counterparty (D-D), valid at TAX's own time: what a caller says
 * about it is a claim and decides nothing, and a status that is not declared, withdrawn, expired or conflicting is a
 * missing fact, never a guess. The kind of buyer is the verified subject's, not a claim.
 */
const displayOfDeclared = (declared: BuyerVatStatusAt): PurchasePurposeDisplayMode | 'BUYER_VAT_STATUS_MISSING' => {
  if (declared.state === 'MISSING') {
    return 'BUYER_VAT_STATUS_MISSING';
  }
  return declared.status === 'VAT_PAYER' ? 'NET' : 'GROSS';
};

const displayModeOf = (
  buyer: Option.Option<BuyerVatStatusAt>,
  evaluated: Extract<TaxEvaluationResponseContract, { readonly _tag: 'EVALUATED' }>,
): PurchasePurposeDisplayMode | 'BUYER_VAT_STATUS_MISSING' => {
  if (!isVatPayerSeller(evaluated)) {
    return 'NO_TAX_ADDED';
  }
  return Option.match(buyer, { onNone: () => 'GROSS' as const, onSome: displayOfDeclared });
};

/**
 * What TAX decided, as its reference: for this purchaser, so two Guests with the same lines and price never share one
 * (#2392). The shipping source is part of it only when the answer includes shipping.
 */
const evidenceRefOf = (request: Candidate, displayMode: PurchasePurposeDisplayMode, tax: Taxed['tax']): string => {
  const decided = {
    candidateDigest: request.pricing.candidateDigest,
    displayMode,
    pricingTermsRef: request.pricing.termsRef,
    purchaser: request.tax.purchase.purchasingSubject,
    tax,
    tenantId: request.pricing.decision.tenantId,
  };
  const { shippingSourceRef } = request.tax.purchase;
  return `tax:merchandise:${computeCanonicalValueHash(
    shippingSourceRef === undefined ? decided : { ...decided, shippingSourceRef },
  )}`;
};

/**
 * Where each foreign family of the answer came from: the Pricing terms with Pricing, the tax category with Catalog, the
 * seller's place with Core, and the eligibility is TAX's own decision, so a caller states none of them. The shipping of a
 * Delivery handoff, when present, is caller-supplied until Delivery verifies it for TAX (#1966).
 */
const evidenceOriginsOf = (request: Candidate): Taxed['evidenceOrigins'] => {
  const owned = {
    catalog: 'OWNER_VERIFIED',
    eligibility: 'OWNER_VERIFIED',
    pricing: 'OWNER_VERIFIED',
    sellerPlace: 'OWNER_VERIFIED',
  } as const;
  return request.tax.shipping === undefined ? owned : { ...owned, shipping: 'CALLER_SUPPLIED_UNVERIFIED' };
};

const isZeroExact = ({ numerator }: { readonly numerator: string }): boolean => /^-?0+$/u.test(numerator);

/** The shipping TAX evaluated, as the Delivery handoff states it, with its zero stated as zero. */
const shippingProvenanceOf = (
  shipping: NonNullable<PurchasePurposeTaxInput['shipping']>,
  origin: Taxed['evidenceOrigins']['catalog'],
): Option.Option<NonNullable<PurchasePurposeTaxProvenance['shipping']>> =>
  Match.value(shipping.source).pipe(
    Match.tag('CURRENT', ({ amount, shippingSourceRef }) =>
      Option.some({
        affectedOccurrenceIds: shipping.affectedOccurrenceIds,
        amountBasis: amount.amountBasis,
        origin,
        owner: 'commerce.delivery' as const,
        shippingSourceRef,
        zeroAmount: isZeroExact(amount.amount),
      }),
    ),
    Match.tag('NOT_ESTABLISHED', () => Option.none()),
    Match.exhaustive,
  );

/** Every input of this evaluation with its owner, origin, reference and revision, bound to the one candidate (#2393). */
const provenanceOf = (
  request: Candidate,
  evaluation: TaxEvaluationRequest,
  origins: Taxed['evidenceOrigins'],
): PurchasePurposeTaxProvenance => {
  const { eligibility } = evaluation;
  const seller = Match.value(evaluation.places.sellingLegalEntity).pipe(
    Match.tag('OWNER_RESOLVED', ({ countryCode, ownerEvidenceRef }) => ({
      countryCode,
      evidenceRef: ownerEvidenceRef,
    })),
    // TAX evaluates only with the seller place Core resolved; any other fact never reaches a Tax answer.
    Match.orElse(() => ({ countryCode: '', evidenceRef: '' })),
  );
  const base: PurchasePurposeTaxProvenance = {
    candidateDigest: request.pricing.candidateDigest,
    catalog: (evaluation.catalog ?? []).flatMap(({ classificationInput, occurrenceId }) =>
      classificationInput.materialCatalogEvidence.flatMap((fact) =>
        Match.value(fact).pipe(
          Match.tag('CURRENT', ({ catalogFactRef, catalogFactRevisionRef }) => [
            {
              factRef: catalogFactRef,
              factRevisionRef: catalogFactRevisionRef,
              occurrenceId,
              origin: origins.catalog,
              owner: 'commerce.catalog' as const,
            },
          ]),
          Match.tag('NOT_USABLE', () => []),
          Match.exhaustive,
        ),
      ),
    ),
    eligibility: {
      origin: origins.eligibility,
      owner: 'commerce.tax',
      ownerEvidenceRef: eligibility?.ownerEvidenceRef ?? `tax:launch-eligibility:${request.pricing.candidateDigest}`,
      revision: eligibility?.ownerEvidenceRevisionRef ?? 'v1',
    },
    pricing: {
      origin: origins.pricing,
      owner: 'commerce.pricing',
      pricingResultRevision: evaluation.pricing.pricingResultRef.revision,
      termsRef: request.pricing.termsRef,
    },
    sellerPlace: {
      ...seller,
      origin: origins.sellerPlace,
      owner: 'core.identity',
    },
    taxRelevantTime: evaluation.taxRelevantTime,
  };
  const { shipping } = request.tax;
  const shippingOrigin = origins.shipping;
  if (shipping === undefined || shippingOrigin === undefined) {
    return base;
  }
  return Option.match(shippingProvenanceOf(shipping, shippingOrigin), {
    onNone: () => base,
    onSome: (stated) => ({ ...base, shipping: stated }),
  });
};

/** A numerically zero amount, whatever its scale. */
const isZeroAmount = (amount: string): boolean => /^0+(?:\.0+)?$/u.test(amount);

/** A zero is verified only when the evaluation rests on owner-verified facts and TAX decided the amount is zero. */
export const isVerifiedZero = (verifiedForReadiness: boolean, tax: Taxed['tax']): boolean =>
  verifiedForReadiness &&
  Match.value(tax).pipe(
    Match.tag('TAX_AMOUNT', ({ purchaseTaxTotal }) => isZeroAmount(purchaseTaxTotal.amount)),
    Match.orElse(() => false),
  );

/** TAX's own evaluation of the request, mapped to the four answers. */
const answerFromEvaluation = (
  request: Candidate,
  owners: PurchasePurposeTaxOwnerFacts,
  pricing: PricingCurrent,
  evaluated: { readonly evaluation: TaxEvaluationResponseContract; readonly request: TaxEvaluationRequest },
  buyer: Option.Option<BuyerVatStatusAt>,
): PurchasePurposeTaxResponse => {
  const { evaluation } = evaluated;
  const digested = digestedOf(request);
  const determination = Match.value(evaluation).pipe(
    Match.tag('EVALUATED', (value) => Option.some(value)),
    Match.tag('TAX_EVALUATION_REQUEST_REJECTED', () => Option.none<Evaluated>()),
    Match.exhaustive,
  );
  if (Option.isNone(determination)) {
    return {
      candidateDigest: digested.candidateDigest,
      reason: 'REQUEST_NOT_BOUND_TO_ONE_PURCHASE',
      status: 'REJECTED',
    };
  }
  const { customerSafe, outcome } = determination.value;
  const determined = Match.value(outcome).pipe(
    Match.tag('TAX_DETERMINED', () => true),
    Match.orElse(() => false),
  );
  if (!determined) {
    return Match.value(outcome).pipe(
      Match.tag('TAX_CASE_UNSUPPORTED', (): PurchasePurposeTaxResponse => ({ ...digested, status: 'UNSUPPORTED' })),
      Match.tag('TAX_DEPENDENCY_UNAVAILABLE', (): PurchasePurposeTaxResponse => ({
        ...digested,
        retryable: true,
        source: 'TAX_STATE',
        status: 'UNAVAILABLE',
      })),
      Match.tag('TAX_INPUT_STALE', (): PurchasePurposeTaxResponse => ({
        ...digested,
        fact: 'REQUIRED_INPUT',
        status: 'MISSING_FACT',
      })),
      Match.tag('TAX_STATE_INDETERMINATE', (): PurchasePurposeTaxResponse => {
        const fact = missingFactOf(request, owners, determination.value);
        return fact === 'CATALOG_UNAVAILABLE'
          ? { ...digested, retryable: true, source: 'CATALOG', status: 'UNAVAILABLE' }
          : { ...digested, fact, status: 'MISSING_FACT' };
      }),
      Match.orElse((): PurchasePurposeTaxResponse => ({ ...digested, fact: 'TAX_RULE', status: 'MISSING_FACT' })),
    );
  }
  const displayMode = displayModeOf(buyer, determination.value);
  if (displayMode === 'BUYER_VAT_STATUS_MISSING') {
    return { ...digested, fact: 'BUYER_VAT_STATUS', status: 'MISSING_FACT' };
  }
  const tax = Match.value(customerSafe).pipe(
    Match.tag('TAX_AMOUNT', (amount) => Option.some(amount)),
    Match.tag('SELLER_NOT_VAT_PAYER', (notPayer) => Option.some(notPayer)),
    Match.orElse(() => Option.none<Taxed['tax']>()),
  );
  if (Option.isNone(tax)) {
    return { ...digested, fact: 'REQUIRED_INPUT', status: 'MISSING_FACT' };
  }
  const evidenceOrigins = evidenceOriginsOf(request);
  // Readiness needs a determined Tax whose every used family TAX verified with its owner: the evaluation's own origin
  // and each family's are both stated, and neither is promoted from the other.
  const verifiedForReadiness =
    taxEvaluationIsOwnerVerified(evaluation) &&
    Object.values(evidenceOrigins).every((origin) => origin === 'OWNER_VERIFIED');
  return {
    ...digested,
    displayMode,
    evidenceOrigins,
    evidenceRef: evidenceRefOf(request, displayMode, tax.value),
    provenance: provenanceOf(request, evaluated.request, evidenceOrigins),
    status: 'TAXED',
    subject: pricing.subject,
    tax: tax.value,
    verifiedForReadiness,
    verifiedZero: isVerifiedZero(verifiedForReadiness, tax.value),
  };
};

/** The request is in the Tenant, company and (for the first hop) Storefront the receiving operation itself establishes. */
export const requestIsInTrustedScope = (
  request: {
    readonly decision: {
      readonly commercialScope: { readonly sellingLegalEntityId: string };
      readonly tenantId: string;
    };
    readonly scope: { readonly storefrontId: string };
  },
  trusted: PurchasePurposeTaxTrustedScope,
  actor: 'FIRST_HOP' | 'VERIFIER',
): boolean =>
  request.decision.tenantId === trusted.tenantId &&
  request.decision.commercialScope.sellingLegalEntityId === trusted.legalEntityId &&
  (actor === 'VERIFIER' || request.scope.storefrontId === trusted.storefrontId);

/** TAX's own declaration of the verified Counterparty's VAT status; none for a buyer that is not a Counterparty. */
const buyerVatStatusOf = (
  ports: Pick<PurchasePurposeTaxPorts<PricingCandidateView>, 'buyerVatStatus'>,
  verified: VerifiedSubject,
  counterparty: boolean,
  now: DateTime.Utc,
) =>
  counterparty && verified.kind === 'PROFILE'
    ? ports.buyerVatStatus(verified.subjectResourceId, now).pipe(Effect.map(Option.some))
    : Effect.succeed(Option.none<BuyerVatStatusAt>());

/** What a decided answer rests on, for a consumer that states more of it than the merchandise Tax (the GROSS basis). */
export interface DecidedDetail {
  readonly evaluation: TaxEvaluationResponseContract;
  readonly pricing: PricingCurrent;
}

export const evaluateVerified = Effect.fn('PurchasePurposeTax.evaluateVerified')(function* evaluateVerifiedPurchase<
  Pricing extends PricingCandidateView,
>(
  request: PurchasePurposeTaxCandidate<Pricing>,
  ports: PurchasePurposeTaxPorts<Pricing>,
  actor: 'FIRST_HOP' | 'VERIFIER',
): Effect.fn.Return<
  | { readonly answer: Answer; readonly kind: 'ANSWER' }
  | { readonly answer: PurchasePurposeTaxResponse; readonly detail: DecidedDetail; readonly kind: 'DECIDED' }
> {
  const digested = digestedOf(request);
  const { trusted } = ports;
  // The first hop is the Storefront workload for a Guest and for a signed-in customer alike (E29 D2): the holder is whoever
  // the verified terms name, never the Principal of the request, and a customer's own session is refused before Pricing
  // is asked. A verifying workload states the verified subject instead (Pricing does the same).
  if (actor === 'FIRST_HOP' && !trusted.storefrontWorkload) {
    return {
      answer: { candidateDigest: digested.candidateDigest, reason: 'ACTOR_MISMATCH', status: 'REJECTED' },
      kind: 'ANSWER',
    };
  }
  if (!requestIsInTrustedScope(request.pricing, trusted, actor)) {
    return {
      answer: { candidateDigest: digested.candidateDigest, reason: 'NOT_VISIBLE_IN_SCOPE', status: 'REJECTED' },
      kind: 'ANSWER',
    };
  }
  const asked = yield* ports.verifyPricing(request.pricing).pipe(
    Effect.map(Option.some),
    Effect.catchTag('PricingTermsVerifierUnavailable', () => Effect.succeed(Option.none())),
  );
  if (Option.isNone(asked)) {
    return {
      answer: { ...digested, retryable: true, source: 'PRICING', status: 'UNAVAILABLE' },
      kind: 'ANSWER',
    };
  }
  const pricing = pricingAnswerOf(digested, asked.value);
  if (pricing.kind === 'ANSWER') {
    return pricing;
  }
  const verifiedSubject = pricing.current.subject;
  const counterparty = isVerifiedCounterparty(request.pricing.subject, verifiedSubject);
  const purchaser = yield* purchaserAgrees(request, verifiedSubject, counterparty, trusted);
  if (Option.isNone(purchaser)) {
    return {
      answer: { ...digested, retryable: true, source: 'TAX_STATE', status: 'UNAVAILABLE' },
      kind: 'ANSWER',
    };
  }
  if (
    !subjectIsVerified(request.pricing.subject, verifiedSubject) ||
    !purchaser.value ||
    !purchaseBindsPricing(request, pricing.current)
  ) {
    return {
      answer: {
        candidateDigest: digested.candidateDigest,
        reason: 'REQUEST_NOT_BOUND_TO_ONE_PURCHASE',
        status: 'REJECTED',
      },
      kind: 'ANSWER',
    };
  }
  // A signed-in customer is decided for only after that customer's own session admitted this candidate and context at
  // TAX (E29 Q2, ADR-0041): the workload finds the facts and never represents the customer. A Guest has no session.
  if (actor === 'FIRST_HOP' && verifiedSubject.kind === 'PROFILE') {
    const admitted = yield* ports
      .isAdmitted({
        candidateDigest: digested.candidateDigest,
        contextRef: request.pricing.contextRef,
        principalId: verifiedSubject.principalId,
      })
      .pipe(Effect.catchTag('ReadHandlerUnavailable', () => Effect.undefined));
    if (admitted === undefined) {
      return {
        answer: { ...digested, retryable: true, source: 'TAX_STATE', status: 'UNAVAILABLE' },
        kind: 'ANSWER',
      };
    }
    if (!admitted) {
      return {
        answer: { candidateDigest: digested.candidateDigest, reason: 'ACTOR_MISMATCH', status: 'REJECTED' },
        kind: 'ANSWER',
      };
    }
  }
  if (pricing.current.terms.result.currencyCode !== TAX_CURRENCY) {
    return { answer: { ...digested, status: 'UNSUPPORTED' }, kind: 'ANSWER' };
  }
  // A Set has no tax category Catalog publishes and no supply meaning TAX is told: it is never taken for an ordinary sale.
  if (request.tax.purchase.purchaseDemandOccurrences.some((occurrence) => isSetOccurrence(occurrence))) {
    return { answer: { ...digested, fact: 'CATALOG_TAX_CLASSIFICATION', status: 'MISSING_FACT' }, kind: 'ANSWER' };
  }
  const placeRefusal = sellerPlaceRefusalOf(digested, ports.owners.sellerPlace);
  if (Option.isSome(placeRefusal)) {
    return { answer: placeRefusal.value, kind: 'ANSWER' };
  }
  // TAX's own clock is the Tax-Relevant Time of the preview: a caller cannot pick a past rate.
  const clock = yield* trustedNow.pipe(Effect.option);
  if (Option.isNone(clock)) {
    return {
      answer: { ...digested, retryable: true, source: 'TAX_STATE', status: 'UNAVAILABLE' },
      kind: 'ANSWER',
    };
  }
  const now = clock.value;
  const evaluationRequest = evaluationRequestOf(request, pricing.current, ports.owners, now);
  if (Option.isNone(evaluationRequest)) {
    return { answer: { ...digested, fact: 'REQUIRED_INPUT', status: 'MISSING_FACT' }, kind: 'ANSWER' };
  }
  // The buyer's declared VAT status is asked only of the verified Counterparty, never of a claimed one, at TAX's clock.
  const buyer = yield* buyerVatStatusOf(ports, pricing.current.subject, counterparty, now).pipe(Effect.option);
  if (Option.isNone(buyer)) {
    return {
      answer: { ...digested, retryable: true, source: 'TAX_STATE', status: 'UNAVAILABLE' },
      kind: 'ANSWER',
    };
  }
  const evaluated = yield* ports
    .evaluate(evaluationRequest.value, evaluationOriginOf(request))
    .pipe(Effect.catchTag('TaxGovernancePersistenceUnavailable', () => Effect.succeed(Option.none())));
  return Option.match(evaluated, {
    onNone: () => ({
      answer: { ...digested, retryable: true, source: 'TAX_STATE', status: 'UNAVAILABLE' } satisfies Answer,
      kind: 'ANSWER' as const,
    }),
    onSome: (evaluation) => ({
      answer: answerFromEvaluation(
        request,
        ports.owners,
        pricing.current,
        { evaluation, request: evaluationRequest.value },
        buyer.value,
      ),
      detail: { evaluation, pricing: pricing.current },
      kind: 'DECIDED' as const,
    }),
  });
});

export const taxPurchasePurposeMerchandise = Effect.fn('PurchasePurposeTax.issue')(function* issue<
  Pricing extends PricingCandidateView,
>(
  request: PurchasePurposeTaxCandidate<Pricing>,
  ports: PurchasePurposeTaxPorts<Pricing>,
): Effect.fn.Return<PurchasePurposeTaxResponse> {
  const decided = yield* evaluateVerified(request, ports, 'FIRST_HOP');
  return decided.answer;
});

export const verifyPurchasePurposeTax = Effect.fn('PurchasePurposeTax.verify')(function* verify<
  Pricing extends PricingCandidateView,
>(
  request: PurchasePurposeTaxCandidate<Pricing> & { readonly evidenceRef: string },
  ports: PurchasePurposeTaxPorts<Pricing>,
): Effect.fn.Return<PurchasePurposeTaxVerificationResponse> {
  const { evidenceRef, ...issuing } = request;
  const decided = yield* evaluateVerified(issuing, ports, 'VERIFIER');
  const { answer } = decided;
  if (answer.status !== 'TAXED') {
    return answer;
  }
  return answer.evidenceRef === evidenceRef
    ? { ...answer, status: 'CURRENT' }
    : {
        candidateDigest: answer.candidateDigest,
        currentEvidenceRef: answer.evidenceRef,
        pricingTermsRef: answer.pricingTermsRef,
        status: 'STALE',
      };
});

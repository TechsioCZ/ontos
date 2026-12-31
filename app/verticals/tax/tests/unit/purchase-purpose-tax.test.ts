import { ReadHandlerUnavailable } from '@app/core-runtime';
import { PurchasePurposePricingVerificationResponseSchema } from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import type { PurchasePurposePricingVerificationResponse } from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import type { OperationalScope } from '@app/core-runtime';
import { DateTime, Effect, Match, Option, Record, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { ApplicableTaxRuleSetResponseSchema } from '../../shared/apis/applicable-tax-rule-set.ts';
import { guestPurchaseRefOf } from '@app/tax-contracts/domain/guest-purchase-binding';
import { PurchasePurposeTaxInputSchema } from '@app/tax-contracts/domain/purchase-purpose-tax-contracts';
import type { PurchasePurposeTaxResponse } from '@app/tax-contracts/domain/purchase-purpose-tax-contracts';
import type { TaxPurchaserSchema } from '@app/tax-contracts/domain/tax-kernel/purchase-binding';
import { SellerVatRegimeAtInstantResponseContractSchema } from '@app/tax-contracts/domain/seller-vat-regime-contracts';
import { taxEvaluationIsOwnerVerified } from '@app/tax-contracts/domain/tax-evaluation-contracts';
import { buyerVatStatusAt } from '../../src/domain/buyer-vat-status-timeline.ts';
import type { BuyerVatStatusAt, BuyerVatStatusRevision } from '../../src/domain/buyer-vat-status-timeline.ts';
import { PricingTermsVerifierUnavailable } from '../../src/integrations/pricing-terms-verifier.ts';
import type {
  PricingCandidateView,
  PurchasePurposeTaxOwnerFacts,
  PurchasePurposeTaxPorts,
  PurchasePurposeTaxTrustedScope,
} from '../../src/services/purchase-purpose-tax.service.ts';
import {
  isVerifiedZero,
  taxPurchasePurposeMerchandise,
  verifyPurchasePurposeTax,
} from '../../src/services/purchase-purpose-tax.service.ts';
import { taxEvaluationFromReads } from '../../src/services/tax-evaluation.service.ts';
import type { TaxEvaluationReads } from '../../src/services/tax-evaluation.service.ts';
import { REDUCED_CODE, STANDARD_CODE } from './tax-evaluation-fixtures.ts';
import { purchaseBindingInput } from './tax-domain-fixtures.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const candidateDigest = 'a'.repeat(64);
const termsRef = `pricing:terms:${'b'.repeat(64)}`;
const guestSessionRef = 'ccc:guest-session:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const scope: OperationalScope = {
  authContextRef: 'better-auth-session:tax-purchase-purpose-test',
  authMethod: 'session',
  correlationId: 'tax-purchase-purpose-test',
  legalEntityId: 'selling-legal-entity-1',
  principalId: 'principal-1',
  tenantId: 'tenant-1',
};

const RegimeSchema = Schema.Literals(['VAT_PAYER', 'NON_PAYER', 'NOT_DECLARED']);
type Regime = typeof RegimeSchema.Type;

const readsFor = (regime: Regime, ratePercent = '21'): TaxEvaluationReads => ({
  declarations: {
    atInstant: ({ instant }) =>
      Schema.decodeEffect(SellerVatRegimeAtInstantResponseContractSchema)({
        completeness: { rowCount: regime === 'NOT_DECLARED' ? 0 : 1, setFingerprint: '1'.repeat(64) },
        headRevision: regime === 'NOT_DECLARED' ? 0 : 1,
        instant: DateTime.formatIso(instant),
        selection:
          regime === 'NOT_DECLARED'
            ? { _tag: 'NOT_DECLARED' }
            : {
                _tag: 'DECLARED',
                declarationRevisionRef: { revision: 1 },
                effectiveFrom: '2026-01-01T00:00:00.000Z',
                effectiveFromOrigin: 'DECLARED',
                provenance: 'MERCHANT_DECLARED',
                regime,
              },
      }).pipe(Effect.orDie, Effect.asSome),
  },
  governed: {
    applicableTaxRuleSet: ({ taxClassificationCode, taxRelevantTime }) =>
      Schema.decodeEffect(ApplicableTaxRuleSetResponseSchema)({
        applicable: [
          {
            compositionKind: 'EXCLUSIVE',
            effectiveFrom: '2026-01-01T00:00:00.000Z',
            effectiveTo: null,
            endedEffectiveTo: null,
            ratePercent,
            revisionNumber: 1,
            semanticFingerprint: '2'.repeat(64),
            taxRuleRef: {
              moduleId: 'commerce.tax',
              resourceId: 'f3206d38-7aae-4336-925c-e4c096f8acd3',
              resourceType: 'commerce.tax.tax-rule',
              tenantId: '659d106a-38dc-4552-a82d-2054d53151c6',
            },
            taxRuleRevisionRef: {
              moduleId: 'commerce.tax',
              resourceId: 'f89c5342-e6b2-46c3-8744-bc5048c7f9d9',
              resourceType: 'commerce.tax.tax-rule-revision',
              tenantId: '659d106a-38dc-4552-a82d-2054d53151c6',
            },
            treatmentCategory: 'TAXABLE',
          },
        ],
        completeness: {
          predicate: { jurisdiction: 'CZ_DOMESTIC', taxClassificationCode },
          predicateFingerprint: '3'.repeat(64),
          rowCount: 1,
          setFingerprint: '4'.repeat(64),
        },
        excludedByCorrection: [],
        outcome: 'SELECTED',
        taxRelevantTime: DateTime.formatIso(taxRelevantTime),
      }).pipe(Effect.orDie),
  },
});

const tenantRefId = '659d106a-38dc-4552-a82d-2054d53151c6';
const counterpartyResourceId = 'counterparty-1';
const retailProfileId = 'retail-1';
const retailSubject: PricingCandidateView['subject'] = {
  authorizationSubject: { kind: 'RETAIL' },
  kind: 'PROFILE',
  profileRef: {
    moduleId: 'commerce.customer-context',
    resourceId: retailProfileId,
    resourceType: 'commerce.customer-context.retail-customer-profile',
    tenantId: tenantRefId,
  },
};
const counterpartyViewSubject: PricingCandidateView['subject'] = {
  authorizationSubject: {
    counterpartyRef: {
      moduleId: 'party.registry',
      resourceId: counterpartyResourceId,
      resourceType: 'party.registry.counterparty',
      tenantId: tenantRefId,
    },
    kind: 'COUNTERPARTY',
  },
  kind: 'PROFILE',
  profileRef: {
    moduleId: 'commerce.customer-context',
    resourceId: 'profile-9',
    resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
    tenantId: tenantRefId,
  },
};
const guestViewSubject: PricingCandidateView['subject'] = {
  guestEvidenceRef: 'ccc:guest-evidence:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  guestSessionRef,
  kind: 'GUEST',
};

const storefrontId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const principalOfProfile = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const pricingView = (
  occurrenceId = 'o1',
  subject: PricingCandidateView['subject'] = guestViewSubject,
  pricedSelection: Partial<PricingCandidateView['decision']['lines'][number]['catalog']['selection']> = {},
): PricingCandidateView => ({
  candidateDigest,
  contextRef: `ccc:purchase:${'x'.repeat(60)}`,
  decision: {
    commercialScope: { sellingLegalEntityId: 'selling-legal-entity-1' },
    currencyCode: 'CZK',
    lines: [
      {
        catalog: {
          quantity: { resulting: '1' },
          selection: {
            productRef: { resourceId: 'product-1' },
            variantRef: { resourceId: 'variant-1' },
            ...pricedSelection,
          },
          unitRef: { resourceId: 'piece' },
        },
        occurrenceId,
      },
    ],
    tenantId: 'tenant-1',
  },
  scope: { storefrontId },
  subject,
  termsRef,
});

/** Fields a caller may still send; the contract has none for them and drops each on decode. */
interface ExtraCallerFields {
  readonly buyerVatStatus?: string;
  readonly catalog?: readonly object[];
  readonly eligibility?: object;
  readonly places?: object;
  readonly taxRelevantTime?: string;
}

interface TaxInputOptions {
  /** The verified Counterparty as the purchaser; the same as `purchaser: 'COUNTERPARTY'`. */
  readonly counterparty?: boolean;
  /** What a caller may still send besides what the contract states: it decides nothing and is dropped on decode. */
  readonly extra?: ExtraCallerFields;
  /** Who the purchase is bound to; a Guest by default, as the default Pricing subject is. */
  readonly purchaser?: 'COUNTERPARTY' | 'GUEST' | 'RETAIL';
  readonly selection?: Partial<
    ReturnType<typeof purchaseBindingInput>['purchaseDemandOccurrences'][number]['catalogSelection']
  >;
  readonly shipping?: object;
  readonly shippingSourceRef?: object;
}

/** TAX's reference of the default Guest's purchase, derived from the verified session as every caller derives it. */
const guestPurchaser = (
  session = guestSessionRef,
  tenantId = 'tenant-1',
  sellingLegalEntityRef = 'selling-legal-entity-1',
) =>
  guestPurchaseRefOf({ guestSessionRef: session, sellingLegalEntityRef, tenantId }).pipe(
    Effect.orDie,
    Effect.map((guestPurchaseRef) => ({ _tag: 'GUEST' as const, guestPurchaseRef })),
  );

const purchaserOf = (options: TaxInputOptions) => {
  const kind = options.counterparty === true ? 'COUNTERPARTY' : (options.purchaser ?? 'GUEST');
  return Match.value(kind).pipe(
    Match.when('COUNTERPARTY', () =>
      Effect.succeed({ _tag: 'COUNTERPARTY' as const, counterpartyRef: counterpartyResourceId }),
    ),
    Match.when('RETAIL', () =>
      Effect.succeed({ _tag: 'RETAIL_CUSTOMER' as const, purchasingSubjectRef: retailProfileId }),
    ),
    Match.when('GUEST', () => guestPurchaser()),
    Match.exhaustive,
  );
};

const taxInput = (options: TaxInputOptions) => {
  const base = purchaseBindingInput(['o1'], {
    pricingResultRef: { pricingResultId: termsRef, revision: 1 },
    purchaseCandidateRef: candidateDigest,
  });
  const withSelection =
    options.selection === undefined
      ? base
      : {
          ...base,
          purchaseDemandOccurrences: base.purchaseDemandOccurrences.map((occurrence) => ({
            ...occurrence,
            catalogSelection: { ...occurrence.catalogSelection, ...options.selection },
          })),
        };
  return purchaserOf(options).pipe(
    Effect.flatMap((purchasingSubject) =>
      Schema.decodeUnknownEffect(PurchasePurposeTaxInputSchema)({
        ...options.extra,
        decompositionNeed: 'PER_TAXABLE_SUPPLY_UNIT',
        purchase: {
          ...withSelection,
          purchasingSubject,
          ...Record.getSomes({ shippingSourceRef: Option.fromUndefinedOr(options.shippingSourceRef) }),
        },
        ...Record.getSomes({ shipping: Option.fromUndefinedOr(options.shipping) }),
      }),
    ),
  );
};

/** What Catalog states for the one selection of the purchase, and Core for the seller. */
const OWNER_CATALOG_KEY = 'product-1|variant-1|';
const statedCategory = (category: string) =>
  ({ _tag: 'STATED', category, factRef: 'o1:tax-category', factRevisionRef: 'r1' }) as const;
const resolvedPlace = (countryCode = 'CZ') =>
  ({ _tag: 'RESOLVED', countryCode, evidenceRef: 'core.identity:legal-entity:selling-legal-entity-1@r1' }) as const;
const ownersOf = (
  options: {
    readonly catalog?: PurchasePurposeTaxOwnerFacts['catalog'];
    readonly sellerPlace?: PurchasePurposeTaxOwnerFacts['sellerPlace'];
  } = {},
): PurchasePurposeTaxOwnerFacts => ({
  catalog: options.catalog ?? new Map([[OWNER_CATALOG_KEY, statedCategory(STANDARD_CODE)]]),
  sellerPlace: options.sellerPlace ?? resolvedPlace(),
});

const profileSubject = {
  kind: 'PROFILE',
  principalId: principalOfProfile,
  subjectResourceId: counterpartyResourceId,
} as const;
const retailVerifiedSubject = {
  kind: 'PROFILE',
  principalId: principalOfProfile,
  subjectResourceId: retailProfileId,
} as const;
const guestSubject = { guestSessionRef, kind: 'GUEST' } as const;

const currentPricing = (
  amount: string,
  subject:
    | { readonly guestSessionRef: string; readonly kind: 'GUEST' }
    | { readonly kind: 'PROFILE'; readonly principalId: string; readonly subjectResourceId: string } = guestSubject,
  currencyCode = 'CZK',
) =>
  Schema.decodeUnknownEffect(PurchasePurposePricingVerificationResponseSchema)({
    candidateDigest,
    evaluatedAt: '2026-10-08T10:00:01.000Z',
    operation: 'PREPARE',
    purpose: 'PURCHASE',
    status: 'CURRENT',
    subject,
    terms: {
      authority: { kind: 'ORDINARY_CURRENT' },
      contributions: [{ amount: { amount, currencyCode }, contributionFamily: 'BASE_PRICE', occurrenceId: 'o1' }],
      materialSnapshotId: termsRef,
      promotion: { kind: 'PROMOTION_NOT_ASKED' },
      result: {
        candidateRef: 'private-candidate:1958',
        currencyCode,
        lines: [{ occurrenceId: 'o1', publishedLineValue: { amount, currencyCode } }],
        monetaryBoundary: 'PRE_TAX',
        pricingNetCommercialTotal: { amount, currencyCode },
      },
      termsRef,
    },
    validUntil: '2026-10-08T10:04:00.000Z',
  }).pipe(Effect.orDie);

const guestWorkload: PurchasePurposeTaxTrustedScope = {
  legalEntityId: 'selling-legal-entity-1',
  principalId: 'principal-1',
  storefrontId,
  storefrontWorkload: true,
  tenantId: 'tenant-1',
};
/** A signed-in customer's request as the Storefront workload receives it: the holder is the verified subject (E29 D2). */
const signedInWorkload: PurchasePurposeTaxTrustedScope = guestWorkload;
/** The customer's own session: never the first hop. */
const customerSession: PurchasePurposeTaxTrustedScope = {
  ...guestWorkload,
  principalId: principalOfProfile,
  storefrontWorkload: false,
};

const portsFor = (
  regime: Regime,
  pricing: PricingOutcome,
  options: {
    /** Collects every admission the first hop asked for. */
    readonly admissionAsked?: { candidateDigest: string; contextRef: string; principalId: string }[];
    /** What the customer's own admission answers; every signed-in customer was admitted by default. */
    readonly admitted?: (key: {
      readonly candidateDigest: string;
      readonly contextRef: string;
      readonly principalId: string;
    }) => boolean;
    /** Collects every Counterparty reference the preview asked TAX's own declarations about. */
    readonly buyerAsked?: string[];
    /** The declared VAT status TAX holds per Counterparty reference; absent means nothing declared (D-D). */
    readonly buyers?: Readonly<Record<string, BuyerVatStatusAt>>;
    readonly owners?: PurchasePurposeTaxOwnerFacts;
    readonly ratePercent?: string;
    readonly trusted?: PurchasePurposeTaxTrustedScope;
  } = {},
): PurchasePurposeTaxPorts<PricingCandidateView> => ({
  buyerVatStatus: (counterpartyRef) => {
    options.buyerAsked?.push(counterpartyRef);
    return Effect.succeed(options.buyers?.[counterpartyRef] ?? { reason: 'NOT_DECLARED', state: 'MISSING' });
  },
  evaluate: taxEvaluationFromReads(readsFor(regime, options.ratePercent), scope).evaluate,
  isAdmitted: (key) => {
    options.admissionAsked?.push(key);
    return Effect.succeed(options.admitted?.(key) ?? true);
  },
  owners: options.owners ?? ownersOf(),
  trusted: options.trusted ?? guestWorkload,
  verifyPricing: () => pricing,
});

type PricingOutcome = Effect.Effect<PurchasePurposePricingVerificationResponse, PricingTermsVerifierUnavailable>;

const unreachable: PricingOutcome = Effect.fail(new PricingTermsVerifierUnavailable({ reason: 'OWNER_UNAVAILABLE' }));

const taxedOrDie = (answer: PurchasePurposeTaxResponse) =>
  answer.status === 'TAXED' ? Effect.succeed(answer) : Effect.die(`Expected a Tax answer, got ${answer.status}`);

const modeOf = (
  regime: Regime,
  subject: PricingCandidateView['subject'],
  pricing: PurchasePurposePricingVerificationResponse,
  options: TaxInputOptions,
  trusted: PurchasePurposeTaxTrustedScope,
  portOptions: Parameters<typeof portsFor>[2] = {},
) =>
  taxInput(options).pipe(
    Effect.flatMap((tax) =>
      taxPurchasePurposeMerchandise(
        { pricing: pricingView('o1', subject), tax },
        portsFor(regime, Effect.succeed(pricing), { ...portOptions, trusted }),
      ),
    ),
  );

const taxOf = (answer: PurchasePurposeTaxResponse) =>
  answer.status === 'TAXED' ? Effect.succeed(answer.tax) : Effect.die('Expected a Tax answer');

const atTaxTime = DateTime.makeUnsafe('2026-10-13T12:00:00.000Z').pipe(DateTime.toEpochMillis, TestClock.setTime);

const decideFor = (
  regime: Regime,
  options: {
    readonly input?: TaxInputOptions;
    readonly owners?: PurchasePurposeTaxOwnerFacts;
    readonly pricedSelection?: Parameters<typeof pricingView>[2];
  } = {},
) =>
  Effect.gen(function* decided() {
    yield* atTaxTime;
    const tax = yield* taxInput(options.input ?? {});
    const pricing = yield* currentPricing('1000');
    return yield* taxPurchasePurposeMerchandise(
      { pricing: pricingView('o1', guestViewSubject, options.pricedSelection), tax },
      portsFor(regime, Effect.succeed(pricing), options.owners === undefined ? {} : { owners: options.owners }),
    );
  });

const decideAs = (
  subject: typeof retailSubject | typeof guestViewSubject,
  verified: Effect.Effect<PurchasePurposePricingVerificationResponse>,
  portOptions: Parameters<typeof portsFor>[2],
) =>
  Effect.gen(function* decided() {
    yield* atTaxTime;
    const tax = yield* taxInput({ purchaser: subject.kind === 'GUEST' ? 'GUEST' : 'RETAIL' });
    const pricing = yield* verified;
    return yield* taxPurchasePurposeMerchandise(
      { pricing: pricingView('o1', subject), tax },
      portsFor('VAT_PAYER', Effect.succeed(pricing), { ...portOptions, trusted: signedInWorkload }),
    );
  });

describe('TAX decides for a signed-in customer only for the customer own admission (E29 Q2)', () => {
  it.effect('asks for the admission of the verified holder, candidate and context, and decides when it exists', () =>
    Effect.gen(function* admitted() {
      const asked: { candidateDigest: string; contextRef: string; principalId: string }[] = [];
      const answer = yield* decideAs(retailSubject, currentPricing('1000', retailVerifiedSubject), {
        admissionAsked: asked,
      });
      expect(answer).toMatchObject({ status: 'TAXED' });
      // The Principal is the verified holder's, never the workload's own and never one the request names.
      expect(asked).toStrictEqual([
        { candidateDigest, contextRef: pricingView().contextRef, principalId: principalOfProfile },
      ]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('refuses a customer without an admission, and one admitted for another customer, before any Tax', () =>
    Effect.gen(function* missing() {
      for (const admitted of [
        () => false,
        ({ principalId }: { readonly principalId: string }) => principalId !== principalOfProfile,
      ]) {
        expect(
          yield* decideAs(retailSubject, currentPricing('1000', retailVerifiedSubject), { admitted }),
        ).toMatchObject({ reason: 'ACTOR_MISMATCH', status: 'REJECTED' });
      }
    }),
  );

  it.effect('states an unavailable TAX state when the admission cannot be read, and asks nothing for a Guest', () =>
    Effect.gen(function* unreadable() {
      yield* atTaxTime;
      const tax = yield* taxInput({ purchaser: 'RETAIL' });
      const pricing = yield* currentPricing('1000', retailVerifiedSubject);
      const failing = {
        ...portsFor('VAT_PAYER', Effect.succeed(pricing), { trusted: signedInWorkload }),
        isAdmitted: () =>
          Effect.fail(
            new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'The admission cannot be read' }),
          ),
      };
      expect(
        yield* taxPurchasePurposeMerchandise({ pricing: pricingView('o1', retailSubject), tax }, failing),
      ).toMatchObject({ source: 'TAX_STATE', status: 'UNAVAILABLE' });
      const asked: { candidateDigest: string; contextRef: string; principalId: string }[] = [];
      expect(
        yield* decideAs(guestViewSubject, currentPricing('1000'), { admissionAsked: asked, admitted: () => false }),
      ).toMatchObject({ status: 'TAXED' });
      expect(asked).toStrictEqual([]);
    }).pipe(withStandInDatabaseClock),
  );
});

describe('TAX purchase-purpose merchandise Tax (#1958, #892)', () => {
  it.effect(
    'decides Tax on the published lines Pricing verified, for the exact purchase, and states its evidence',
    () =>
      Effect.gen(function* taxed() {
        yield* atTaxTime;
        const tax = yield* taxInput({});
        const pricing = yield* currentPricing('1000');
        const answer = yield* taxPurchasePurposeMerchandise(
          { pricing: pricingView(), tax },
          portsFor('VAT_PAYER', Effect.succeed(pricing)),
        );
        expect(answer).toMatchObject({
          candidateDigest,
          displayMode: 'GROSS',
          evidenceOrigins: {
            catalog: 'OWNER_VERIFIED',
            eligibility: 'OWNER_VERIFIED',
            pricing: 'OWNER_VERIFIED',
            sellerPlace: 'OWNER_VERIFIED',
          },
          pricingTermsRef: termsRef,
          status: 'TAXED',
          subject: { guestSessionRef, kind: 'GUEST' },
          tax: { _tag: 'TAX_AMOUNT', purchaseTaxTotal: { amount: '210.00', currency: 'CZK' } },
          verifiedForReadiness: true,
          verifiedZero: false,
        });
        expect(answer.status === 'TAXED' ? answer.evidenceRef : '').toMatch(/^tax:merchandise:[0-9a-f]{64}$/u);
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('takes no amount from the caller: another published line means another Tax', () =>
    Effect.gen(function* amounts() {
      yield* atTaxTime;
      const tax = yield* taxInput({});
      const at = (amount: string) =>
        currentPricing(amount).pipe(
          Effect.flatMap((pricing) =>
            taxPurchasePurposeMerchandise(
              { pricing: pricingView(), tax },
              portsFor('VAT_PAYER', Effect.succeed(pricing)),
            ),
          ),
        );
      const first = yield* at('1000');
      const second = yield* at('500');
      expect(first).toMatchObject({ tax: { purchaseTaxTotal: { amount: '210.00' } } });
      expect(second).toMatchObject({ tax: { purchaseTaxTotal: { amount: '105.00' } } });
      expect(first.status === 'TAXED' && second.status === 'TAXED' && first.evidenceRef !== second.evidenceRef).toBe(
        true,
      );
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('never decides without Pricing: stale, not priced, refused and unreachable are four non-Tax answers', () =>
    Effect.gen(function* pricingNotCurrent() {
      yield* atTaxTime;
      const tax = yield* taxInput({});
      const stale = yield* Schema.decodeUnknownEffect(PurchasePurposePricingVerificationResponseSchema)({
        candidateDigest,
        currentTermsRef: `pricing:terms:${'c'.repeat(64)}`,
        status: 'STALE',
      }).pipe(Effect.orDie);
      const notPriced = yield* Schema.decodeUnknownEffect(PurchasePurposePricingVerificationResponseSchema)({
        candidateDigest,
        outcome: 'NO_APPLICABLE_PRICE',
        retryable: false,
        status: 'NOT_PRICED',
      }).pipe(Effect.orDie);
      const refused = yield* Schema.decodeUnknownEffect(PurchasePurposePricingVerificationResponseSchema)({
        candidateDigest,
        reason: 'CONTEXT_MISMATCH',
        status: 'REJECTED',
      }).pipe(Effect.orDie);
      const ask = (pricing: PricingOutcome) =>
        taxPurchasePurposeMerchandise({ pricing: pricingView(), tax }, portsFor('VAT_PAYER', pricing));
      expect(yield* ask(Effect.succeed(stale))).toMatchObject({ reason: 'STALE', status: 'PRICING_NOT_CURRENT' });
      expect(yield* ask(Effect.succeed(notPriced))).toMatchObject({
        reason: 'NOT_PRICED',
        status: 'PRICING_NOT_CURRENT',
      });
      expect(yield* ask(Effect.succeed(refused))).toMatchObject({ reason: 'REFUSED', status: 'PRICING_NOT_CURRENT' });
      expect(yield* ask(unreachable)).toMatchObject({
        retryable: true,
        source: 'PRICING',
        status: 'UNAVAILABLE',
      });
    }),
  );

  it.effect('refuses a purchase that is not the candidate Pricing priced', () =>
    Effect.gen(function* notBound() {
      yield* atTaxTime;
      const tax = yield* taxInput({});
      const pricing = yield* currentPricing('1000');
      const answer = yield* taxPurchasePurposeMerchandise(
        { pricing: pricingView('o9'), tax },
        portsFor('VAT_PAYER', Effect.succeed(pricing)),
      );
      expect(answer).toStrictEqual({
        candidateDigest,
        reason: 'REQUEST_NOT_BOUND_TO_ONE_PURCHASE',
        status: 'REJECTED',
      });
    }),
  );

  it.effect('takes the display mode from the verified subject, never from what the caller says about the buyer', () =>
    Effect.gen(function* modes() {
      yield* atTaxTime;
      const guest = yield* currentPricing('1000');
      const retail = yield* currentPricing('1000', retailVerifiedSubject);
      const counterparty = yield* currentPricing('1000', profileSubject);
      // A Guest and a Retail customer are shown GROSS by a VAT-payer seller, whatever the caller claims of the buyer.
      const claim = { extra: { buyerVatStatus: 'VAT_PAYER' } } as const;
      expect(yield* modeOf('VAT_PAYER', guestViewSubject, guest, claim, guestWorkload)).toMatchObject({
        displayMode: 'GROSS',
        status: 'TAXED',
      });
      expect(
        yield* modeOf('VAT_PAYER', retailSubject, retail, { ...claim, purchaser: 'RETAIL' }, signedInWorkload),
      ).toMatchObject({
        displayMode: 'GROSS',
        status: 'TAXED',
      });
      // A verified Counterparty has a VAT status no owner states to TAX (D-D): a claim decides nothing, in either direction.
      for (const buyerVatStatus of ['VAT_PAYER', 'NOT_VAT_PAYER', 'NOT_ESTABLISHED'] as const) {
        expect(
          yield* modeOf(
            'VAT_PAYER',
            counterpartyViewSubject,
            counterparty,
            { counterparty: true, extra: { buyerVatStatus } },
            signedInWorkload,
          ),
        ).toMatchObject({ fact: 'BUYER_VAT_STATUS', status: 'MISSING_FACT' });
      }
      expect(
        yield* modeOf('NON_PAYER', counterpartyViewSubject, counterparty, { counterparty: true }, signedInWorkload),
      ).toMatchObject({
        displayMode: 'NO_TAX_ADDED',
        status: 'TAXED',
        tax: { _tag: 'SELLER_NOT_VAT_PAYER' },
        verifiedZero: false,
      });
      expect(yield* modeOf('NOT_DECLARED', guestViewSubject, guest, {}, guestWorkload)).toMatchObject({
        fact: 'SELLER_VAT_REGIME',
        status: 'MISSING_FACT',
      });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect(
    "shows a Counterparty buyer of a VAT-payer seller NET or GROSS from TAX's own declaration of that Counterparty",
    () =>
      Effect.gen(function* declaredBuyer() {
        yield* atTaxTime;
        const counterparty = yield* currentPricing('1000', profileSubject);
        const ask = (buyers: Readonly<Record<string, BuyerVatStatusAt>>, buyerAsked?: string[]) =>
          modeOf(
            'VAT_PAYER',
            counterpartyViewSubject,
            counterparty,
            { counterparty: true },
            signedInWorkload,
            buyerAsked === undefined ? { buyers } : { buyerAsked, buyers },
          );
        const asked: string[] = [];
        expect(
          yield* ask({ [counterpartyResourceId]: { revision: 2, state: 'DECLARED', status: 'VAT_PAYER' } }, asked),
        ).toMatchObject({ displayMode: 'NET', status: 'TAXED' });
        // The question names the Counterparty the verified Pricing subject names, never one the purchase claims.
        expect(asked).toStrictEqual([counterpartyResourceId]);
        expect(
          yield* ask({ [counterpartyResourceId]: { revision: 1, state: 'DECLARED', status: 'NON_PAYER' } }),
        ).toMatchObject({ displayMode: 'GROSS', status: 'TAXED' });
        // Another Counterparty's declaration is not this buyer's.
        expect(yield* ask({ 'counterparty-2': { revision: 1, state: 'DECLARED', status: 'VAT_PAYER' } })).toMatchObject(
          {
            fact: 'BUYER_VAT_STATUS',
            status: 'MISSING_FACT',
          },
        );
        // Not declared, withdrawn, expired, not yet valid and conflicting are all a missing fact, never a guess.
        for (const reason of ['NOT_DECLARED', 'WITHDRAWN', 'EXPIRED', 'NOT_YET_VALID', 'CONFLICTING'] as const) {
          expect(yield* ask({ [counterpartyResourceId]: { reason, state: 'MISSING' } })).toMatchObject({
            fact: 'BUYER_VAT_STATUS',
            status: 'MISSING_FACT',
          });
        }
        // The NET and the GROSS answers are two different evidence references: a revised declaration is not the same terms.
        const net = yield* ask({ [counterpartyResourceId]: { revision: 1, state: 'DECLARED', status: 'VAT_PAYER' } });
        const gross = yield* ask({ [counterpartyResourceId]: { revision: 2, state: 'DECLARED', status: 'NON_PAYER' } });
        expect(net.status === 'TAXED' && gross.status === 'TAXED' && net.evidenceRef !== gross.evidenceRef).toBe(true);
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('stops issuing and verifying B2B terms at handover until the buyer has an effective ERP status', () =>
    Effect.gen(function* handover() {
      const since = DateTime.makeUnsafe('2026-10-08T10:01:00.000Z');
      const cutover = DateTime.toEpochMillis(since);
      const handovers = [{ since, source: 'ERP_VIA_SYMMY' }] as const;
      const before = DateTime.makeUnsafe(cutover - 1);
      const revisions: BuyerVatStatusRevision[] = [
        {
          kind: 'DECLARED',
          recordedAt: before,
          revision: 1,
          source: 'ONTOS_MANUAL',
          status: 'VAT_PAYER',
          validFrom: before,
          validTo: DateTime.add(since, { days: 1 }),
        },
      ];
      const request = {
        pricing: pricingView('o1', counterpartyViewSubject),
        tax: yield* taxInput({ counterparty: true }),
      };
      const ports: PurchasePurposeTaxPorts<PricingCandidateView> = {
        ...portsFor('VAT_PAYER', currentPricing('1000', profileSubject)),
        buyerVatStatus: (ref, instant) => {
          expect(ref).toBe(counterpartyResourceId);
          return Effect.succeed(buyerVatStatusAt(revisions, instant, handovers));
        },
      };
      yield* TestClock.setTime(cutover - 1);
      const manual = yield* taxedOrDie(yield* taxPurchasePurposeMerchandise(request, ports));
      expect(manual.displayMode).toBe('NET');
      const held = { ...request, evidenceRef: manual.evidenceRef };
      expect(yield* verifyPurchasePurposeTax(held, ports)).toMatchObject({ status: 'CURRENT' });

      yield* TestClock.setTime(cutover);
      const missing = { fact: 'BUYER_VAT_STATUS', status: 'MISSING_FACT' };
      expect(yield* taxPurchasePurposeMerchandise(request, ports)).toMatchObject(missing);
      expect(yield* verifyPurchasePurposeTax(held, ports)).toMatchObject(missing);

      yield* TestClock.setTime(cutover + 2);
      expect(yield* taxPurchasePurposeMerchandise(request, ports)).toMatchObject(missing);
      revisions.push({
        kind: 'DECLARED',
        recordedAt: DateTime.makeUnsafe(cutover + 2),
        revision: 2,
        source: 'ERP_VIA_SYMMY',
        status: 'NON_PAYER',
        validFrom: DateTime.makeUnsafe(cutover + 1),
        validTo: DateTime.add(since, { days: 1 }),
      });
      const erp = yield* taxedOrDie(yield* taxPurchasePurposeMerchandise(request, ports));
      expect(erp.displayMode).toBe('GROSS');
      expect(yield* verifyPurchasePurposeTax(held, ports)).toMatchObject({
        currentEvidenceRef: erp.evidenceRef,
        status: 'STALE',
      });
      expect(yield* verifyPurchasePurposeTax({ ...request, evidenceRef: erp.evidenceRef }, ports)).toMatchObject({
        status: 'CURRENT',
      });
      expect(buyerVatStatusAt(revisions, before, handovers)).toEqual({
        revision: 1,
        state: 'DECLARED',
        status: 'VAT_PAYER',
      });
      expect(buyerVatStatusAt(revisions, since, handovers)).toEqual({
        reason: 'NOT_DELIVERED_BY_SOURCE',
        state: 'MISSING',
      });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect(
    'does not ask the declarations about a Guest or a Retail customer, and ignores a declaration for a non-payer seller',
    () =>
      Effect.gen(function* notAsked() {
        yield* atTaxTime;
        const guest = yield* currentPricing('1000');
        const counterparty = yield* currentPricing('1000', profileSubject);
        const asked: string[] = [];
        const declared = { [counterpartyResourceId]: { revision: 1, state: 'DECLARED', status: 'VAT_PAYER' } } as const;
        expect(
          yield* modeOf('VAT_PAYER', guestViewSubject, guest, {}, guestWorkload, {
            buyerAsked: asked,
            buyers: declared,
          }),
        ).toMatchObject({
          displayMode: 'GROSS',
        });
        expect(asked).toStrictEqual([]);
        expect(
          yield* modeOf('NON_PAYER', counterpartyViewSubject, counterparty, { counterparty: true }, signedInWorkload, {
            buyers: declared,
          }),
        ).toMatchObject({ displayMode: 'NO_TAX_ADDED', status: 'TAXED' });
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('refuses a buyer kind the caller claims and the verified subject is not', () =>
    Effect.gen(function* claimed() {
      yield* atTaxTime;
      const guest = yield* currentPricing('1000');
      const retail = yield* currentPricing('1000', retailVerifiedSubject);
      const notBound = { candidateDigest, reason: 'REQUEST_NOT_BOUND_TO_ONE_PURCHASE', status: 'REJECTED' };
      // The purchase calls the Guest a Counterparty.
      expect(
        yield* taxPurchasePurposeMerchandise(
          { pricing: pricingView(), tax: yield* taxInput({ counterparty: true }) },
          portsFor('VAT_PAYER', Effect.succeed(guest)),
        ),
      ).toStrictEqual(notBound);
      // A Retail customer verified, the Pricing subject names a Counterparty.
      expect(
        yield* taxPurchasePurposeMerchandise(
          { pricing: pricingView('o1', counterpartyViewSubject), tax: yield* taxInput({ counterparty: true }) },
          portsFor('VAT_PAYER', Effect.succeed(retail), { trusted: signedInWorkload }),
        ),
      ).toStrictEqual(notBound);
      // The purchase names a Counterparty other than the verified one.
      const other = yield* currentPricing('1000', { ...profileSubject, subjectResourceId: 'counterparty-2' });
      expect(
        yield* taxPurchasePurposeMerchandise(
          { pricing: pricingView('o1', counterpartyViewSubject), tax: yield* taxInput({ counterparty: true }) },
          portsFor('VAT_PAYER', Effect.succeed(other), { trusted: signedInWorkload }),
        ),
      ).toStrictEqual(notBound);
    }),
  );

  it.effect(
    'binds the first hop to the Storefront workload: the holder is the verified subject, never the receiving Principal',
    () =>
      Effect.gen(function* actors() {
        yield* atTaxTime;
        const tax = yield* taxInput({ purchaser: 'RETAIL' });
        const guest = yield* currentPricing('1000');
        const retail = yield* currentPricing('1000', retailVerifiedSubject);
        const mismatch = { candidateDigest, reason: 'ACTOR_MISMATCH', status: 'REJECTED' };
        // A customer's own session cannot ask for the Tax of a Profile, even its own: only the Storefront workload speaks for
        // a customer, and Pricing is not asked.
        expect(
          yield* taxPurchasePurposeMerchandise(
            { pricing: pricingView('o1', retailSubject), tax },
            portsFor('VAT_PAYER', Effect.succeed(retail), { trusted: customerSession }),
          ),
        ).toStrictEqual(mismatch);
        // A customer session cannot ask for the Tax of a Guest: only the Storefront workload speaks for a Guest.
        expect(
          yield* taxPurchasePurposeMerchandise(
            { pricing: pricingView(), tax },
            portsFor('VAT_PAYER', Effect.succeed(guest), { trusted: customerSession }),
          ),
        ).toStrictEqual(mismatch);
        // The Storefront workload is given the Tax of the holder the verified terms name, whatever Principal it has itself.
        expect(
          yield* taxPurchasePurposeMerchandise(
            { pricing: pricingView('o1', retailSubject), tax },
            portsFor('VAT_PAYER', Effect.succeed(retail), { trusted: signedInWorkload }),
          ),
        ).toMatchObject({ status: 'TAXED', subject: retailVerifiedSubject });
        const issued = yield* taxedOrDie(
          yield* taxPurchasePurposeMerchandise(
            { pricing: pricingView('o1', retailSubject), tax },
            portsFor('VAT_PAYER', Effect.succeed(retail), { trusted: signedInWorkload }),
          ),
        );
        expect(
          yield* verifyPurchasePurposeTax(
            { evidenceRef: issued.evidenceRef, pricing: pricingView('o1', retailSubject), tax },
            portsFor('VAT_PAYER', Effect.succeed(retail), { trusted: guestWorkload }),
          ),
        ).toMatchObject({ status: 'CURRENT', subject: retailVerifiedSubject });
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('refuses a request outside the trusted Tenant, company or Storefront before asking Pricing', () =>
    Effect.gen(function* outside() {
      yield* atTaxTime;
      const tax = yield* taxInput({});
      const guest = yield* currentPricing('1000');
      let asked = 0;
      const counting: PricingOutcome = Effect.suspend(() => {
        asked += 1;
        return Effect.succeed(guest);
      });
      for (const trusted of [
        { ...guestWorkload, tenantId: 'tenant-2' },
        { ...guestWorkload, legalEntityId: 'seller-2' },
        { ...guestWorkload, storefrontId: 'dddddddd-dddd-4ddd-8ddd-dddddddddd00' },
      ]) {
        expect(
          yield* taxPurchasePurposeMerchandise(
            { pricing: pricingView(), tax },
            portsFor('VAT_PAYER', counting, { trusted }),
          ),
        ).toMatchObject({ reason: 'NOT_VISIBLE_IN_SCOPE', status: 'REJECTED' });
      }
      expect(asked).toBe(0);
    }),
  );

  it.effect(
    'passes the contributions Pricing states for each published line to its evaluation as breakdown evidence',
    () =>
      Effect.gen(function* breakdown() {
        yield* atTaxTime;
        const tax = yield* taxInput({});
        const pricing = yield* Schema.decodeUnknownEffect(PurchasePurposePricingVerificationResponseSchema)({
          ...(yield* currentPricing('1000')),
          terms: {
            ...(yield* currentPricing('1000').pipe(Effect.map((current) => ('terms' in current ? current.terms : {})))),
            contributions: [
              { amount: { amount: '1010', currencyCode: 'CZK' }, contributionFamily: 'BASE_PRICE', occurrenceId: 'o1' },
              {
                amount: { amount: '-10.50', currencyCode: 'CZK' },
                contributionFamily: 'PRICING_DISCOUNT',
                occurrenceId: 'o1',
              },
            ],
          },
        }).pipe(Effect.orDie);
        const seen: unknown[] = [];
        const owner: boolean[] = [];
        const ports = portsFor('VAT_PAYER', Effect.succeed(pricing));
        yield* taxPurchasePurposeMerchandise(
          { pricing: pricingView(), tax },
          {
            ...ports,
            evaluate: (request, origin) => {
              seen.push(request.pricing.publishedLines[0]?.breakdown);
              return ports.evaluate(request, origin).pipe(
                Effect.tap((evaluated) => {
                  // Every foreign fact of this evaluation was verified or fetched by TAX itself.
                  owner.push(Option.exists(evaluated, taxEvaluationIsOwnerVerified));
                  return Effect.void;
                }),
              );
            },
          },
        );
        expect(owner).toStrictEqual([true]);
        expect(seen).toMatchObject([
          [
            {
              amount: { amount: { denominator: '1', numerator: '1010' }, currency: 'CZK' },
              contributionFamily: 'BASE_PRICE',
            },
            {
              amount: { amount: { denominator: '2', numerator: '-21' }, currency: 'CZK' },
              contributionFamily: 'PRICING_DISCOUNT',
            },
          ],
        ]);
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('states no Tax for terms in a currency TAX does not decide', () =>
    Effect.gen(function* currency() {
      yield* atTaxTime;
      const tax = yield* taxInput({});
      const euro = yield* currentPricing('1000', guestSubject, 'EUR');
      expect(
        yield* taxPurchasePurposeMerchandise(
          { pricing: pricingView(), tax },
          portsFor('VAT_PAYER', Effect.succeed(euro)),
        ),
      ).toMatchObject({ pricingTermsRef: termsRef, status: 'UNSUPPORTED' });
    }),
  );

  it.effect('decides a priced zero as a verified zero, and knows no zero rate', () =>
    Effect.gen(function* zeros() {
      yield* atTaxTime;
      const tax = yield* taxInput({});
      const decide = (amount: string, ratePercent = '21', regime: Regime = 'VAT_PAYER') =>
        currentPricing(amount).pipe(
          Effect.flatMap((pricing) =>
            taxPurchasePurposeMerchandise(
              { pricing: pricingView(), tax },
              portsFor(regime, Effect.succeed(pricing), { ratePercent }),
            ),
          ),
        );
      // A priced zero under the standard rate: Tax decided zero.
      expect(yield* decide('0')).toMatchObject({
        status: 'TAXED',
        tax: { _tag: 'TAX_AMOUNT', purchaseTaxTotal: { amount: '0.00' } },
        // Every fact is TAX's own or its owners': the zero TAX decided is a verified one.
        verifiedForReadiness: true,
        verifiedZero: true,
      });
      // A non-zero amount is never a zero, and a zero is verified only when readiness is.
      expect(isVerifiedZero(true, yield* taxOf(yield* decide('1000')))).toBe(false);
      expect(isVerifiedZero(true, yield* taxOf(yield* decide('0')))).toBe(true);
      expect(isVerifiedZero(false, yield* taxOf(yield* decide('0')))).toBe(false);
      // A non-payer seller adds no Tax: that is no zero amount either.
      expect(isVerifiedZero(true, yield* taxOf(yield* decide('0', '21', 'NON_PAYER')))).toBe(false);
      // A 0 % rate is no zero-rate treatment at launch: it is never decided as a Tax amount of zero.
      expect(yield* decide('1000', '0')).toMatchObject({ fact: 'REQUIRED_INPUT', status: 'MISSING_FACT' });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('verifies its own earlier answer: CURRENT for the same Tax, STALE with the reference now decided', () =>
    Effect.gen(function* verification() {
      yield* atTaxTime;
      const tax = yield* taxInput({});
      const issued = yield* taxedOrDie(
        yield* taxPurchasePurposeMerchandise(
          { pricing: pricingView(), tax },
          portsFor('VAT_PAYER', Effect.succeed(yield* currentPricing('1000'))),
        ),
      );
      const request = { evidenceRef: issued.evidenceRef, pricing: pricingView(), tax };
      const same = yield* verifyPurchasePurposeTax(
        request,
        portsFor('VAT_PAYER', Effect.succeed(yield* currentPricing('1000'))),
      );
      expect(same).toMatchObject({ evidenceRef: issued.evidenceRef, status: 'CURRENT' });
      const changed = yield* verifyPurchasePurposeTax(
        request,
        portsFor('VAT_PAYER', Effect.succeed(yield* currentPricing('500'))),
      );
      expect(changed).toMatchObject({
        currentEvidenceRef: expect.stringMatching(/^tax:merchandise:/u),
        status: 'STALE',
      });
    }).pipe(withStandInDatabaseClock),
  );

  describe('the facts TAX takes from its owners and decides itself (E29, #892)', () => {
    it.effect(
      'has no field a caller could state a category, an eligibility, a place, a time or a buyer VAT status in',
      () =>
        Effect.gen(function* contractFields() {
          const decoded = yield* taxInput({
            extra: {
              buyerVatStatus: 'NOT_VAT_PAYER',
              catalog: [{ classificationInput: { category: REDUCED_CODE }, occurrenceId: 'o1' }],
              eligibility: { _tag: 'CURRENT' },
              places: { sellingLegalEntity: { _tag: 'OWNER_RESOLVED', countryCode: 'DE', ownerEvidenceRef: 'x' } },
              taxRelevantTime: '2020-01-01T00:00:00.000Z',
            },
          });
          expect(Object.keys(decoded).toSorted()).toStrictEqual(['decompositionNeed', 'purchase']);
        }),
    );

    it.effect('classifies by the category Catalog stated, and a category a caller sent changes nothing', () =>
      Effect.gen(function* classified() {
        yield* atTaxTime;
        const seenCodes: string[] = [];
        const reads = readsFor('VAT_PAYER');
        const { evaluate } = taxEvaluationFromReads(
          {
            ...reads,
            governed: {
              applicableTaxRuleSet: (request) => {
                seenCodes.push(request.taxClassificationCode);
                return reads.governed.applicableTaxRuleSet(request);
              },
            },
          },
          scope,
        );
        const sent = yield* taxInput({
          extra: { catalog: [{ classificationInput: { category: STANDARD_CODE }, occurrenceId: 'o1' }] },
        });
        const answer = yield* taxPurchasePurposeMerchandise(
          { pricing: pricingView(), tax: sent },
          {
            ...portsFor('VAT_PAYER', Effect.succeed(yield* currentPricing('1000'))),
            evaluate,
            owners: ownersOf({ catalog: new Map([[OWNER_CATALOG_KEY, statedCategory(REDUCED_CODE)]]) }),
          },
        );
        expect(answer.status).toBe('TAXED');
        expect([...new Set(seenCodes)]).toStrictEqual([REDUCED_CODE]);
      }).pipe(withStandInDatabaseClock),
    );

    it.effect(
      'keeps a missing category, an outage of Catalog and a verified zero apart, and a non-payer needs no category',
      () =>
        Effect.gen(function* fourAnswers() {
          const noCategory = ownersOf({ catalog: new Map([[OWNER_CATALOG_KEY, { _tag: 'NOT_STATED' }]]) });
          const catalogDown = ownersOf({ catalog: new Map([[OWNER_CATALOG_KEY, { _tag: 'UNAVAILABLE' }]]) });
          expect(yield* decideFor('VAT_PAYER', { owners: noCategory })).toMatchObject({
            fact: 'CATALOG_TAX_CLASSIFICATION',
            status: 'MISSING_FACT',
          });
          expect(yield* decideFor('VAT_PAYER', { owners: catalogDown })).toMatchObject({
            retryable: true,
            source: 'CATALOG',
            status: 'UNAVAILABLE',
          });
          // An answer TAX never received is an outage, not a missing category.
          expect(yield* decideFor('VAT_PAYER', { owners: ownersOf({ catalog: new Map() }) })).toMatchObject({
            source: 'CATALOG',
            status: 'UNAVAILABLE',
          });
          // A seller who pays no VAT classifies nothing: the answer holds without any category.
          for (const owners of [noCategory, catalogDown]) {
            expect(yield* decideFor('NON_PAYER', { owners })).toMatchObject({
              displayMode: 'NO_TAX_ADDED',
              status: 'TAXED',
              verifiedForReadiness: true,
            });
          }
        }).pipe(withStandInDatabaseClock),
    );

    it.effect(
      'takes the seller place from Core: an unknown entity is missing, an outage retried, a foreign country unsupported',
      () =>
        Effect.gen(function* places() {
          expect(
            yield* decideFor('VAT_PAYER', { owners: ownersOf({ sellerPlace: { _tag: 'NOT_FOUND' } }) }),
          ).toMatchObject({
            fact: 'SELLER_PLACE',
            status: 'MISSING_FACT',
          });
          expect(
            yield* decideFor('NON_PAYER', { owners: ownersOf({ sellerPlace: { _tag: 'UNAVAILABLE' } }) }),
          ).toMatchObject({ retryable: true, source: 'SELLER_PLACE', status: 'UNAVAILABLE' });
          // TAX's own place rules: the Launch jurisdiction is Czech domestic, whatever a caller says of the destination.
          expect(
            yield* decideFor('VAT_PAYER', { owners: ownersOf({ sellerPlace: resolvedPlace('DE') }) }),
          ).toMatchObject({
            status: 'UNSUPPORTED',
          });
          expect(yield* decideFor('VAT_PAYER')).toMatchObject({ status: 'TAXED' });
        }).pipe(withStandInDatabaseClock),
    );

    it.effect('uses its own clock as the Tax-Relevant Time and stamps OWNER_VERIFIED only on its own evaluation', () =>
      Effect.gen(function* clock() {
        yield* atTaxTime;
        const seen: { readonly origin: string | undefined; readonly time: string }[] = [];
        const ports = portsFor('VAT_PAYER', Effect.succeed(yield* currentPricing('1000')));
        yield* taxPurchasePurposeMerchandise(
          { pricing: pricingView(), tax: yield* taxInput({}) },
          {
            ...ports,
            evaluate: (request, origin) => {
              seen.push({ origin, time: DateTime.formatIso(request.taxRelevantTime) });
              return ports.evaluate(request, origin);
            },
          },
        );
        expect(seen).toStrictEqual([{ origin: 'OWNER_VERIFIED', time: '2026-10-13T12:00:00.000Z' }]);
      }).pipe(withStandInDatabaseClock),
    );

    it.effect('binds the Package Option to the priced line, asks Catalog for the pack, and refuses a mismatch', () =>
      Effect.gen(function* packs() {
        const pack = {
          packageOption: { packageOptionRef: 'pack-1', pinnedContentRevisionRef: 'pack-1@3' },
        } as const;
        const pricedPack = {
          packageOption: { contentRevision: { revision: 3 }, optionRef: { resourceId: 'pack-1' } },
        } as const;
        const owners = ownersOf({ catalog: new Map([['product-1|variant-1|pack-1', statedCategory(STANDARD_CODE)]]) });
        expect(
          yield* decideFor('VAT_PAYER', { input: { selection: pack }, owners, pricedSelection: pricedPack }),
        ).toMatchObject({ status: 'TAXED' });
        const notBound = { reason: 'REQUEST_NOT_BOUND_TO_ONE_PURCHASE', status: 'REJECTED' };
        // The purchase states a pack Pricing did not price, Pricing priced a pack the purchase does not state, another
        // pack, or another revision of it.
        expect(yield* decideFor('VAT_PAYER', { input: { selection: pack }, owners })).toMatchObject(notBound);
        expect(yield* decideFor('VAT_PAYER', { pricedSelection: pricedPack })).toMatchObject(notBound);
        expect(
          yield* decideFor('VAT_PAYER', {
            input: { selection: pack },
            owners,
            pricedSelection: {
              packageOption: { contentRevision: { revision: 3 }, optionRef: { resourceId: 'pack-2' } },
            },
          }),
        ).toMatchObject(notBound);
        expect(
          yield* decideFor('VAT_PAYER', {
            input: { selection: pack },
            owners,
            pricedSelection: {
              packageOption: { contentRevision: { revision: 4 }, optionRef: { resourceId: 'pack-1' } },
            },
          }),
        ).toMatchObject(notBound);
      }).pipe(withStandInDatabaseClock),
    );

    it.effect('fails a Set and a Configuration closed with the precise missing fact, never the Variant category', () =>
      Effect.gen(function* unsupported() {
        const set = {
          setCompositionRevisionRef: { revision: 1, setCompositionId: 'set-1' },
        } as const;
        expect(
          yield* decideFor('VAT_PAYER', {
            input: { selection: set },
            pricedSelection: { setComposition: { revision: 1 } },
          }),
        ).toMatchObject({ fact: 'CATALOG_TAX_CLASSIFICATION', status: 'MISSING_FACT' });
        // Catalog publishes no category of a Configuration: the Variant's is not stated for it.
        expect(
          yield* decideFor('VAT_PAYER', {
            input: { selection: { productConfigurationRef: 'configuration-1' } },
            pricedSelection: { configuration: { definition: { revision: 1 } } },
          }),
        ).toMatchObject({ fact: 'CATALOG_TAX_CLASSIFICATION', status: 'MISSING_FACT' });
      }).pipe(withStandInDatabaseClock),
    );
  });
});

const viewOfLines = (occurrenceIds: readonly string[]): PricingCandidateView => {
  const view = pricingView();
  return {
    ...view,
    decision: {
      ...view.decision,
      lines: occurrenceIds.flatMap((occurrenceId) => view.decision.lines.map((line) => ({ ...line, occurrenceId }))),
    },
  };
};

const taxOfLines = (occurrenceIds: readonly [string, ...string[]]) =>
  guestPurchaser().pipe(
    Effect.flatMap((purchasingSubject) =>
      Schema.decodeUnknownEffect(PurchasePurposeTaxInputSchema)({
        decompositionNeed: 'PER_TAXABLE_SUPPLY_UNIT',
        purchase: purchaseBindingInput(occurrenceIds, {
          pricingResultRef: { pricingResultId: termsRef, revision: 1 },
          purchaseCandidateRef: candidateDigest,
          purchasingSubject,
        }),
      }),
    ),
  );

const taxTotalOf = (answer: PurchasePurposeTaxResponse): string =>
  Match.value(answer).pipe(
    Match.when({ status: 'TAXED' }, (taxed) =>
      Match.value(taxed.tax).pipe(
        Match.when({ _tag: 'TAX_AMOUNT' }, (amount) => amount.purchaseTaxTotal.amount),
        Match.orElse(() => 'NO_AMOUNT'),
      ),
    ),
    Match.orElse(({ status }) => status),
  );

/**
 * Owner-level proof of #1958 B2, B3, H2 and H3: Tax is decided on the published line values Pricing verified, once, whatever
 * the contributions explain, and a fact only Checkout has is never waited for.
 */
describe('TAX takes every published line once and waits for nothing only Checkout has (#1958, E29)', () => {
  interface PricedLine {
    readonly contributions: readonly (readonly [string, string])[];
    readonly occurrenceId: string;
    readonly published: string;
  }

  const lineOf = (
    occurrenceId: string,
    published: string,
    contributions: PricedLine['contributions'] = [],
  ): PricedLine => ({
    contributions: contributions.length === 0 ? [['BASE_PRICE', published]] : contributions,
    occurrenceId,
    published,
  });

  const pricingOfLines = (lines: readonly PricedLine[], currencyCode = 'CZK') => {
    const total = String(lines.reduce((sum, line) => sum + Number(line.published), 0));
    return Schema.decodeUnknownEffect(PurchasePurposePricingVerificationResponseSchema)({
      candidateDigest,
      evaluatedAt: '2026-10-08T10:00:01.000Z',
      operation: 'PREPARE',
      purpose: 'PURCHASE',
      status: 'CURRENT',
      subject: guestSubject,
      terms: {
        authority: { kind: 'ORDINARY_CURRENT' },
        contributions: lines.flatMap((line) =>
          line.contributions.map(([contributionFamily, amount]) => ({
            amount: { amount, currencyCode },
            contributionFamily,
            occurrenceId: line.occurrenceId,
          })),
        ),
        materialSnapshotId: termsRef,
        promotion: { kind: 'PROMOTION_NOT_ASKED' },
        result: {
          candidateRef: 'private-candidate:1958',
          currencyCode,
          lines: lines.map((line) => ({
            occurrenceId: line.occurrenceId,
            publishedLineValue: { amount: line.published, currencyCode },
          })),
          monetaryBoundary: 'PRE_TAX',
          pricingNetCommercialTotal: { amount: total, currencyCode },
        },
        termsRef,
      },
      validUntil: '2026-10-08T10:04:00.000Z',
    }).pipe(Effect.orDie);
  };

  /** Asks TAX for the lines and collects every evaluation request TAX itself put to its rules. */
  const decideLines = (
    lines: readonly [PricedLine, ...PricedLine[]],
    options: { readonly owners?: PurchasePurposeTaxOwnerFacts } = {},
  ) =>
    Effect.gen(function* decided() {
      yield* atTaxTime;
      const ids: readonly [string, ...string[]] = [
        lines[0].occurrenceId,
        ...lines.slice(1).map(({ occurrenceId }) => occurrenceId),
      ];
      const pricing = yield* pricingOfLines(lines);
      const base = portsFor(
        'VAT_PAYER',
        Effect.succeed(pricing),
        options.owners === undefined ? {} : { owners: options.owners },
      );
      const requests: Parameters<PurchasePurposeTaxPorts<PricingCandidateView>['evaluate']>[0][] = [];
      const ports: PurchasePurposeTaxPorts<PricingCandidateView> = {
        ...base,
        evaluate: (request, origin) => {
          requests.push(request);
          return base.evaluate(request, origin);
        },
      };
      const candidate = { pricing: viewOfLines(ids), tax: yield* taxOfLines(ids) };
      const answer = yield* taxPurchasePurposeMerchandise(candidate, ports);
      return { answer, candidate, requests };
    });

  it.effect('decides again on a change of one line and keeps the other line as it was', () =>
    Effect.gen(function* oneLine() {
      const before = yield* decideLines([lineOf('o1', '1000'), lineOf('o2', '500')]);
      const after = yield* decideLines([lineOf('o1', '1000'), lineOf('o2', '300')]);
      expect(taxTotalOf(before.answer)).toBe('315.00');
      expect(taxTotalOf(after.answer)).toBe('273.00');
      // The line that did not change is stated to the rules exactly as before, and only the other one moved.
      const oldLines = before.requests.at(0)?.pricing.publishedLines ?? [];
      const newLines = after.requests.at(0)?.pricing.publishedLines ?? [];
      expect(newLines.map(({ occurrenceId }) => occurrenceId)).toStrictEqual(['o1', 'o2']);
      expect(newLines[0]).toStrictEqual(oldLines[0]);
      expect(newLines[1]).not.toStrictEqual(oldLines[1]);
      // The earlier answer is verified against the changed terms: it is no longer current, and the current one is named.
      const issued = yield* taxedOrDie(before.answer);
      const stale = yield* verifyPurchasePurposeTax(
        { ...after.candidate, evidenceRef: issued.evidenceRef },
        portsFor('VAT_PAYER', Effect.succeed(yield* pricingOfLines([lineOf('o1', '1000'), lineOf('o2', '300')]))),
      );
      expect(stale).toMatchObject({ currentEvidenceRef: expect.stringMatching(/^tax:merchandise:/u), status: 'STALE' });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('takes a discount, a fee and a rounding once, from the published line value and never from its parts', () =>
    Effect.gen(function* contributions() {
      // 1000 less a discount of 200 is 800: Tax is 21 % of 800 and the contributions are only the evidence of it.
      const discounted = yield* decideLines([
        lineOf('o1', '800', [
          ['BASE_PRICE', '1000'],
          ['PRICING_DISCOUNT', '-200'],
        ]),
      ]);
      expect(taxTotalOf(discounted.answer)).toBe('168.00');
      expect(
        discounted.requests
          .at(0)
          ?.pricing.publishedLines.at(0)
          ?.breakdown.map(({ contributionFamily }) => contributionFamily),
      ).toStrictEqual(['BASE_PRICE', 'PRICING_DISCOUNT']);
      // Another discount is another published value and another Tax, with the same Tax rule applied once.
      const moreDiscount = yield* decideLines([
        lineOf('o1', '700', [
          ['BASE_PRICE', '1000'],
          ['PRICING_DISCOUNT', '-300'],
        ]),
      ]);
      expect(taxTotalOf(moreDiscount.answer)).toBe('147.00');
      // A fee that is in the published value is taxed with it, once: 800 + 50.
      const fee = yield* decideLines([
        lineOf('o1', '850', [
          ['BASE_PRICE', '1000'],
          ['PRICING_DISCOUNT', '-200'],
          ['COMMERCIAL_FEE', '50'],
        ]),
      ]);
      expect(taxTotalOf(fee.answer)).toBe('178.50');
      // A rounding adjustment of Pricing is in the published value: the Tax is rounded once, on that value (10.09 x 21 %).
      const rounded = yield* decideLines([
        lineOf('o1', '10.09', [
          ['BASE_PRICE', '10.1'],
          ['ROUNDING_ADJUSTMENT', '-0.01'],
        ]),
      ]);
      expect(taxTotalOf(rounded.answer)).toBe('2.12');
      // The answer states one component with one rate and the total equals it: no second amount, rate or gross figure.
      expect(Object.keys(discounted.answer)).not.toContain('grossAmount');
      expect(yield* taxOf(discounted.answer)).toMatchObject({
        components: [
          { purchaseDemandOccurrenceIds: ['o1'], taxAmount: { amount: '168.00' }, treatment: { ratePercent: '21' } },
        ],
      });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('never taxes or verifies as current a late answer for older Pricing terms', () =>
    Effect.gen(function* late() {
      const issued = yield* taxedOrDie((yield* decideLines([lineOf('o1', '1000')])).answer);
      const tax = yield* taxOfLines(['o1']);
      const stale = yield* Schema.decodeUnknownEffect(PurchasePurposePricingVerificationResponseSchema)({
        candidateDigest,
        currentTermsRef: `pricing:terms:${'c'.repeat(64)}`,
        status: 'STALE',
      }).pipe(Effect.orDie);
      const verified = yield* verifyPurchasePurposeTax(
        { evidenceRef: issued.evidenceRef, pricing: viewOfLines(['o1']), tax },
        portsFor('VAT_PAYER', Effect.succeed(stale)),
      );
      expect(verified).toMatchObject({ reason: 'STALE', status: 'PRICING_NOT_CURRENT' });
      expect(verified).not.toHaveProperty('tax');
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('decides merchandise Tax with no Shipping component and no Delivery Destination or Invoice Recipient', () =>
    Effect.gen(function* noShipping() {
      const decided = yield* decideLines([lineOf('o1', '1000')]);
      expect(decided.answer).toMatchObject({
        status: 'TAXED',
        tax: { _tag: 'TAX_AMOUNT', purchaseTaxTotal: { amount: '210.00' } },
        verifiedForReadiness: true,
      });
      // What TAX asked its rules: no Shipping contribution exists in the terms, and the two places only Checkout knows
      // are stated not material, never missing.
      const request = decided.requests.at(0);
      expect(request?.places).toMatchObject({
        deliveryDestination: { _tag: 'NOT_MATERIAL' },
        invoiceRecipient: { _tag: 'NOT_MATERIAL' },
      });
      expect(
        request?.pricing.publishedLines.flatMap(({ breakdown }) =>
          breakdown.map(({ contributionFamily }) => contributionFamily),
        ),
      ).toStrictEqual(['BASE_PRICE']);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('names the blocking reason of an earlier source and never waits for a Checkout-only fact', () =>
    Effect.gen(function* blocking() {
      // The seller place is Core's, the category is Catalog's: when they do not answer, the reason is theirs.
      const noPlace = yield* decideLines([lineOf('o1', '1000')], {
        owners: ownersOf({ sellerPlace: { _tag: 'NOT_FOUND' } }),
      });
      expect(noPlace.answer).toMatchObject({ fact: 'SELLER_PLACE', status: 'MISSING_FACT' });
      const placeDown = yield* decideLines([lineOf('o1', '1000')], {
        owners: ownersOf({ sellerPlace: { _tag: 'UNAVAILABLE' } }),
      });
      expect(placeDown.answer).toMatchObject({ retryable: true, source: 'SELLER_PLACE', status: 'UNAVAILABLE' });
      const noCategory = yield* decideLines([lineOf('o1', '1000')], {
        owners: ownersOf({ catalog: new Map([[OWNER_CATALOG_KEY, { _tag: 'NOT_STATED' }]]) }),
      });
      expect(noCategory.answer).toMatchObject({ fact: 'CATALOG_TAX_CLASSIFICATION', status: 'MISSING_FACT' });
      // None of the answers names a fact only Checkout has: no rules were asked for them, and when everything an earlier
      // source owns is there, Tax is decided without them.
      for (const refused of [noPlace, placeDown]) {
        expect(refused.requests).toHaveLength(0);
      }
      const decided = yield* decideLines([lineOf('o1', '1000')]);
      expect(decided.answer.status).toBe('TAXED');
    }).pipe(withStandInDatabaseClock),
  );
});

/** The Delivery handoff of a selected Delivery Offer (#1966): its amount, basis, exact source revision and occurrences. */
const shippingOf = (numerator: string, amountBasis: 'GROSS' | 'NET' = 'GROSS') => ({
  shipping: {
    affectedOccurrenceIds: ['o1'],
    source: {
      _tag: 'CURRENT',
      amount: { amount: { denominator: '1', numerator }, amountBasis, currency: 'CZK' },
      shippingSourceRef: { revision: 1, shippingAmountId: 'shipping-amount-1' },
    },
  },
  shippingSourceRef: { revision: 1, shippingAmountId: 'shipping-amount-1' },
});

const askGuest = (tax: typeof PurchasePurposeTaxInputSchema.Type) =>
  Effect.gen(function* asked() {
    yield* atTaxTime;
    return yield* taxPurchasePurposeMerchandise(
      { pricing: pricingView(), tax },
      portsFor('VAT_PAYER', Effect.succeed(yield* currentPricing('1000'))),
    );
  });

describe('TAX binds the Tax of a first Guest to that Guest purchase, with no profile (#2392)', () => {
  const notBound = { candidateDigest, reason: 'REQUEST_NOT_BOUND_TO_ONE_PURCHASE', status: 'REJECTED' };

  it.effect('decides for the Guest whose verified session TAX derives the purchase reference from', () =>
    Effect.gen(function* guest() {
      const answer = yield* askGuest(yield* taxInput({}));
      expect(answer).toMatchObject({
        status: 'TAXED',
        subject: { guestSessionRef, kind: 'GUEST' },
        tax: { purchaseTaxTotal: { amount: '210.00' } },
        verifiedForReadiness: true,
      });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('refuses a session reference stated as a Retail customer, and any made-up or foreign Guest reference', () =>
    Effect.gen(function* refused() {
      const base = yield* taxInput({});
      const withPurchaser = (purchasingSubject: typeof TaxPurchaserSchema.Encoded) =>
        Schema.decodeUnknownEffect(PurchasePurposeTaxInputSchema)({
          ...base,
          purchase: { ...base.purchase, purchasingSubject },
        }).pipe(Effect.orDie);
      // The earlier edge stated the Guest's session as a Retail customer: a session or an invented customer binds nothing.
      expect(
        yield* askGuest(yield* withPurchaser({ _tag: 'RETAIL_CUSTOMER', purchasingSubjectRef: guestSessionRef })),
      ).toStrictEqual(notBound);
      // The reference of another Guest, or of this session in another Tenant or company, is another purchase.
      for (const other of [
        yield* guestPurchaser('ccc:guest-session:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
        yield* guestPurchaser(guestSessionRef, 'tenant-2'),
        yield* guestPurchaser(guestSessionRef, 'tenant-1', 'selling-legal-entity-2'),
      ]) {
        expect(yield* askGuest(yield* withPurchaser(other))).toStrictEqual(notBound);
      }
    }),
  );

  it.effect('refuses a Guest claimed for a signed-in customer and a Retail customer other than the verified one', () =>
    Effect.gen(function* kinds() {
      yield* atTaxTime;
      const retail = yield* currentPricing('1000', retailVerifiedSubject);
      const ask = (tax: typeof PurchasePurposeTaxInputSchema.Type) =>
        taxPurchasePurposeMerchandise(
          { pricing: pricingView('o1', retailSubject), tax },
          portsFor('VAT_PAYER', Effect.succeed(retail), { trusted: signedInWorkload }),
        );
      expect(yield* ask(yield* taxInput({}))).toStrictEqual(notBound);
      const own = yield* taxInput({ purchaser: 'RETAIL' });
      expect(yield* ask(own)).toMatchObject({ status: 'TAXED' });
      const other = yield* Schema.decodeUnknownEffect(PurchasePurposeTaxInputSchema)({
        ...own,
        purchase: { ...own.purchase, purchasingSubject: { _tag: 'RETAIL_CUSTOMER', purchasingSubjectRef: 'retail-2' } },
      }).pipe(Effect.orDie);
      expect(yield* ask(other)).toStrictEqual(notBound);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('never lets two Guests with the same lines and price share or verify each other Tax', () =>
    Effect.gen(function* twoGuests() {
      yield* atTaxTime;
      const otherSession = 'ccc:guest-session:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const otherVerified = yield* currentPricing('1000', { guestSessionRef: otherSession, kind: 'GUEST' });
      const otherView = pricingView('o1', { ...guestViewSubject, guestSessionRef: otherSession });
      const first = yield* taxedOrDie(yield* askGuest(yield* taxInput({})));
      const otherTax = yield* Schema.decodeUnknownEffect(PurchasePurposeTaxInputSchema)({
        ...(yield* taxInput({})),
        purchase: { ...(yield* taxInput({})).purchase, purchasingSubject: yield* guestPurchaser(otherSession) },
      }).pipe(Effect.orDie);
      const second = yield* taxedOrDie(
        yield* taxPurchasePurposeMerchandise(
          { pricing: otherView, tax: otherTax },
          portsFor('VAT_PAYER', Effect.succeed(otherVerified)),
        ),
      );
      expect(second.tax).toStrictEqual(first.tax);
      expect(second.evidenceRef).not.toBe(first.evidenceRef);
      // The second Guest cannot present the first Guest's reference as its own current Tax.
      expect(
        yield* verifyPurchasePurposeTax(
          { evidenceRef: first.evidenceRef, pricing: otherView, tax: otherTax },
          portsFor('VAT_PAYER', Effect.succeed(otherVerified)),
        ),
      ).toMatchObject({ currentEvidenceRef: second.evidenceRef, status: 'STALE' });
    }).pipe(withStandInDatabaseClock),
  );
});

const decideWith = (input: TaxInputOptions, regime: Regime = 'VAT_PAYER') =>
  Effect.gen(function* decided() {
    yield* atTaxTime;
    const origins: (string | undefined)[] = [];
    const ports = portsFor(regime, Effect.succeed(yield* currentPricing('1000')));
    const answer = yield* taxPurchasePurposeMerchandise(
      { pricing: pricingView(), tax: yield* taxInput(input) },
      {
        ...ports,
        evaluate: (request, origin) => {
          origins.push(origin);
          return ports.evaluate(request, origin);
        },
      },
    );
    return { answer, origins };
  });

describe('TAX states the origin of every input it used, and adds the selected shipping (#2393, #2132, #1966)', () => {
  it.effect('names each owner-verified input with its reference and revision, bound to the one candidate', () =>
    Effect.gen(function* provenance() {
      const { answer, origins } = yield* decideWith({});
      const taxed = yield* taxedOrDie(answer);
      expect(origins).toStrictEqual(['OWNER_VERIFIED']);
      expect(taxed.evidenceOrigins).toStrictEqual({
        catalog: 'OWNER_VERIFIED',
        eligibility: 'OWNER_VERIFIED',
        pricing: 'OWNER_VERIFIED',
        sellerPlace: 'OWNER_VERIFIED',
      });
      expect(taxed.provenance).toStrictEqual({
        candidateDigest,
        catalog: [
          {
            factRef: 'o1:tax-category',
            factRevisionRef: 'r1',
            occurrenceId: 'o1',
            origin: 'OWNER_VERIFIED',
            owner: 'commerce.catalog',
          },
        ],
        eligibility: {
          origin: 'OWNER_VERIFIED',
          owner: 'commerce.tax',
          ownerEvidenceRef: `tax:launch-eligibility:${candidateDigest}`,
          revision: 'v1',
        },
        pricing: { origin: 'OWNER_VERIFIED', owner: 'commerce.pricing', pricingResultRevision: 1, termsRef },
        sellerPlace: {
          countryCode: 'CZ',
          evidenceRef: 'core.identity:legal-entity:selling-legal-entity-1@r1',
          origin: 'OWNER_VERIFIED',
          owner: 'core.identity',
        },
        taxRelevantTime: DateTime.makeUnsafe('2026-10-13T12:00:00.000Z'),
      });
      expect(taxed.verifiedForReadiness).toBe(true);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('adds the paid shipping of a first Guest and states it as not verified by its owner', () =>
    Effect.gen(function* shipping() {
      // 1 000 Kč NET of goods at 21 % is 1 210 Kč; 99 Kč GROSS of shipping holds 17.18 Kč of it: 1 309 Kč in all.
      const { answer, origins } = yield* decideWith(shippingOf('99'));
      const taxed = yield* taxedOrDie(answer);
      expect(taxed.tax).toMatchObject({ purchaseTaxTotal: { amount: '227.18', currency: 'CZK' } });
      // TAX has no Delivery verification of the shipping yet: one caller-supplied family, never labelled verified.
      expect(origins).toStrictEqual(['CALLER_SUPPLIED_UNVERIFIED']);
      expect(taxed.evidenceOrigins.shipping).toBe('CALLER_SUPPLIED_UNVERIFIED');
      expect(taxed.evidenceOrigins.pricing).toBe('OWNER_VERIFIED');
      expect(taxed.verifiedForReadiness).toBe(false);
      expect(taxed.verifiedZero).toBe(false);
      expect(taxed.provenance?.shipping).toStrictEqual({
        affectedOccurrenceIds: ['o1'],
        amountBasis: 'GROSS',
        origin: 'CALLER_SUPPLIED_UNVERIFIED',
        owner: 'commerce.delivery',
        shippingSourceRef: { revision: 1, shippingAmountId: 'shipping-amount-1' },
        zeroAmount: false,
      });
      // The merchandise alone and the merchandise with shipping are two different decisions.
      const goods = yield* taxedOrDie((yield* decideWith({})).answer);
      expect(goods.evidenceRef).not.toBe(taxed.evidenceRef);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('keeps a free shipping as a stated zero with its source, never as missing shipping', () =>
    Effect.gen(function* free() {
      const taxed = yield* taxedOrDie((yield* decideWith(shippingOf('0'))).answer);
      expect(taxed.tax).toMatchObject({ purchaseTaxTotal: { amount: '210.00' } });
      expect(taxed.provenance?.shipping).toMatchObject({
        shippingSourceRef: { revision: 1, shippingAmountId: 'shipping-amount-1' },
        zeroAmount: true,
      });
      expect(taxed.verifiedForReadiness).toBe(false);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('keeps the whole charged shipping of a seller who is no VAT payer, with no Tax split out of it', () =>
    Effect.gen(function* nonPayer() {
      const taxed = yield* taxedOrDie((yield* decideWith(shippingOf('99'), 'NON_PAYER')).answer);
      expect(taxed).toMatchObject({ displayMode: 'NO_TAX_ADDED', tax: { _tag: 'SELLER_NOT_VAT_PAYER' } });
      expect(taxed.provenance?.shipping).toMatchObject({ amountBasis: 'GROSS', zeroAmount: false });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('refuses shipping that is not the source the purchase names, or that names an occurrence of no line', () =>
    Effect.gen(function* unbound() {
      const notBound = { candidateDigest, reason: 'REQUEST_NOT_BOUND_TO_ONE_PURCHASE', status: 'REJECTED' };
      const { shipping, shippingSourceRef } = shippingOf('99');
      expect((yield* decideWith({ shipping })).answer).toStrictEqual(notBound);
      expect(
        (yield* decideWith({ shipping, shippingSourceRef: { ...shippingSourceRef, revision: 2 } })).answer,
      ).toStrictEqual(notBound);
      expect(
        (yield* decideWith({ shipping: { ...shipping, affectedOccurrenceIds: ['o9'] }, shippingSourceRef })).answer,
      ).toStrictEqual(notBound);
    }).pipe(withStandInDatabaseClock),
  );
});

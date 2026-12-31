import { ReadHandlerUnavailable } from '@app/core-runtime';
import { PurchasePurposePricingVerificationResponseSchema } from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import type { PurchasePurposePricingVerificationResponse } from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import type { OperationalScope } from '@app/core-runtime';
import { DateTime, Effect, Match, Option, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { ApplicableTaxRuleSetResponseSchema } from '../../shared/apis/applicable-tax-rule-set.ts';
import { guestPurchaseRefOf } from '@app/tax-contracts/domain/guest-purchase-binding';
import { PurchasePurposeTaxInputSchema } from '@app/tax-contracts/domain/purchase-purpose-tax-contracts';
import { SellerVatRegimeAtInstantResponseContractSchema } from '@app/tax-contracts/domain/seller-vat-regime-contracts';
import type { BuyerVatStatusAt } from '../../src/domain/buyer-vat-status-timeline.ts';
import { PricingTermsVerifierUnavailable } from '../../src/integrations/pricing-terms-verifier.ts';
import type {
  PricingCandidateView,
  PurchasePurposeTaxOwnerFacts,
  PurchasePurposeTaxPorts,
  PurchasePurposeTaxTrustedScope,
} from '../../src/services/purchase-purpose-tax.service.ts';
import {
  grossBasisHolderHash,
  grossPurchasePurposeBasis,
  verifyGrossPurchasePurposeBasis,
} from '../../src/services/purchase-purpose-gross-basis.service.ts';
import type {
  GrossBasisEvidencePorts,
  PurchasePurposeGrossBasisPorts,
} from '../../src/services/purchase-purpose-gross-basis.service.ts';
import type { PurchasePurposeGrossBasisResponse } from '@app/tax-contracts/domain/purchase-purpose-gross-basis-contracts';
import type { FoundGrossBasis } from '../../src/persistence/purchase-gross-basis-evidence-persistence.ts';
import { taxEvaluationFromReads } from '../../src/services/tax-evaluation.service.ts';
import type { TaxEvaluationReads } from '../../src/services/tax-evaluation.service.ts';
import { STANDARD_CODE } from './tax-evaluation-fixtures.ts';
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
  readonly counterparty?: boolean;
  /** What a caller may still send besides what the contract states: it decides nothing and is dropped on decode. */
  readonly extra?: ExtraCallerFields;
  /** Who the purchase is bound to; a Guest by default, as the default Pricing subject is (#2392). */
  readonly purchaser?: 'GUEST' | 'RETAIL';
  readonly selection?: Partial<
    ReturnType<typeof purchaseBindingInput>['purchaseDemandOccurrences'][number]['catalogSelection']
  >;
}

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
  const kind = options.counterparty === true ? 'COUNTERPARTY' : (options.purchaser ?? 'GUEST');
  const purchaser = Match.value(kind).pipe(
    Match.when('COUNTERPARTY', () =>
      Effect.succeed({ _tag: 'COUNTERPARTY' as const, counterpartyRef: counterpartyResourceId }),
    ),
    Match.when('RETAIL', () =>
      Effect.succeed({ _tag: 'RETAIL_CUSTOMER' as const, purchasingSubjectRef: retailProfileId }),
    ),
    Match.when('GUEST', () =>
      guestPurchaseRefOf({
        guestSessionRef,
        sellingLegalEntityRef: 'selling-legal-entity-1',
        tenantId: 'tenant-1',
      }).pipe(
        Effect.orDie,
        Effect.map((guestPurchaseRef) => ({ _tag: 'GUEST' as const, guestPurchaseRef })),
      ),
    ),
    Match.exhaustive,
  );
  return purchaser.pipe(
    Effect.flatMap((purchasingSubject) =>
      Schema.decodeUnknownEffect(PurchasePurposeTaxInputSchema)({
        ...options.extra,
        decompositionNeed: 'PER_TAXABLE_SUPPLY_UNIT',
        purchase: { ...withSelection, purchasingSubject },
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
    | typeof guestSubject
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

const atTaxTime = DateTime.makeUnsafe('2026-10-13T12:00:00.000Z').pipe(DateTime.toEpochMillis, TestClock.setTime);

const grossBasisOrDie = (answer: PurchasePurposeGrossBasisResponse) =>
  answer.status === 'GROSS_BASIS' ? Effect.succeed(answer) : Effect.die(`Expected a GROSS basis, got ${answer.status}`);

const GROSS_REF = /^tax:gross-basis:[0-9a-f]{64}$/u;

/** TAX's own record, in memory: what `record` is given is what `find` returns, as the table would. */
const memoryEvidence = (options: { readonly failFind?: boolean; readonly failRecord?: boolean } = {}) => {
  const rows = new Map<string, FoundGrossBasis>();
  const unavailable = new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'unavailable' });
  const evidence: GrossBasisEvidencePorts = {
    find: (ref) =>
      options.failFind === true ? Effect.fail(unavailable) : Effect.succeed(Option.fromNullishOr(rows.get(ref))),
    record: (recorded) => {
      if (options.failRecord === true) {
        return Effect.fail(unavailable);
      }
      rows.set(recorded.evidenceRef, {
        candidateDigest: recorded.candidateDigest,
        holderHash: recorded.holderHash,
        payload: recorded.stated,
        validUntil: recorded.validUntil,
      });
      return Effect.void;
    },
  };
  return { evidence, rows };
};

const grossPorts = (
  regime: Regime,
  pricing: PricingOutcome,
  evidence: GrossBasisEvidencePorts,
  options: Parameters<typeof portsFor>[2] = {},
): PurchasePurposeGrossBasisPorts<PricingCandidateView> => ({
  ...portsFor(regime, pricing, options),
  evidence,
});

const issueFor = (
  regime: Regime,
  evidence: GrossBasisEvidencePorts,
  options: {
    readonly amount?: string;
    readonly input?: TaxInputOptions;
    readonly ports?: Parameters<typeof portsFor>[2];
    readonly pricing?: PricingOutcome;
    readonly subject?: PricingCandidateView['subject'];
    readonly verified?: Parameters<typeof currentPricing>[1];
  } = {},
) =>
  Effect.gen(function* issued() {
    yield* atTaxTime;
    const retail = options.subject?.kind === 'PROFILE' && options.subject.authorizationSubject.kind === 'RETAIL';
    const tax = yield* taxInput({ purchaser: retail ? 'RETAIL' : 'GUEST', ...options.input });
    const pricing =
      options.pricing ?? Effect.succeed(yield* currentPricing(options.amount ?? '1000', options.verified));
    return yield* grossPurchasePurposeBasis(
      { pricing: pricingView('o1', options.subject), tax },
      grossPorts(regime, pricing, evidence, options.ports),
    );
  });

describe('TAX states the GROSS basis before discount (PO decision H4, #1957, #894, #1808)', () => {
  it.effect('adds the Tax TAX decided to the published NET line of a Guest and evidences it', () =>
    Effect.gen(function* guest() {
      const { evidence, rows } = memoryEvidence();
      const answer = yield* issueFor('VAT_PAYER', evidence);
      expect(answer).toMatchObject({
        candidateDigest,
        currencyCode: 'CZK',
        displayMode: 'GROSS',
        holder: { guestSessionRef, kind: 'GUEST' },
        lines: [{ amount: '1210', netAmount: '1000', occurrenceId: 'o1', taxAmount: '210' }],
        pricingTermsRef: termsRef,
        status: 'GROSS_BASIS',
      });
      const basis = yield* grossBasisOrDie(answer);
      expect(basis.evidenceRef).toMatch(GROSS_REF);
      // 300 seconds from TAX's own clock, bound into the reference and recorded.
      expect(DateTime.toEpochMillis(basis.validUntil) - DateTime.toEpochMillis(basis.observedAt)).toBe(300_000);
      expect(rows.get(basis.evidenceRef)).toMatchObject({ candidateDigest });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('states a Retail customer GROSS for the verified holder, after the customer own admission', () =>
    Effect.gen(function* retail() {
      const { evidence } = memoryEvidence();
      const answer = yield* issueFor('VAT_PAYER', evidence, {
        ports: { trusted: signedInWorkload },
        subject: retailSubject,
        verified: retailVerifiedSubject,
      });
      expect(answer).toMatchObject({
        displayMode: 'GROSS',
        holder: retailVerifiedSubject,
        lines: [{ amount: '1210', occurrenceId: 'o1' }],
        status: 'GROSS_BASIS',
      });
      const refused = yield* issueFor('VAT_PAYER', evidence, {
        ports: { admitted: () => false, trusted: signedInWorkload },
        subject: retailSubject,
        verified: retailVerifiedSubject,
      });
      expect(refused).toMatchObject({ reason: 'ACTOR_MISMATCH', status: 'REJECTED' });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('states a B2B buyer GROSS only when TAX holds a declared non-payer, and never relabels NET', () =>
    Effect.gen(function* business() {
      const { evidence } = memoryEvidence();
      const asBuyer = (buyers: Parameters<typeof portsFor>[2]) =>
        issueFor('VAT_PAYER', evidence, {
          input: { counterparty: true },
          ports: { ...buyers, trusted: signedInWorkload },
          subject: counterpartyViewSubject,
          verified: profileSubject,
        });
      expect(
        yield* asBuyer({
          buyers: { [counterpartyResourceId]: { revision: 1, state: 'DECLARED', status: 'NON_PAYER' } },
        }),
      ).toMatchObject({ displayMode: 'GROSS', lines: [{ amount: '1210' }], status: 'GROSS_BASIS' });
      // A declared VAT payer is shown NET: TAX states no GROSS basis at all and the NET stays NET.
      const payer = yield* asBuyer({
        buyers: { [counterpartyResourceId]: { revision: 1, state: 'DECLARED', status: 'VAT_PAYER' } },
      });
      expect(payer).toStrictEqual({
        candidateDigest,
        displayMode: 'NET',
        pricingTermsRef: termsRef,
        status: 'NET_BASIS_APPLIES',
      });
      // No declaration is a missing fact, never a guess either way.
      expect(yield* asBuyer({})).toMatchObject({ fact: 'BUYER_VAT_STATUS', status: 'MISSING_FACT' });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('states the final prices of a seller who is no VAT payer as a basis TAX decided has no Tax', () =>
    Effect.gen(function* nonPayer() {
      const { evidence } = memoryEvidence();
      expect(yield* issueFor('NON_PAYER', evidence)).toMatchObject({
        displayMode: 'NO_TAX_ADDED',
        lines: [{ amount: '1000', occurrenceId: 'o1' }],
        status: 'GROSS_BASIS',
      });
      expect(yield* issueFor('NOT_DECLARED', evidence)).toMatchObject({
        fact: 'SELLER_VAT_REGIME',
        status: 'MISSING_FACT',
      });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('states an outage of Pricing or of its own record as unavailable, never as a zero or a basis', () =>
    Effect.gen(function* outage() {
      const { evidence } = memoryEvidence();
      expect(yield* issueFor('VAT_PAYER', evidence, { pricing: unreachable })).toMatchObject({
        source: 'PRICING',
        status: 'UNAVAILABLE',
      });
      const broken = memoryEvidence({ failRecord: true });
      expect(yield* issueFor('VAT_PAYER', broken.evidence)).toMatchObject({
        retryable: true,
        source: 'TAX_STATE',
        status: 'UNAVAILABLE',
      });
      expect(broken.rows.size).toBe(0);
    }),
  );

  it.effect('refuses a customer session as the first hop and a candidate outside the trusted scope', () =>
    Effect.gen(function* refused() {
      const { evidence } = memoryEvidence();
      expect(yield* issueFor('VAT_PAYER', evidence, { ports: { trusted: customerSession } })).toMatchObject({
        reason: 'ACTOR_MISMATCH',
        status: 'REJECTED',
      });
      expect(
        yield* issueFor('VAT_PAYER', evidence, { ports: { trusted: { ...guestWorkload, tenantId: 'other' } } }),
      ).toMatchObject({ reason: 'NOT_VISIBLE_IN_SCOPE', status: 'REJECTED' });
    }),
  );

  it.effect('states the Tax of a line as TAX rounded it, so NET plus Tax is exactly the GROSS line (w81)', () =>
    Effect.gen(function* rounded() {
      const { evidence } = memoryEvidence();
      // 10.03 x 21 % = 2.1063: TAX rounds the unit's Tax to 2.11 and the line states exactly that, not a re-derived one.
      expect(yield* issueFor('VAT_PAYER', evidence, { amount: '10.03' })).toMatchObject({
        lines: [{ amount: '12.14', netAmount: '10.03', occurrenceId: 'o1', taxAmount: '2.11' }],
        status: 'GROSS_BASIS',
      });
      // 0.01 x 21 % = 0.0021 rounds to 0: the line is its NET, never a cent invented for the Tax.
      expect(yield* issueFor('VAT_PAYER', evidence, { amount: '0.01' })).toMatchObject({
        lines: [{ amount: '0.01', netAmount: '0.01', taxAmount: '0' }],
        status: 'GROSS_BASIS',
      });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('names different lines by a different reference', () =>
    Effect.gen(function* distinct() {
      const { evidence } = memoryEvidence();
      const first = yield* issueFor('VAT_PAYER', evidence, { amount: '1000' });
      const second = yield* issueFor('VAT_PAYER', evidence, { amount: '2000' });
      expect(first).toMatchObject({ status: 'GROSS_BASIS' });
      expect(second).toMatchObject({ lines: [{ amount: '2420' }], status: 'GROSS_BASIS' });
      expect(
        first.status === 'GROSS_BASIS' && second.status === 'GROSS_BASIS' && first.evidenceRef !== second.evidenceRef,
      ).toBe(true);
    }).pipe(withStandInDatabaseClock),
  );
});

const askWith = (
  evidence: GrossBasisEvidencePorts,
  answer: { readonly evidenceRef: string; readonly validUntil: DateTime.Utc },
  overrides: Partial<{
    candidateDigest: string;
    holder: typeof guestSubject | typeof retailVerifiedSubject;
    validUntil: DateTime.Utc;
  }> = {},
) =>
  verifyGrossPurchasePurposeBasis(
    {
      candidateDigest,
      evidenceRef: answer.evidenceRef,
      holder: guestSubject,
      validUntil: answer.validUntil,
      ...overrides,
    },
    evidence,
  );

describe('TAX verifies the GROSS basis it stated for the caller that holds only the reference', () => {
  const issued = Effect.gen(function* issuedBasis() {
    const store = memoryEvidence();
    const answer = yield* grossBasisOrDie(yield* issueFor('VAT_PAYER', store.evidence));
    return { answer, evidence: store.evidence, rows: store.rows };
  });

  it.effect('answers CURRENT with TAX own statement while it is valid, and repeats it identically', () =>
    Effect.gen(function* current() {
      const { answer, evidence } = yield* issued;
      const verified = yield* askWith(evidence, answer);
      expect(verified).toMatchObject({
        candidateDigest,
        evidenceRef: answer.evidenceRef,
        holder: guestSubject,
        lines: [{ amount: '1210', occurrenceId: 'o1' }],
        status: 'CURRENT',
      });
      expect(yield* askWith(evidence, answer)).toStrictEqual(verified);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('refuses another holder, another candidate, another validity and an unknown reference alike', () =>
    Effect.gen(function* wrong() {
      const { answer, evidence } = yield* issued;
      const notIssued = { reason: 'NOT_ISSUED_FOR_THIS', status: 'NOT_CURRENT' };
      expect(yield* askWith(evidence, answer, { holder: retailVerifiedSubject })).toStrictEqual(notIssued);
      expect(yield* askWith(evidence, answer, { candidateDigest: 'c'.repeat(64) })).toStrictEqual(notIssued);
      expect(
        yield* askWith(evidence, answer, { validUntil: DateTime.add(answer.validUntil, { seconds: 60 }) }),
      ).toStrictEqual(notIssued);
      expect(
        yield* askWith(evidence, { evidenceRef: `tax:gross-basis:${'0'.repeat(64)}`, validUntil: answer.validUntil }),
      ).toStrictEqual(notIssued);
      expect(grossBasisHolderHash(guestSubject)).not.toBe(grossBasisHolderHash(retailVerifiedSubject));
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('refuses an expired statement and states an outage of its record as unavailable', () =>
    Effect.gen(function* expired() {
      const { answer, evidence } = yield* issued;
      yield* TestClock.adjust('301 seconds');
      expect(yield* askWith(evidence, answer)).toStrictEqual({ reason: 'EXPIRED', status: 'NOT_CURRENT' });
      const broken = memoryEvidence({ failFind: true });
      expect(yield* askWith(broken.evidence, answer)).toStrictEqual({ retryable: true, status: 'UNAVAILABLE' });
    }).pipe(withStandInDatabaseClock),
  );
});

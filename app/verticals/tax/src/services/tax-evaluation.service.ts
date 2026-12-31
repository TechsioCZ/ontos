import type { OperationalScope } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import { DateTime, Effect, Match, Option } from 'effect';

import type { ApplicableTaxRuleSetResponse } from '../../shared/apis/applicable-tax-rule-set.ts';
import type { TaxEvaluationResponse } from '../../shared/apis/tax-evaluation.ts';
import type { SellerVatRegimeAtInstantResponseContract } from '@app/tax-contracts/domain/seller-vat-regime-contracts';
import type { TaxForeignEvidenceOrigin } from '@app/tax-contracts/domain/tax-evaluation-contracts';
import { projectCustomerSafeTax } from '../domain/customer-safe-tax-projection.ts';
import { evaluateWithBoundedRetry } from '../domain/tax-evaluation-attempt.ts';
import type { TaxEvaluationStateTokens } from '../domain/tax-evaluation-attempt.ts';
import { taxEvaluationRequestRejections } from '../domain/tax-evaluation-request.ts';
import type { TaxEvaluationRequest, TaxEvaluationRequestRejectionReason } from '../domain/tax-evaluation-request.ts';
import { evaluateProspectiveLaunchTax, requiredTaxClassificationCodes } from '../domain/tax-evaluation.ts';
import type { TaxEvaluationOwnState, TaxEvaluationVerdict } from '../domain/tax-evaluation.ts';
import { TaxStateIndeterminateSchema } from '../domain/tax-non-success-outcome.ts';
import type { TaxOutcome } from '../domain/tax-outcome.ts';
import { TaxEvaluationTimeSchema } from '@app/tax-contracts/domain/tax-kernel/tax-time';
import type { TaxEvaluationTime } from '@app/tax-contracts/domain/tax-kernel/tax-time';
import { sellerVatRegimeDeclarationsForScope } from './seller-vat-regime-declaration.service.ts';
import type { SellerVatRegimeDeclarations } from './seller-vat-regime-declaration.service.ts';
import { taxGovernedReadsForScope } from './tax-governed-read.service.ts';
import type { TaxGovernedReads } from './tax-governed-read.service.ts';
import { taxMeaningFingerprint } from './tax-governance-fingerprint.ts';
import { unavailable } from './tax-governance-persistence.ts';
import type { PersistenceUnavailable, ScopedTransaction } from './tax-governance-persistence.ts';

/**
 * Origin of the foreign owner facts of an evaluation. By default Pricing, Catalog, Shipping and place facts are
 * caller-supplied owner evidence, checked only for permission and structural binding (human decision A on #907). Only the
 * prospective merchandise Tax of a purchase candidate states `OWNER_VERIFIED` (#892, #1958), and only when TAX itself
 * verified or fetched every input with its owner; the generic evaluation Read and the final Order Tax never pass it.
 */
const DEFAULT_FOREIGN_EVIDENCE_ORIGIN = 'CALLER_SUPPLIED_UNVERIFIED' as const;

/** Prospective TAX evaluation bound to one scoped transaction. */
export interface TaxEvaluations {
  /** None when the purchase is not visible in the trusted Tenant and Selling Legal Entity scope. */
  readonly evaluate: (
    request: TaxEvaluationRequest,
    foreignEvidenceOrigin?: TaxForeignEvidenceOrigin,
  ) => Effect.Effect<Option.Option<TaxEvaluationResponse>, PersistenceUnavailable>;
}

/** TAX's own state read by one attempt, kept with the full read evidence. */
interface ObservedTaxState {
  readonly ruleSets: ReadonlyMap<string, ApplicableTaxRuleSetResponse>;
  readonly seller: SellerVatRegimeAtInstantResponseContract;
}

const isDeclaredVatPayer = (seller: SellerVatRegimeAtInstantResponseContract) =>
  Match.value(seller.selection).pipe(
    Match.tag('DECLARED', ({ regime }) => regime === 'VAT_PAYER'),
    Match.tag('NOT_DECLARED', () => false),
    Match.exhaustive,
  );

const sellerVatRegimeOf = (
  seller: SellerVatRegimeAtInstantResponseContract,
): TaxEvaluationOwnState['sellerVatRegime'] =>
  Match.value(seller.selection).pipe(
    Match.tag('DECLARED', ({ declarationRevisionRef, regime }) => ({
      _tag: 'DECLARED' as const,
      declarationRevisionRef,
      regime,
    })),
    Match.tag('NOT_DECLARED', () => ({ _tag: 'NOT_DECLARED' as const })),
    Match.exhaustive,
  );

const ownStateOf = ({ ruleSets, seller }: ObservedTaxState): TaxEvaluationOwnState => ({
  ruleSets: new Map(
    [...ruleSets].map(([code, ruleSet]) => [
      code,
      {
        applicable: ruleSet.applicable.map((revision) => ({
          ratePercent: revision.ratePercent,
          revisionNumber: revision.revisionNumber,
          taxRuleId: revision.taxRuleRef.resourceId,
          treatmentCategory: revision.treatmentCategory,
        })),
        outcome: ruleSet.outcome,
      },
    ]),
  ),
  sellerVatRegime: sellerVatRegimeOf(seller),
});

const tokensOf = ({ ruleSets, seller }: ObservedTaxState): TaxEvaluationStateTokens => ({
  ruleSets: new Map(
    [...ruleSets].map(([code, ruleSet]) => [
      code,
      { outcome: ruleSet.outcome, setFingerprint: ruleSet.completeness.setFingerprint },
    ]),
  ),
  seller: { headRevision: seller.headRevision, setFingerprint: seller.completeness.setFingerprint },
});

const evidenceOf = (
  state: ObservedTaxState,
  request: TaxEvaluationRequest,
  taxEvaluationTime: TaxEvaluationTime,
  foreignEvidenceOrigin: TaxForeignEvidenceOrigin,
) => ({
  eligibility: {
    foreignEvidenceOrigin,
    observation: request.eligibility ?? { _tag: 'NOT_ESTABLISHED' as const },
  },
  foreignEvidenceOrigin,
  ruleSets: [...state.ruleSets].map(([taxClassificationCode, { completeness, outcome }]) => ({
    outcome,
    predicateFingerprint: completeness.predicateFingerprint,
    rowCount: completeness.rowCount,
    setFingerprint: completeness.setFingerprint,
    taxClassificationCode,
  })),
  sellerVatRegime: {
    headRevision: state.seller.headRevision,
    selectedFor: request.taxRelevantTime,
    selection: state.seller.selection,
    setFingerprint: state.seller.completeness.setFingerprint,
  },
  taxEvaluationTime,
  taxRelevantTime: request.taxRelevantTime,
});

type TaxEvaluationEvidence = Extract<TaxEvaluationResponse, { readonly _tag: 'EVALUATED' }>['evidence'];

const evaluated = (outcome: TaxOutcome, request: TaxEvaluationRequest, evidence: TaxEvaluationEvidence) => ({
  _tag: 'EVALUATED' as const,
  customerSafe: projectCustomerSafeTax(outcome, request.decompositionNeed),
  evidence,
  outcome,
});

/** Tenant and Selling Legal Entity come from the trusted Operational Scope; the payload must name the same (#950 F24). */
export const visibleInScope = (scope: OperationalScope, { purchase }: Pick<TaxEvaluationRequest, 'purchase'>) =>
  scope.legalEntityId !== undefined &&
  purchase.tenantId === scope.tenantId &&
  purchase.sellingLegalEntityRef === scope.legalEntityId;

/** The two owner reads one evaluation observes; production binds both to the same scoped transaction. */
export interface TaxEvaluationReads {
  readonly declarations: Pick<SellerVatRegimeDeclarations, 'atInstant'>;
  readonly governed: Pick<TaxGovernedReads, 'applicableTaxRuleSet'>;
}

/** Prospective evaluation over the given owner reads; every attempt re-observes both through them (#942 F17-F19). */
export const taxEvaluationFromReads = (
  { declarations, governed }: TaxEvaluationReads,
  scope: OperationalScope,
): TaxEvaluations => {
  const ruleSetFor = (taxClassificationCode: string, request: TaxEvaluationRequest) =>
    governed
      .applicableTaxRuleSet({
        jurisdiction: 'CZ_DOMESTIC',
        taxClassificationCode,
        taxRelevantTime: request.taxRelevantTime,
      })
      .pipe(Effect.map((ruleSet) => [taxClassificationCode, ruleSet] as const));

  const evaluate: TaxEvaluations['evaluate'] = Effect.fn('taxEvaluations.evaluate')(function* evaluateEffect(
    request,
    foreignEvidenceOrigin = DEFAULT_FOREIGN_EVIDENCE_ORIGIN,
  ) {
    if (!visibleInScope(scope, request)) {
      return Option.none();
    }
    // Trusted server operation time; the caller never supplies Tax Evaluation Time (#941 F1, F3).
    const taxEvaluationTime = TaxEvaluationTimeSchema.make(yield* trustedNow.pipe(Effect.mapError(unavailable)));
    // A future Tax-Relevant Time has no complete authoritative rule state yet (#942 F22).
    const rejections: readonly TaxEvaluationRequestRejectionReason[] = [
      ...taxEvaluationRequestRejections(request),
      ...(DateTime.isGreaterThan(request.taxRelevantTime, taxEvaluationTime)
        ? (['FUTURE_TAX_RELEVANT_TIME'] as const)
        : []),
    ];
    const [firstRejection, ...otherRejections] = rejections;
    if (firstRejection !== undefined) {
      return Option.some({
        _tag: 'TAX_EVALUATION_REQUEST_REJECTED' as const,
        reasons: [firstRejection, ...otherRejections],
      });
    }
    const codes = requiredTaxClassificationCodes(request);
    // Seller VAT Regime at the Tax-Relevant Time, read first; rule meaning at Tax-Relevant Time, read only for a
    // DECLARED VAT_PAYER seller. A NON_PAYER or NOT_DECLARED seller makes no rule reads (Unit 10 C; #942 F21).
    const observe = Effect.gen(function* observeTaxState() {
      const sellerOption = yield* declarations.atInstant({ instant: request.taxRelevantTime });
      const seller = yield* Effect.fromOption(sellerOption, unavailable);
      const ruleSets = isDeclaredVatPayer(seller)
        ? new Map(yield* Effect.forEach(codes, (code) => ruleSetFor(code, request), { concurrency: 1 }))
        : new Map<string, ApplicableTaxRuleSetResponse>();
      return { ruleSets, seller };
    });
    const run = yield* evaluateWithBoundedRetry({
      evaluate: (state: ObservedTaxState): TaxEvaluationVerdict =>
        evaluateProspectiveLaunchTax(request, ownStateOf(state), {
          fingerprint: taxMeaningFingerprint,
          taxEvaluationTime,
        }),
      observe,
      tokensOf,
    });
    const attempts = { attempts: run.attempts, discarded: run.discarded };
    return run.published.pipe(
      Option.match({
        // Exhausted: the approved indeterminate outcome, never the last candidate (#942 F19).
        onNone: () =>
          evaluated(TaxStateIndeterminateSchema.make({}), request, {
            ...evidenceOf(run.lastObserved, request, taxEvaluationTime, foreignEvidenceOrigin),
            ...attempts,
            exhausted: 'EVALUATION_RACE_UNRESOLVED' as const,
          }),
        onSome: ({ output, state }) =>
          evaluated(output.outcome, request, {
            ...evidenceOf(state, request, taxEvaluationTime, foreignEvidenceOrigin),
            ...attempts,
            ...Option.match(output.notDeterminedBecause, {
              onNone: () => ({}),
              onSome: (notDeterminedBecause) => ({ notDeterminedBecause }),
            }),
          }),
      }),
      Option.some,
    );
  });

  return Object.freeze({ evaluate });
};

export const taxEvaluationForScope = (transaction: ScopedTransaction, scope: OperationalScope): TaxEvaluations =>
  taxEvaluationFromReads(
    {
      declarations: sellerVatRegimeDeclarationsForScope(transaction, scope),
      governed: taxGovernedReadsForScope(transaction, scope),
    },
    scope,
  );

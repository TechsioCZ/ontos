import { executeSelectionEvidenceWithAuthorization } from '@app/catalog/api/client';
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import type { CatalogSelectionOwnerAssessmentResult } from '@app/catalog/domain/catalog-selection-owner-contract';
import type { OperationalScope } from '@app/core-runtime';
import { Context, Effect, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { PricingCatalogSelectionUnavailable } from '../../shared/domain/pricing-catalog-selection-unavailable.ts';
import { acquireOwnerGatewayConnection } from './owner-gateway-connection.ts';
import type {
  CatalogSelectionOperationRequirement,
  OwnerGatewayConnectionAcquire,
} from './owner-gateway-connection.ts';

type SelectionEvidenceRequest = Parameters<typeof executeSelectionEvidenceWithAuthorization>[0];
type SelectionEvidenceEffect = ReturnType<typeof executeSelectionEvidenceWithAuthorization>;
type SelectionEvidenceResponse =
  SelectionEvidenceEffect extends Effect.Effect<infer Success, unknown, unknown> ? Success : never;
type SelectionEvidenceFailure =
  SelectionEvidenceEffect extends Effect.Effect<unknown, infer Failure, unknown> ? Failure : never;
type SelectionEvidenceExecutor = (
  payload: SelectionEvidenceRequest,
  credential: Redacted.Redacted,
  requestCorrelation: string,
  options: { readonly baseUrl: URL; readonly compositionRevision: string },
) => Effect.Effect<SelectionEvidenceResponse, SelectionEvidenceFailure>;

/**
 * The question Pricing asks Catalog: PRICING is readiness of a selection for a price decision; PRICE_SOURCE_ASSERTION
 * is only whether a Price an external source asserts names an existing, not retired Product and its Variant.
 */
export type PricingCatalogSelectionPurpose = Extract<
  SelectionEvidenceRequest['purpose'],
  'PRICE_SOURCE_ASSERTION' | 'PRICING'
>;

/**
 * PRICE_SOURCE_ASSERTION answers only an exact Product and its Variant; a selection that also pins a configuration,
 * package or set is asked the PRICING question, the one main's define-price asks of every selection.
 */
const purposeFor = (
  purpose: PricingCatalogSelectionPurpose,
  selection: CatalogSelection,
): PricingCatalogSelectionPurpose =>
  selection.configuration === undefined &&
  selection.packageOption === undefined &&
  selection.setComposition === undefined
    ? purpose
    : 'PRICING';

export interface CatalogSelectionAssessmentPort {
  readonly assess: (
    selection: CatalogSelection,
  ) => Effect.Effect<CatalogSelectionOwnerAssessmentResult, PricingCatalogSelectionUnavailable>;
}

class CatalogSelectionAssessmentService extends Context.Service<
  CatalogSelectionAssessmentService,
  CatalogSelectionAssessmentPort
>()('@app/pricing/integrations/catalog-selection-evidence/CatalogSelectionAssessmentService') {}

const sameSelection = Schema.toEquivalence(CatalogSelectionSchema);

export const executeSelectionEvidence: SelectionEvidenceExecutor = (payload, credential, requestCorrelation, options) =>
  executeSelectionEvidenceWithAuthorization(payload, Redacted.value(credential), requestCorrelation, options);

const unavailable = (reason: string, cause?: unknown): PricingCatalogSelectionUnavailable => {
  const failure = new PricingCatalogSelectionUnavailable({
    code: 'pricing_catalog_selection_unavailable',
    reason,
    retryable: true,
  });
  return cause === undefined ? failure : Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
};

const assessmentMatchesRequest = (
  assessment: CatalogSelectionOwnerAssessmentResult,
  selection: CatalogSelection,
  purpose: PricingCatalogSelectionPurpose,
): boolean => {
  if ('status' in assessment) {
    return assessment.purpose === purpose && sameSelection(assessment.selection, selection);
  }
  if (assessment.kind === 'NOT_FOUND') {
    return sameSelection(assessment.requested, selection);
  }
  if (assessment.kind === 'NOT_CATALOG_OWNED') {
    return assessment.purpose === purpose && sameSelection(assessment.selection, selection);
  }
  if (assessment.kind === 'UNVERIFIABLE_OWNER_EVIDENCE') {
    return sameSelection(assessment.selection, selection);
  }
  return true;
};

interface CatalogSelectionAssessmentContext {
  readonly compositionRevision: string;
  readonly legalEntityId: string;
  readonly operationRequirementKey: CatalogSelectionOperationRequirement;
  readonly purpose: PricingCatalogSelectionPurpose;
  readonly requestCorrelation: string;
  readonly scope: OperationalScope;
}

export const makeCatalogSelectionAssessmentPort = (dependencies: {
  readonly acquire: OwnerGatewayConnectionAcquire;
  readonly context: CatalogSelectionAssessmentContext;
  readonly execute: SelectionEvidenceExecutor;
}): CatalogSelectionAssessmentPort =>
  CatalogSelectionAssessmentService.of({
    assess: (selection) => {
      const purpose = purposeFor(dependencies.context.purpose, selection);
      return dependencies
        .acquire({
          audience: 'catalog',
          compositionRevision: dependencies.context.compositionRevision,
          conditionalRead: {
            input: { purpose, selection },
            kind: 'CATALOG_SELECTION',
            operationRequirementKey: dependencies.context.operationRequirementKey,
          },
          legalEntityScope: 'tenant',
          requestCorrelation: dependencies.context.requestCorrelation,
          scope: dependencies.context.scope,
        })
        .pipe(
          Effect.flatMap(({ baseUrl, credential }) =>
            dependencies.execute({ purpose, selection }, credential, dependencies.context.requestCorrelation, {
              baseUrl,
              compositionRevision: dependencies.context.compositionRevision,
            }),
          ),
          Effect.mapError((cause) =>
            Schema.is(PricingCatalogSelectionUnavailable)(cause)
              ? cause
              : unavailable('Catalog selection assessment is unavailable', cause),
          ),
          Effect.tap((response) =>
            'status' in response.evidence && response.evidence.status === 'VALID' && response.missingRoles.length === 0
              ? Effect.void
              : Effect.logInfo('Pricing Catalog selection did not validate', {
                  missingRoles: response.missingRoles,
                  outcome: 'status' in response.evidence ? response.evidence.status : response.evidence.kind,
                  productId: selection.productRef.resourceId,
                  requestCorrelation: dependencies.context.requestCorrelation,
                  variantId: selection.variantRef.resourceId,
                }).pipe(Effect.ignoreCause),
          ),
          Effect.flatMap((response) => {
            if (!assessmentMatchesRequest(response.evidence, selection, purpose)) {
              return Effect.fail(unavailable('Catalog returned an assessment for a different selection or purpose'));
            }
            if (
              'status' in response.evidence &&
              response.evidence.status === 'VALID' &&
              response.missingRoles.length > 0
            ) {
              return Effect.fail(unavailable('Catalog returned incomplete evidence for a VALID selection assessment'));
            }
            return Effect.succeed(response.evidence);
          }),
        );
    },
  });

export const catalogSelectionAssessmentPortFromEnvironment = Effect.fn('catalogSelectionAssessmentPortFromEnvironment')(
  function* catalogSelectionAssessmentPortFromEnvironment(
    context: CatalogSelectionAssessmentContext,
    execute: SelectionEvidenceExecutor = executeSelectionEvidence,
  ): Effect.fn.Return<CatalogSelectionAssessmentPort, never, SecureRandom.SecureRandom> {
    const crypto = yield* SecureRandom.SecureRandom;
    return makeCatalogSelectionAssessmentPort({
      acquire: (input) => acquireOwnerGatewayConnection(input, crypto),
      context,
      execute,
    });
  },
);

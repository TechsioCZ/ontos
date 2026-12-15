import { stageScopeOf } from '@app/core-runtime/install/stage-context-bootstrap';
import { DateTime, Effect, Schema } from 'effect';

import { installOperationalScope } from '../../../packages/core-runtime/src/db/scoped-transaction.ts';
import type { CoreDatabaseExecutor } from '../../../packages/core-runtime/src/db/types.ts';
import { ASSORTMENT_CANONICAL_REFERENCES } from '../../../verticals/assortment/shared/domain/canonical-references.ts';
import {
  AssortmentGuestPurchaseContextSchema,
  AssortmentOwnerResourceRefSchema,
  AssortmentTrustedCommerceContextSchema,
  CatalogProductRefSchema,
} from '../../../verticals/assortment/shared/domain/decision-contracts.ts';
import type { AssortmentCommercialScopeSchema } from '../../../verticals/assortment/shared/domain/decision-contracts.ts';
import {
  AssortmentOrdinaryResolutionInputSchema,
  resolveAssortmentOrdinary,
} from '../../../verticals/assortment/shared/domain/ordinary-resolution.ts';
import type { DecisionSetReadTransaction } from '../../../verticals/assortment/src/services/decision-set-reader.ts';
import { readGuestDecisionSetSnapshot } from '../../../verticals/assortment/src/services/discovery-build-decisions.ts';
import { readDiscoveryOmissionSeal } from './commerce-search-discovery-seal.mts';

interface Products {
  readonly commercialScope: Required<typeof AssortmentCommercialScopeSchema.Encoded>;
  readonly hiddenProductId: string;
  readonly limitProductIds: readonly string[];
  readonly permittedProductId: string;
  readonly tenantId: string;
}
type Stage = 0 | 1 | 2;
const customerContext = 'commerce.customer-context';
const decodeContext = Schema.decodeUnknownEffect(
  Schema.toType(
    Schema.Struct({
      subject: AssortmentGuestPurchaseContextSchema,
      trustedContext: Schema.Struct({
        ...AssortmentTrustedCommerceContextSchema.fields,
        commerceMarketRef: AssortmentOwnerResourceRefSchema,
        storefrontRef: AssortmentOwnerResourceRefSchema,
      }),
    }),
  ),
);
const decodeResolution = Schema.decodeUnknownEffect(Schema.toType(AssortmentOrdinaryResolutionInputSchema));
const decodeProduct = Schema.decodeUnknownEffect(CatalogProductRefSchema);
const failure = () => new Error('D24 Guest: unverified Assortment omission decisions');

/** An omitted hit is not itself proof of a conflict. Resolve the whole fixture on one current owner snapshot. */
export const checkDiscoveryOmissions = Effect.fnUntraced(function* checkDiscoveryOmissions(
  transaction: DecisionSetReadTransaction,
  input: Products & { readonly basisKey: string; readonly policyEpoch: string },
  omitted: Stage,
) {
  const { commercialScope, hiddenProductId, limitProductIds, permittedProductId, tenantId } = input;
  const ids = [...limitProductIds, hiddenProductId, permittedProductId];
  if (limitProductIds.length !== 6 || new Set(ids).size !== ids.length) {
    return yield* Effect.fail(failure());
  }
  const context = yield* decodeContext({
    subject: {
      guestEvidence: {
        evidenceRef: {
          moduleId: customerContext,
          resourceId: input.basisKey,
          resourceType: 'commerce.customer-context.guest-material-basis',
          tenantId,
        },
        ownerModuleId: customerContext,
      },
      kind: 'GUEST_PURCHASE_CONTEXT',
    },
    trustedContext: { ...commercialScope, operationTime: yield* DateTime.now, tenantId },
  });
  const snapshot = yield* readGuestDecisionSetSnapshot(transaction, context, 'OBSERVED');
  if (snapshot.policyEpoch !== input.policyEpoch || snapshot.validUntil !== undefined) {
    return yield* Effect.fail(failure());
  }
  for (const [index, resourceId] of ids.entries()) {
    const productRef = yield* decodeProduct({ ...ASSORTMENT_CANONICAL_REFERENCES.product, resourceId, tenantId });
    const { candidates, completeness, factCurrentness, query } = yield* snapshot.proveProduct(productRef);
    const resolution = resolveAssortmentOrdinary(
      yield* decodeResolution({
        candidates,
        completeness,
        decisionPurpose: query.decisionPurpose,
        factCurrentness,
        subject: query.subject,
        target: { kind: 'PRODUCT', productRef },
        tenantId: query.tenantId,
        trustedContext: query.trustedContext,
      }),
    );
    const expectedConflict = (index === 0 && omitted >= 1) || (index === 2 && omitted === 2);
    const expectedOutcome = index < limitProductIds.length ? 'ELIGIBLE' : 'INELIGIBLE';
    if (
      expectedConflict
        ? resolution.kind !== 'CONFIGURATION_CONFLICT'
        : resolution.kind !== 'RESOLVED' || resolution.outcome !== expectedOutcome
    ) {
      return yield* Effect.fail(failure());
    }
  }
  return snapshot.policyEpoch;
}, Effect.mapError(failure));

/** Only the disposable fixture's observer can read Assortment's routine. The actual responses still come from D24. */
export const observeDiscoveryOmissions = (
  input: Products &
    Parameters<typeof readDiscoveryOmissionSeal>[0] & {
      readonly executor: CoreDatabaseExecutor;
      readonly principalId: string;
    },
) =>
  Effect.fnUntraced(function* observe(omitted: Stage) {
    const { legalEntityId, principalId, tenantId } = input;
    const scope = yield* stageScopeOf({ legalEntityId, principalId, tenantId });
    const seal = yield* readDiscoveryOmissionSeal(input);
    return yield* input.executor.transaction((transaction) =>
      installOperationalScope(transaction, scope).pipe(
        Effect.flatMap((scoped) => checkDiscoveryOmissions(scoped, { ...input, ...seal }, omitted)),
      ),
    );
  }, Effect.mapError(failure));

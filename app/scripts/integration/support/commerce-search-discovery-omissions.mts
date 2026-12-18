import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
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
import { readDiscoveryOmissionSeal, readDiscoveryVisibilitySeal } from './commerce-search-discovery-seal.mts';
import type { VisibilityRoster } from './commerce-search-discovery-seal.mts';

/** The discovery fixture's transactions install their scope with no owner database identity enrolled. */
const FIXTURE_DATABASE_IDENTITY_ENROLLMENT = defineDatabaseIdentityEnrollment([]);

interface Context {
  readonly commercialScope: Required<typeof AssortmentCommercialScopeSchema.Encoded>;
  readonly tenantId: string;
}
interface Products extends Context {
  readonly hiddenProductId: string;
  readonly limitProductIds: readonly string[];
  readonly permittedProductId: string;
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

type Evidence = Context & { readonly basisKey: string; readonly policyEpoch: string };
const checkDecisions = Effect.fnUntraced(function* checkDecisions(
  transaction: DecisionSetReadTransaction,
  input: Evidence,
  { deniedProductIds, eligibleProductIds }: VisibilityRoster,
  omitted: Stage,
) {
  const { commercialScope, tenantId } = input;
  const ids = [...eligibleProductIds, ...deniedProductIds];
  if (new Set(ids).size !== ids.length) {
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
    const expectedOutcome = index < eligibleProductIds.length ? 'ELIGIBLE' : 'INELIGIBLE';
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

export const checkDiscoveryOmissions = (
  transaction: DecisionSetReadTransaction,
  input: Products & Evidence,
  omitted: Stage,
) =>
  input.limitProductIds.length === 6
    ? checkDecisions(
        transaction,
        input,
        {
          deniedProductIds: [input.hiddenProductId, input.permittedProductId],
          eligibleProductIds: input.limitProductIds,
        },
        omitted,
      )
    : Effect.fail(failure());

export const checkDiscoveryGuestVisibility = (
  transaction: DecisionSetReadTransaction,
  input: Evidence & VisibilityRoster,
) => checkDecisions(transaction, input, input, 0);

type Observer = Context & {
  readonly executor: CoreDatabaseExecutor;
  readonly legalEntityId: string;
  readonly principalId: string;
};

/** Only the disposable fixture's observer can read Assortment's routine. */
const observe = Effect.fnUntraced(function* observe(
  input: Observer,
  readSeal: Effect.Effect<{ basisKey: string; policyEpoch: string }, Error>,
  verify: (transaction: DecisionSetReadTransaction, seal: Evidence) => ReturnType<typeof checkDecisions>,
) {
  const { legalEntityId, principalId, tenantId } = input;
  const scope = yield* stageScopeOf({ legalEntityId, principalId, tenantId });
  const seal = yield* readSeal;
  return yield* input.executor.transaction((transaction) =>
    installOperationalScope(transaction, scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT).pipe(
      Effect.flatMap((scoped) => verify(scoped, { ...input, ...seal })),
    ),
  );
}, Effect.mapError(failure));

export const observeDiscoveryOmissions =
  (input: Observer & Products & Parameters<typeof readDiscoveryOmissionSeal>[0]) => (omitted: Stage) =>
    observe(
      input,
      Effect.suspend(() => readDiscoveryOmissionSeal(input)),
      (transaction, evidence) => checkDiscoveryOmissions(transaction, { ...input, ...evidence }, omitted),
    );

export const observeDiscoveryGuestVisibility = (input: Observer & Parameters<typeof readDiscoveryVisibilitySeal>[0]) =>
  observe(input, readDiscoveryVisibilitySeal(input), (transaction, evidence) =>
    checkDiscoveryGuestVisibility(transaction, { ...input, ...evidence }),
  );

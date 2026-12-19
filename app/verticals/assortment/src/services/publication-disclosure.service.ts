import type {
  PublicationDisclosureOutcome,
  PublicationDisclosurePosition,
  PublicationDisclosureRequest,
  PublicationDisclosureResponse,
} from '@app/assortment-contracts/publication-disclosure';
import type { AssortmentProductClassificationBatchV1Response } from '@app/catalog/api/assortment-product-classification-batch-v1';
import { OperationContextUnavailable, defineScopedRoutine } from '@app/core-runtime';
import type { ReadServiceFactory } from '@app/core-runtime';
import { readScopedAdmittedWorkload } from '@app/core-runtime/access/enforcement';
import { DateTime, Effect, Option, Schema } from 'effect';

import { ASSORTMENT_CANONICAL_REFERENCES } from '../../shared/domain/canonical-references.ts';
import {
  AssortmentTrustedCommerceContextSchema,
  CatalogProductRefSchema,
} from '../../shared/domain/decision-contracts.ts';
import type {
  AssortmentCandidate,
  AssortmentTrustedCommerceContext,
  CatalogProductRef,
} from '../../shared/domain/decision-contracts.ts';
import {
  resolveAssortmentSharedCategoryVisibility,
  resolveAssortmentSharedProductVisibility,
  resolveAssortmentSharedVariantPurchase,
} from '../../shared/domain/ordinary-resolution.ts';
import type { AssortmentSharedVisibility } from '../../shared/domain/ordinary-resolution.ts';
import type { AssortmentCategoryClassification } from '../../shared/domain/ports/owner-evidence.ts';
import { materializeOrdinaryCandidate, unavailable } from './decision-set-reader.ts';
import { admits, candidateRow, isCanonicalBinding, StoredBindingSchema } from './guest-candidates.ts';
import { guestCategoryClassification } from './guest-visibility-proofs.ts';

const PublicationBindingSchema = Schema.Struct({
  ...StoredBindingSchema.fields,
  legalEntityId: StoredBindingSchema.fields.bindingId,
});
type PublicationBinding = typeof PublicationBindingSchema.Type;

const PublicationStateSchema = Schema.Struct({
  bindings: Schema.Array(PublicationBindingSchema),
  generation: Schema.OptionFromNullOr(Schema.String.check(Schema.isUUID())),
  nextBoundary: Schema.OptionFromNullOr(Schema.DateTimeUtcFromString),
});

const readPublicationVisibilityRules = defineScopedRoutine({
  name: 'read_publication_visibility_rules',
  ownerModuleKey: 'commerce.assortment',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'jsonb' },
  ],
  resultSchema: Schema.Struct({ payload: Schema.Unknown }),
  routineKey: 'publication-disclosure.read-rules',
  schema: 'assortment',
});

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

const PublicationRulePurposeSchema = Schema.Literals(['PURCHASE', 'VISIBILITY']);
type PublicationRulePurpose = typeof PublicationRulePurposeSchema.Type;

/** PURCHASE rules answer a purchase question; every other request, the change position included, reads VISIBILITY. */
export const publicationRulePurpose = ({ kind }: PublicationDisclosureRequest): PublicationRulePurpose =>
  kind === 'purchase' ? 'PURCHASE' : 'VISIBILITY';

/** The rules of the named sellers as one snapshot; a change request names none and reads only the positions. */
export const publicationRulesOver = (transaction: Pick<ScopedTransaction, 'invoke'>) => ({
  readRules: Effect.fn('AssortmentPublicationDisclosure.readRules')(function* readRules(
    sellingLegalEntityIds: readonly string[],
    operationTime: DateTime.Utc,
    purpose: PublicationRulePurpose = 'VISIBILITY',
  ) {
    const [row] = yield* transaction
      .invoke(readPublicationVisibilityRules, [
        { operationTime: DateTime.formatIso(operationTime), purpose, sellingLegalEntityIds },
      ])
      .pipe(Effect.mapError(unavailable));
    return yield* Schema.decodeUnknownEffect(PublicationStateSchema)(row?.payload).pipe(Effect.mapError(unavailable));
  }),
});
/** `storefrontClientAdmitted` is Core's own selection of the enrolled storefront-client branch for this exact scope. */
export type PublicationDisclosureServices = ReturnType<typeof publicationRulesOver> & {
  readonly storefrontClientAdmitted: boolean;
};
export const publicationDisclosureServicesForTransaction: ReadServiceFactory<PublicationDisclosureServices> = (
  transaction,
  scope,
) =>
  readScopedAdmittedWorkload(transaction, scope, 'commerce.storefront-client').pipe(
    Effect.mapError((cause) =>
      Object.defineProperty(
        new OperationContextUnavailable({
          code: 'operation_context_unavailable',
          reason: 'Assortment publication storefront-client admission could not be verified',
        }),
        'cause',
        { value: cause },
      ),
    ),
    Effect.map((storefrontClientAdmitted) => ({ ...publicationRulesOver(transaction), storefrontClientAdmitted })),
  );
export type PublicationDisclosureState = Effect.Success<ReturnType<PublicationDisclosureServices['readRules']>>;

/** The Products whose categories a public rule of the asked Channel needs; none when no category rule can apply. */
export const publicationProductsToClassify = (
  request: PublicationDisclosureRequest,
  state: PublicationDisclosureState,
): readonly string[] => {
  if (request.kind !== 'products' && request.kind !== 'purchase') {
    return [];
  }
  const categoryRuleApplies = state.bindings.some(
    (binding) => String(binding.channelResourceId) === request.channel && String(binding.selectorKind) === 'CATEGORY',
  );
  if (!categoryRuleApplies) {
    return [];
  }
  return request.kind === 'products' ? request.productIds : [request.productId];
};

type PublicationQuestion = Exclude<PublicationDisclosureRequest, { readonly kind: 'changes' }>;

const scopeContext = (
  request: PublicationQuestion,
  scope: PublicationQuestion['scopes'][number],
  tenantId: string,
  operationTime: DateTime.Utc,
) =>
  Schema.decodeUnknownEffect(Schema.toType(AssortmentTrustedCommerceContextSchema))({
    channelRef: { ...ASSORTMENT_CANONICAL_REFERENCES.channel, resourceId: request.channel, tenantId },
    commerceMarketRef: { ...ASSORTMENT_CANONICAL_REFERENCES.market, resourceId: scope.marketId, tenantId },
    operationTime,
    sellingLegalEntityRef: {
      moduleId: 'core.identity',
      resourceId: scope.sellingLegalEntityId,
      resourceType: 'core.identity.legal-entity',
      tenantId,
    },
    storefrontRef: {
      ...ASSORTMENT_CANONICAL_REFERENCES.storefront,
      resourceId: request.storefrontApplicationId,
      tenantId,
    },
    tenantId,
  }).pipe(Effect.mapError(unavailable));

interface ScopeRules {
  readonly candidates: readonly AssortmentCandidate[];
  readonly context: AssortmentTrustedCommerceContext;
}

/** The SHARED rules of each asked commercial scope. One rule that cannot be compared fails the whole read. */
const rulesByScope = Effect.fn('AssortmentPublicationDisclosure.rulesByScope')(function* rulesByScope(
  request: PublicationQuestion,
  state: PublicationDisclosureState,
  tenantId: string,
  operationTime: DateTime.Utc,
) {
  const unrecognised = state.bindings.find((binding) => !isCanonicalBinding(binding, publicationRulePurpose(request)));
  if (unrecognised !== undefined) {
    yield* Effect.logError('A Current Assortment publication Binding is not in the canonical scope form', {
      applicabilityBindingId: unrecognised.bindingId,
      ruleRevisionId: unrecognised.revisionId,
    });
    return yield* unavailable();
  }
  const inScope = (binding: PublicationBinding, scope: PublicationQuestion['scopes'][number]): boolean =>
    String(binding.legalEntityId) === scope.sellingLegalEntityId &&
    String(binding.channelResourceId) === request.channel &&
    admits(binding.marketResourceId, scope.marketId) &&
    admits(binding.storefrontResourceId, request.storefrontApplicationId);
  return yield* Effect.forEach(
    request.scopes,
    Effect.fnUntraced(function* materializeScope(scope) {
      const context = yield* scopeContext(request, scope, tenantId, operationTime);
      const candidates = yield* Effect.forEach(
        state.bindings.filter((binding) => inScope(binding, scope)),
        (binding) =>
          materializeOrdinaryCandidate(
            { tenantId: context.tenantId, trustedContext: context },
            candidateRow(binding),
          ).pipe(Effect.map(({ candidate }) => candidate)),
        { concurrency: 1 },
      );
      return { candidates, context } satisfies ScopeRules;
    }),
    { concurrency: 1 },
  );
});

/** Every scope must admit; one confirmed refusal outweighs what cannot be proved elsewhere. */
const disclosureOf = (outcomes: readonly AssortmentSharedVisibility[]): PublicationDisclosureOutcome => {
  if (outcomes.includes('NOT_ADMITTED')) {
    return 'NOT_DISCLOSED';
  }
  return outcomes.includes('UNPROVABLE') ? 'INDETERMINATE' : 'DISCLOSED';
};

type ClassificationObservation = Extract<
  AssortmentProductClassificationBatchV1Response,
  { readonly operation: 'OBSERVE' }
>['observation'];

/** Catalog's proven classification of one Product; anything less is none, never an empty one. */
const classificationOf = Effect.fn('AssortmentPublicationDisclosure.classificationOf')(function* classificationOf(
  observation: ClassificationObservation | undefined,
  productRef: CatalogProductRef,
) {
  const product = observation?.products.find((entry) => entry.productRef.resourceId === productRef.resourceId);
  if (observation?.classification.state !== 'PROVEN' || product?.status !== 'CLASSIFIED') {
    return Option.none<AssortmentCategoryClassification>();
  }
  return Option.some(
    yield* guestCategoryClassification({
      ancestries: product.ancestries,
      directCategories: product.directCategories,
      ownerRevision: observation.classification.completeness.ownerRevision,
      productRef,
    }).pipe(Effect.mapError(unavailable)),
  );
});

const productOutcome = Effect.fn('AssortmentPublicationDisclosure.productOutcome')(function* productOutcome(
  scopes: readonly ScopeRules[],
  productId: string,
  tenantId: string,
  observation: ClassificationObservation | undefined,
) {
  const productRef = yield* Schema.decodeUnknownEffect(Schema.toType(CatalogProductRefSchema))({
    ...ASSORTMENT_CANONICAL_REFERENCES.product,
    resourceId: productId,
    tenantId,
  }).pipe(Effect.mapError(unavailable));
  const categoryClassification = Option.getOrUndefined(yield* classificationOf(observation, productRef));
  return {
    outcome: disclosureOf(
      scopes.map(({ candidates, context }) =>
        resolveAssortmentSharedProductVisibility({ candidates, categoryClassification, context, productRef }),
      ),
    ),
    productId,
  };
});

export interface PublicationDisclosureInput {
  /** Present only when a category rule made the owner ask Catalog. */
  readonly classification: ClassificationObservation | undefined;
  readonly observedAt: DateTime.Utc;
  readonly request: PublicationDisclosureRequest;
  readonly state: PublicationDisclosureState;
  readonly tenantId: string;
}

const purchaseOutcome = Effect.fn('AssortmentPublicationDisclosure.purchaseOutcome')(function* purchaseOutcome(
  scopes: readonly ScopeRules[],
  { packageOptionId, productId, variantId }: Extract<PublicationQuestion, { readonly kind: 'purchase' }>,
  tenantId: string,
  observation: ClassificationObservation | undefined,
) {
  const productRef = yield* Schema.decodeUnknownEffect(Schema.toType(CatalogProductRefSchema))({
    ...ASSORTMENT_CANONICAL_REFERENCES.product,
    resourceId: productId,
    tenantId,
  }).pipe(Effect.mapError(unavailable));
  const categoryClassification = Option.getOrUndefined(yield* classificationOf(observation, productRef));
  const variantRef = { ...ASSORTMENT_CANONICAL_REFERENCES.variant, resourceId: variantId, tenantId };
  const packageOptionRef =
    packageOptionId === undefined
      ? undefined
      : { ...ASSORTMENT_CANONICAL_REFERENCES.packageOption, resourceId: packageOptionId, tenantId };
  const disclosure = disclosureOf(
    scopes.map(({ candidates, context }) =>
      resolveAssortmentSharedVariantPurchase({
        candidates,
        categoryClassification,
        context,
        packageOptionRef,
        productRef,
        variantRef,
      }),
    ),
  );
  return {
    DISCLOSED: 'ELIGIBLE' as const,
    INDETERMINATE: 'INDETERMINATE' as const,
    NOT_DISCLOSED: 'NOT_ELIGIBLE' as const,
  }[disclosure];
});

const hasChanged = (
  since: PublicationDisclosurePosition | undefined,
  current: PublicationDisclosurePosition,
  at: DateTime.Utc,
) =>
  since === undefined ||
  since.tenantId !== current.tenantId ||
  since.generation !== current.generation ||
  (since.validUntil !== undefined && DateTime.isGreaterThanOrEqualTo(at, since.validUntil));

/** The owner's answer from one snapshot of its rules. */
export const publicationDisclosureAnswer = Effect.fn('AssortmentPublicationDisclosure.answer')(
  function* publicationDisclosureAnswer({
    classification,
    observedAt,
    request,
    state,
    tenantId,
  }: PublicationDisclosureInput) {
    // Without a fence no later change could be told apart, so nothing about the rules can be proved.
    if (Option.isNone(state.generation)) {
      return { kind: 'indeterminate', observedAt } satisfies PublicationDisclosureResponse;
    }
    const stated = { generation: state.generation.value, tenantId };
    const position: PublicationDisclosurePosition = Option.match(state.nextBoundary, {
      onNone: () => stated,
      onSome: (validUntil) => ({ ...stated, validUntil }),
    });
    const observation = { observedAt, position };
    if (request.kind === 'changes') {
      return { ...observation, changed: hasChanged(request.since, position, observedAt), kind: 'changes' as const };
    }
    const scopes = yield* rulesByScope(request, state, tenantId, observedAt);
    if (request.kind === 'category') {
      const categoryRef = { ...ASSORTMENT_CANONICAL_REFERENCES.category, resourceId: request.categoryId, tenantId };
      return {
        ...observation,
        categoryId: request.categoryId,
        kind: 'category' as const,
        outcome: disclosureOf(
          scopes.map(({ candidates, context }) =>
            resolveAssortmentSharedCategoryVisibility({ candidates, categoryRef, context }),
          ),
        ),
      };
    }
    if (request.kind === 'purchase') {
      const { packageOptionId, productId, variantId } = request;
      const outcome = yield* purchaseOutcome(scopes, request, tenantId, classification);
      const answer = { ...observation, kind: 'purchase' as const, outcome, productId, variantId };
      return packageOptionId === undefined ? answer : { ...answer, packageOptionId };
    }
    const products = yield* Effect.forEach(
      request.productIds,
      (productId) => productOutcome(scopes, productId, tenantId, classification),
      { concurrency: 1 },
    );
    return { ...observation, kind: 'products' as const, products };
  },
);

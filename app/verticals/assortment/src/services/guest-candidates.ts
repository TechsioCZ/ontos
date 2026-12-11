import { defineScopedRoutine } from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { DateTime, Effect, Match, Option, Schema } from 'effect';

import {
  ASSORTMENT_CANONICAL_REFERENCES,
  isCanonicalAssortmentChannelId,
  isCanonicalAssortmentOwnerId,
} from '../../shared/domain/canonical-references.ts';
import { AssortmentOrdinaryCandidateQueryV1Schema } from '../../shared/domain/decision-set-query.ts';
import type { AssortmentCompleteOrdinaryCandidateSetV1 } from '../../shared/domain/decision-set-query.ts';
import type {
  AssortmentCatalogSelection,
  AssortmentDecisionPurpose,
  AssortmentGuestPurchaseContext,
  AssortmentTrustedCommerceContext,
  CatalogProductRef,
} from '../../shared/domain/decision-contracts.ts';
import { AssortmentPolicyPersistenceUnavailable } from '../../shared/domain/policy-errors.ts';
import {
  assertQueryScope,
  decisionSetProofRef,
  materializeOrdinaryCandidate,
  ordinaryDecisionSet,
} from './decision-set-reader.ts';
import type { OrdinaryCandidateRow } from './decision-set-reader.ts';

/** A stored value as the owner routine states it. Nothing about its meaning is assumed before the checks below. */
const StoredValueSchema = Schema.String.pipe(Schema.brand('AssortmentStoredPolicyValue'));
const optionalValue = Schema.OptionFromNullOr(StoredValueSchema);
const optionalInstant = Schema.OptionFromNullOr(Schema.DateTimeUtcFromString);

const StoredBindingSchema = Schema.Struct({
  bindingEnd: optionalInstant,
  bindingId: StoredValueSchema,
  channelResourceId: StoredValueSchema,
  effectiveFrom: Schema.DateTimeUtcFromString,
  marketResourceId: optionalValue,
  revisionEffect: StoredValueSchema,
  revisionId: StoredValueSchema,
  revisionNumber: Schema.Int,
  revisionPurpose: StoredValueSchema,
  selectorKind: StoredValueSchema,
  selectorOwnerModuleId: optionalValue,
  selectorResourceId: optionalValue,
  selectorResourceType: optionalValue,
  semanticFingerprint: StoredValueSchema,
  stableRuleId: StoredValueSchema,
  stableRuleRetiredAt: optionalInstant,
  storefrontResourceId: optionalValue,
});
type StoredBinding = typeof StoredBindingSchema.Type;

const GuestVisibilityStateSchema = Schema.Struct({
  bindings: Schema.Array(StoredBindingSchema),
  generation: optionalValue,
});

const candidateRoutine = <Name extends string>(name: Name, routineKey: `${string}.${string}`) =>
  defineScopedRoutine({
    name,
    ownerModuleKey: 'commerce.assortment',
    parameters: [
      { source: 'tenantId', type: 'uuid' },
      { source: 'legalEntityId', type: 'uuid' },
      { source: 'input', type: 'jsonb' },
    ],
    resultSchema: Schema.Struct({ payload: Schema.Unknown }),
    routineKey,
    schema: 'assortment',
  });

/** One routine per purpose, so that the Candidates of one purpose are never read for the other. */
const candidateRoutines = {
  PURCHASE: candidateRoutine('read_guest_purchase_candidates', 'guest-purchase.read-candidates'),
  VISIBILITY: candidateRoutine('read_guest_visibility_candidates', 'guest-visibility.read-candidates'),
} satisfies Record<AssortmentDecisionPurpose, ReturnType<typeof candidateRoutine>>;

const unavailable = (reason: string, cause?: unknown) => {
  const failure = new AssortmentPolicyPersistenceUnavailable({
    code: 'assortment_policy_persistence_unavailable',
    reason,
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};
const readUnavailable = (cause?: unknown) =>
  unavailable('The Assortment guest candidate set is temporarily unavailable', cause);

const isCanonicalId = (value: Option.Option<string>) => Option.exists(value, isCanonicalAssortmentOwnerId);
const isCanonicalOptionalId = (value: Option.Option<string>) => Option.isNone(value) || isCanonicalId(value);

const hasCatalogTarget = (binding: StoredBinding, space: 'category' | 'product' | 'variant'): boolean =>
  Option.exists(
    binding.selectorOwnerModuleId,
    (moduleId) => String(moduleId) === ASSORTMENT_CANONICAL_REFERENCES[space].moduleId,
  ) &&
  Option.exists(
    binding.selectorResourceType,
    (type) => String(type) === ASSORTMENT_CANONICAL_REFERENCES[space].resourceType,
  ) &&
  isCanonicalId(binding.selectorResourceId);

/**
 * A VISIBILITY selector is ALL, or one canonical Catalog Product or Category reference. PURCHASE adds a canonical
 * Variant and a Package Option, for which Catalog publishes no reference identity and which no plain Variant matches.
 */
const hasCanonicalSelector = (binding: StoredBinding, purpose: AssortmentDecisionPurpose): boolean =>
  Match.value(String(binding.selectorKind)).pipe(
    Match.when('ALL', () =>
      [binding.selectorOwnerModuleId, binding.selectorResourceId, binding.selectorResourceType].every(Option.isNone),
    ),
    Match.when('CATEGORY', () => hasCatalogTarget(binding, 'category')),
    Match.when('PRODUCT', () => hasCatalogTarget(binding, 'product')),
    Match.when('VARIANT', () => purpose === 'PURCHASE' && hasCatalogTarget(binding, 'variant')),
    Match.when('PACKAGE_OPTION', () => purpose === 'PURCHASE' && Option.isSome(binding.selectorResourceId)),
    Match.orElse(() => false),
  );

/**
 * A stored Commercial Scope and Catalog selector can be compared with certainty only in the canonical spelling:
 * Channel `B2C`/`B2B`, Market Catalog and Storefront Registry application UUIDs, Catalog Product and Category refs.
 * Writes require it; rows written before that are still checked here.
 */
const isCanonicalBinding = (binding: StoredBinding, purpose: AssortmentDecisionPurpose): boolean =>
  isCanonicalAssortmentChannelId(binding.channelResourceId) &&
  isCanonicalOptionalId(binding.marketResourceId) &&
  isCanonicalOptionalId(binding.storefrontResourceId) &&
  hasCanonicalSelector(binding, purpose);

/** Whether a stored scope dimension leaves this context in: absent (any), or exactly the context's own id. */
const admits = (stored: Option.Option<string>, current: string): boolean =>
  Option.match(stored, { onNone: () => true, onSome: (id) => id === current });

interface AssortmentGuestCandidateContext {
  readonly subject: AssortmentGuestPurchaseContext;
  /**
   * Resolved owner facts only: Channel, Market, Selling Legal Entity, Storefront and the operation time. Market and
   * Storefront are required, otherwise a Binding narrowed to one would be left out of its own decision.
   */
  readonly trustedContext: AssortmentTrustedCommerceContext;
}

export interface AssortmentGuestVisibilityCandidateRequest extends AssortmentGuestCandidateContext {
  readonly productRefs: readonly CatalogProductRef[];
}

export interface AssortmentGuestPurchaseCandidateRequest extends AssortmentGuestCandidateContext {
  readonly selections: readonly AssortmentCatalogSelection[];
}

type GuestTarget =
  | { readonly kind: 'CATALOG_SELECTION'; readonly selection: AssortmentCatalogSelection }
  | { readonly kind: 'PRODUCT'; readonly productRef: CatalogProductRef };

const candidateRow = (binding: StoredBinding): OrdinaryCandidateRow => ({
  ...binding,
  bindingEnd: binding.bindingEnd.pipe(Option.map(DateTime.toDateUtc), Option.getOrNull),
  bindingKind: 'SHARED',
  customerGroupResourceId: null,
  effectiveFrom: DateTime.toDateUtc(binding.effectiveFrom),
  marketResourceId: Option.getOrNull(binding.marketResourceId),
  selectorOwnerModuleId: Option.getOrNull(binding.selectorOwnerModuleId),
  selectorResourceId: Option.getOrNull(binding.selectorResourceId),
  selectorResourceType: Option.getOrNull(binding.selectorResourceType),
  stableRuleRetiredAt: binding.stableRuleRetiredAt.pipe(Option.map(DateTime.toDateUtc), Option.getOrNull),
  storefrontResourceId: Option.getOrNull(binding.storefrontResourceId),
  subjectKind: null,
  subjectResourceId: null,
});

const readState = Effect.fn('AssortmentGuestCandidates.readState')(function* readState(
  transaction: ScopedTransactionExecutor,
  purpose: AssortmentDecisionPurpose,
  operationTime: DateTime.Utc,
) {
  const [row] = yield* transaction
    .invoke(candidateRoutines[purpose], [{ operationTime: DateTime.formatIso(operationTime) }])
    .pipe(Effect.mapError(readUnavailable));
  const state = yield* Schema.decodeUnknownEffect(GuestVisibilityStateSchema)(row?.payload).pipe(
    Effect.mapError(readUnavailable),
  );
  // Without a fence no later change could invalidate the set, so nothing about it can be proved.
  const generation = yield* Effect.fromOption(state.generation).pipe(Effect.mapError(readUnavailable));
  return { bindings: state.bindings, generation };
});

/**
 * Every Current SHARED Candidate of the Seller and purpose that applies in this Commercial Scope, in one owner read.
 * The applicable Candidates do not depend on the target, so they are materialized and proved once and every target
 * shares that set. Its proof identifies the browse context, the rows and the fence generation, not the operation time:
 * the same facts have the same proof. The whole read fails when any Current Binding of the Seller is stored in a form
 * that cannot be compared with certainty: skipping it could drop a DENY.
 */
const readGuestCandidates = Effect.fn('AssortmentGuestCandidates.readV1')(function* readV1(
  transaction: ScopedTransactionExecutor,
  decisionPurpose: AssortmentDecisionPurpose,
  targets: readonly GuestTarget[],
  { subject, trustedContext }: AssortmentGuestCandidateContext,
) {
  const queries = yield* Effect.forEach(
    targets,
    (target) =>
      Schema.decodeUnknownEffect(Schema.toType(AssortmentOrdinaryCandidateQueryV1Schema))({
        decisionPurpose,
        kind: 'ORDINARY_CANDIDATES',
        legalEntityId: transaction.scope.legalEntityId,
        operationTime: trustedContext.operationTime,
        subject,
        target,
        tenantId: trustedContext.tenantId,
        trustedContext,
        version: 1,
      }).pipe(
        Effect.mapError(readUnavailable),
        Effect.tap((query) => assertQueryScope(transaction, query)),
      ),
    { concurrency: 1 },
  );
  const [first] = queries;
  const { commerceMarketRef, storefrontRef } = trustedContext;
  if (first === undefined || commerceMarketRef === undefined || storefrontRef === undefined) {
    return yield* readUnavailable();
  }
  const { bindings, generation } = yield* readState(transaction, decisionPurpose, trustedContext.operationTime);
  const unrecognised = Option.fromUndefinedOr(
    bindings.find((binding) => !isCanonicalBinding(binding, decisionPurpose)),
  );
  if (Option.isSome(unrecognised)) {
    yield* Effect.logError('A Current Assortment Binding is not in the canonical scope form', {
      applicabilityBindingId: unrecognised.value.bindingId,
      decisionPurpose,
      ruleRevisionId: unrecognised.value.revisionId,
    });
    return yield* unavailable(
      `Assortment ${decisionPurpose === 'VISIBILITY' ? 'visibility' : 'purchase'} configuration is not in the canonical scope form`,
    );
  }
  const applicable = bindings.filter(
    (binding) =>
      String(binding.channelResourceId) === String(trustedContext.channelRef.resourceId) &&
      admits(binding.marketResourceId, commerceMarketRef.resourceId) &&
      admits(binding.storefrontResourceId, storefrontRef.resourceId),
  );
  const materialized = yield* Effect.forEach(
    applicable,
    (binding) => materializeOrdinaryCandidate(first, candidateRow(binding)),
    { concurrency: 1 },
  );
  const { operationTime: _operationTime, ...commercialContext } = trustedContext;
  const proofRef = yield* decisionSetProofRef(
    {
      fenceToken: generation,
      query: { commercialContext, decisionPurpose, legalEntityId: first.legalEntityId, subject },
      rows: materialized.map(({ materialRow }) => materialRow),
    },
    first.tenantId,
  );
  const set = yield* ordinaryDecisionSet(first, proofRef, materialized);
  const sets: readonly AssortmentCompleteOrdinaryCandidateSetV1[] = queries.map((query) => ({
    ...set,
    completeness: { ...set.completeness, scope: { ...set.completeness.scope, target: query.target } },
    query,
  }));
  return sets;
});

export const readAssortmentGuestVisibilityCandidatesV1 = (
  transaction: ScopedTransactionExecutor,
  request: AssortmentGuestVisibilityCandidateRequest,
) =>
  readGuestCandidates(
    transaction,
    'VISIBILITY',
    request.productRefs.map((productRef) => ({ kind: 'PRODUCT' as const, productRef })),
    request,
  );

export const readAssortmentGuestPurchaseCandidatesV1 = (
  transaction: ScopedTransactionExecutor,
  request: AssortmentGuestPurchaseCandidateRequest,
) =>
  readGuestCandidates(
    transaction,
    'PURCHASE',
    request.selections.map((selection) => ({ kind: 'CATALOG_SELECTION' as const, selection })),
    request,
  );

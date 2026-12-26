import { Context, DateTime, Effect, Layer, Match, Option, Schema } from 'effect';
import { failClosedOwnerAuthorizationOverlay, OwnerAuthorizationOverlay } from '@app/core-runtime';
import type {
  OperationalScope,
  OwnerAuthorizationDecision,
  OwnerAuthorizationInput,
  OwnerAuthorizationOutcome,
  OwnerAuthorizationOverlayService,
  ScopedTransactionExecutor,
} from '@app/core-runtime';
import type { CreateClosedAssortmentBoundaryPayload } from '../../shared/actions/boundary-administration.ts';
import type {
  CreateApplicabilityBindingPayload,
  CreateRuleRevisionPayload,
  ReplaceApplicabilityBindingPayload,
} from '../../shared/actions/policy-administration.ts';
import { ruleRetirementFacts, ruleRevisions } from '../database/schema.ts';
import { and, eq } from 'drizzle-orm';
import {
  canonicalCounterpartyBindingRef,
  canonicalRetailBindingProfileId,
  hasCanonicalAssortmentSelectorReference,
  provableBindingChannel,
} from '../../shared/domain/canonical-references.ts';
import { AssortmentCommercialScopeSchema, CatalogProductRefSchema } from '../../shared/domain/decision-contracts.ts';
import { AssortmentConfigurationRequestSchema } from '../../shared/domain/governed-read-contracts.ts';
import type {
  AssortmentConfigurationRequest,
  AssortmentConfigurationResponse,
} from '../../shared/domain/governed-read-contracts.ts';
import { AssortmentPolicyPersistenceUnavailable } from '../../shared/domain/policy-errors.ts';
import { assortmentConfigurationReadSourceForScope } from './governed-configuration-read.service.ts';
import { AssortmentProposedOwnerCurrentness } from './assortment-proposed-owner-currentness.ts';
import type { CounterpartyNotCurrentReason } from '@app/party-registry-currentness-contracts/counterparty-current';
import type { ProposedProductCurrentness } from './assortment-proposed-owner-currentness.ts';
import { importSymmyRuleActionKey } from './symmy-rule-fixture-enrollment.ts';

import { assortmentCurrentnessTargetFromFacts } from './assortment-currentness-target.ts';
import type { AssortmentCurrentnessTarget, AssortmentRecordRef } from './assortment-currentness-target.ts';

type Configuration = AssortmentConfigurationResponse['configuration'];
type Failure = InstanceType<typeof AssortmentPolicyPersistenceUnavailable>;

export type AssortmentAuthorizationCurrentResult =
  | Readonly<{ readonly configuration: Configuration; readonly status: 'CURRENT' }>
  | Readonly<{
      readonly reason: 'resource_ended' | 'resource_not_yet_effective' | 'rule_retired';
      readonly status: 'NOT_CURRENT';
    }>
  | Readonly<{
      readonly reason: 'foreign_currentness_unavailable' | 'local_currentness_unavailable';
      readonly status: 'UNAVAILABLE';
    }>;

type AssortmentAuthorizationCurrentService = Readonly<{
  readonly assess: (input: AssortmentAuthorizationCurrentInput) => Effect.Effect<AssortmentAuthorizationCurrentResult>;
}>;

export interface AssortmentAuthorizationCurrentInput {
  /** Core-minted transaction start time; callers must not derive this from request data. */
  readonly operationAt: DateTime.Utc;
  readonly scope: OperationalScope;
  readonly target: AssortmentCurrentnessTarget;
}

const localCurrentnessUnavailable = (): AssortmentAuthorizationCurrentResult => ({
  reason: 'local_currentness_unavailable',
  status: 'UNAVAILABLE',
});
const foreignCurrentnessUnavailable = (): AssortmentAuthorizationCurrentResult => ({
  reason: 'foreign_currentness_unavailable',
  status: 'UNAVAILABLE',
});
const unavailable = (cause?: unknown): Failure => {
  const failure = new AssortmentPolicyPersistenceUnavailable({
    code: 'assortment_policy_persistence_unavailable',
    reason: 'Assortment configuration is temporarily unavailable',
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};
const resourceEnded = (): AssortmentAuthorizationCurrentResult => ({ reason: 'resource_ended', status: 'NOT_CURRENT' });
const resourceNotYetEffective = (): AssortmentAuthorizationCurrentResult => ({
  reason: 'resource_not_yet_effective',
  status: 'NOT_CURRENT',
});
const ruleRetired = (): AssortmentAuthorizationCurrentResult => ({ reason: 'rule_retired', status: 'NOT_CURRENT' });
const current = (configuration: Configuration): AssortmentAuthorizationCurrentResult => ({
  configuration,
  status: 'CURRENT',
});

const resourceFor = (
  resource: AssortmentRecordRef,
  tenantId: string,
): Effect.Effect<AssortmentConfigurationRequest['resource'], Failure> =>
  Schema.decodeUnknownEffect(AssortmentConfigurationRequestSchema)({ resource: { ...resource, tenantId } }).pipe(
    Effect.map((request) => request.resource),
    Effect.mapError(unavailable),
  );

const readConfiguration = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  resource: AssortmentRecordRef,
): Effect.Effect<Configuration, Failure> =>
  resourceFor(resource, scope.tenantId).pipe(
    Effect.flatMap((request) => assortmentConfigurationReadSourceForScope(transaction, scope).resolve(request, scope)),
    Effect.map((response) => response.configuration),
  );

const currentnessForConfiguration = (
  configuration: Configuration,
  foreignDependenciesPresent: boolean,
  operationAt: DateTime.Utc,
): AssortmentAuthorizationCurrentResult => {
  if (configuration.kind === 'BOUNDARY' || configuration.kind === 'BINDING') {
    const operationEpoch = DateTime.toEpochMillis(operationAt);
    if (DateTime.toEpochMillis(configuration.value.effectiveFrom) > operationEpoch) {
      return resourceNotYetEffective();
    }
    if (
      configuration.value.effectiveTo !== undefined &&
      DateTime.toEpochMillis(configuration.value.effectiveTo) <= operationEpoch
    ) {
      return resourceEnded();
    }
  }
  if (
    configuration.kind === 'RULE' &&
    configuration.value.retiredAt !== undefined &&
    DateTime.toEpochMillis(configuration.value.retiredAt) <= DateTime.toEpochMillis(operationAt)
  ) {
    return ruleRetired();
  }
  return foreignDependenciesPresent ? foreignCurrentnessUnavailable() : current(configuration);
};

/** Current meaning of one exact configuration record, as the removed configuration target read it. */
const configurationCurrentness = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  operationAt: DateTime.Utc,
  resource: AssortmentRecordRef,
): Effect.Effect<AssortmentAuthorizationCurrentResult> =>
  readConfiguration(transaction, scope, resource).pipe(
    Effect.map((configuration) => {
      const foreignDependenciesPresent =
        configuration.kind === 'BOUNDARY' ||
        configuration.kind === 'BINDING' ||
        (configuration.kind === 'REVISION' && configuration.value.selector.kind !== 'ALL');
      return currentnessForConfiguration(configuration, foreignDependenciesPresent, operationAt);
    }),
    Effect.orElseSucceed(() => localCurrentnessUnavailable()),
  );

const ruleTargetCurrentness = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  operationAt: DateTime.Utc,
  target: Extract<AssortmentCurrentnessTarget, { readonly kind: 'assortment_rule' }>,
): Effect.Effect<AssortmentAuthorizationCurrentResult> => {
  if (target.mode === 'create') {
    return Effect.succeed(localCurrentnessUnavailable());
  }
  return readConfiguration(transaction, scope, target.stableRule).pipe(
    Effect.map((configuration) => {
      if (configuration.kind !== 'RULE') {
        return localCurrentnessUnavailable();
      }
      if (
        configuration.value.retiredAt !== undefined &&
        DateTime.toEpochMillis(configuration.value.retiredAt) <= DateTime.toEpochMillis(operationAt)
      ) {
        return ruleRetired();
      }
      const foreignSelector = target.mode === 'revision_create' && target.selectorKind !== 'ALL';
      return foreignSelector ? foreignCurrentnessUnavailable() : current(configuration);
    }),
    Effect.orElseSucceed(() => localCurrentnessUnavailable()),
  );
};

const bindingCreateCurrentness = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  ruleRevision: AssortmentRecordRef,
): Effect.Effect<AssortmentAuthorizationCurrentResult> =>
  readConfiguration(transaction, scope, ruleRevision).pipe(
    Effect.map((configuration) =>
      configuration.kind === 'REVISION' ? foreignCurrentnessUnavailable() : localCurrentnessUnavailable(),
    ),
    Effect.orElseSucceed(() => localCurrentnessUnavailable()),
  );

/** Every part of a conjunction must be CURRENT: one unprovable alternative cannot borrow another's state. */
const conjunction = (
  results: readonly AssortmentAuthorizationCurrentResult[],
): AssortmentAuthorizationCurrentResult => {
  const notCurrent = results.find((result) => result.status !== 'CURRENT');
  return notCurrent ?? results[0] ?? localCurrentnessUnavailable();
};

const replacementCurrentness = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  operationAt: DateTime.Utc,
  target: Extract<AssortmentCurrentnessTarget, { readonly kind: 'assortment_binding'; readonly mode: 'replace' }>,
): Effect.Effect<AssortmentAuthorizationCurrentResult> =>
  // A replacement must end a live Binding and pin a Revision that is not itself unverified foreign
  // state: the same conjunction the removed end + create permission targets demanded.
  Effect.all(
    [
      configurationCurrentness(transaction, scope, operationAt, target.binding),
      bindingCreateCurrentness(transaction, scope, target.ruleRevision),
    ] as const,
    { concurrency: 1 },
  ).pipe(Effect.map(conjunction));

const boundaryReplacementCurrentness = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  operationAt: DateTime.Utc,
  target: Extract<AssortmentCurrentnessTarget, { readonly kind: 'assortment_boundary'; readonly mode: 'replace' }>,
): Effect.Effect<AssortmentAuthorizationCurrentResult> =>
  // The old Boundary must still be live, and the replacement carries no proposed Boundary for Party Registry and
  // Catalog to prove, so a replacement stays unavailable exactly as before.
  Effect.all(
    [
      configurationCurrentness(transaction, scope, operationAt, target.boundary),
      Effect.succeed(foreignCurrentnessUnavailable()),
    ] as const,
    { concurrency: 1 },
  ).pipe(Effect.map(conjunction));

/** The single record a configuration-shaped question reads; every other kind reads nothing. */
const recordTarget = (target: AssortmentCurrentnessTarget): AssortmentRecordRef | null =>
  Match.value(target).pipe(
    Match.discriminatorsExhaustive('kind')({
      assortment_binding: (value) => (value.mode === 'create' ? null : value.binding),
      assortment_boundary: (value) => (value.mode === 'create' ? null : value.boundary),
      assortment_configuration: (value) => value.resource,
      assortment_decision: () => null,
      assortment_fixture: () => null,
      assortment_rule: () => null,
    }),
  );

/**
 * Reads only Assortment-owned Current meaning inside Core's operation transaction. Temporal facts
 * are evaluated against Core's trusted transaction start instant. A CURRENT result is limited to
 * targets with no unverified foreign references; other live local records remain unavailable
 * until their referenced owners publish matching Current contracts.
 */
export const assortmentAuthorizationCurrentForTransaction = (
  transaction: ScopedTransactionExecutor,
): AssortmentAuthorizationCurrentService => ({
  assess: ({ operationAt, scope, target }) => {
    if (transaction.scope.tenantId !== scope.tenantId || transaction.scope.legalEntityId !== scope.legalEntityId) {
      return Effect.succeed(localCurrentnessUnavailable());
    }
    if (scope.legalEntityId === undefined && target.kind !== 'assortment_rule') {
      return Effect.succeed(localCurrentnessUnavailable());
    }
    if (target.kind === 'assortment_rule') {
      return ruleTargetCurrentness(transaction, scope, operationAt, target);
    }
    if (target.kind === 'assortment_fixture') {
      // The atomic fixture has no recorded revision yet. Its proposed binding requires
      // the same independent Current owner facts as ordinary binding creation.
      return ruleTargetCurrentness(transaction, scope, operationAt, {
        kind: 'assortment_rule',
        mode: 'create',
        selectorKind: target.selectorKind,
      }).pipe(Effect.map((rule) => conjunction([rule, foreignCurrentnessUnavailable()])));
    }
    if (target.kind === 'assortment_binding' && target.mode === 'create') {
      return bindingCreateCurrentness(transaction, scope, target.ruleRevision);
    }
    if (target.kind === 'assortment_binding' && target.mode === 'replace') {
      return replacementCurrentness(transaction, scope, operationAt, target);
    }
    if (target.kind === 'assortment_boundary' && target.mode === 'replace') {
      return boundaryReplacementCurrentness(transaction, scope, operationAt, target);
    }
    const resource = recordTarget(target);
    return resource === null
      ? Effect.succeed(foreignCurrentnessUnavailable())
      : configurationCurrentness(transaction, scope, operationAt, resource);
  },
});

/** A Current verdict becomes the owner decision; anything unproven keeps failing closed. */
const ownerDecisionFor = (status: AssortmentAuthorizationCurrentResult['status']) => {
  if (status === 'CURRENT') {
    return 'allowed' as const;
  }
  return status === 'NOT_CURRENT' ? ('denied' as const) : ('unavailable' as const);
};

/**
 * The Assortment owner rule over its own state (O67-Q1, O70). The gate decides the capability; this
 * seam only answers the Current question the descriptor's `accessOwnerFacts` names, and it keeps
 * failing closed: a Current question it cannot prove denies (or reports unavailable), never allows.
 */
type FixtureCurrentnessCheck = (
  scope: OperationalScope,
  operationAt: DateTime.Utc,
  fingerprint: string,
) => Effect.Effect<OwnerAuthorizationDecision>;

export class AssortmentFixtureOwnerCurrentness extends Context.Service<
  AssortmentFixtureOwnerCurrentness,
  { readonly check: FixtureCurrentnessCheck }
>()('@app/assortment/services/assortment-currentness/AssortmentFixtureOwnerCurrentness') {}

type BindingSelector =
  | { readonly kind: 'ALL' }
  | { readonly kind: 'PRODUCT'; readonly productRef: typeof CatalogProductRefSchema.Type };
const selectsAll = (row: typeof ruleRevisions.$inferSelect) =>
  row.selectorKind === 'ALL' &&
  row.selectorTargetOwnerModuleId === null &&
  row.selectorTargetResourceType === null &&
  row.selectorTargetResourceId === null;

const proposedBindingSelector = Effect.fn('Assortment.proposedBindingSelector')(function* readBindingSelector(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  at: DateTime.Utc,
  { ownerModuleId, revision, sourceRef }: CreateApplicabilityBindingPayload['ruleRevisionRef'],
  audience: 'sharedB2C' | 'retail' | 'visibilityProduct' = 'visibilityProduct',
) {
  if (sourceRef.tenantId !== scope.tenantId || ownerModuleId !== 'commerce.assortment') {
    return Option.none<BindingSelector>();
  }
  const [row] = yield* transaction
    .select()
    .from(ruleRevisions)
    .where(and(eq(ruleRevisions.tenantId, scope.tenantId), eq(ruleRevisions.ruleRevisionId, sourceRef.resourceId)))
    .limit(1);
  if (
    row === undefined ||
    row.ruleRevisionId !== sourceRef.resourceId ||
    String(row.revisionNumber) !== revision ||
    row.recordedAt.getTime() > DateTime.toEpochMillis(at) ||
    (row.purpose !== 'VISIBILITY' && !(audience === 'sharedB2C' && row.purpose === 'PURCHASE')) ||
    (audience === 'retail' && row.effect !== 'DENY')
  ) {
    return Option.none<BindingSelector>();
  }
  const [retired] = yield* transaction
    .select()
    .from(ruleRetirementFacts)
    .where(
      and(eq(ruleRetirementFacts.tenantId, scope.tenantId), eq(ruleRetirementFacts.stableRuleId, row.stableRuleId)),
    )
    .limit(1);
  if (retired !== undefined && retired.effectiveAt.getTime() <= DateTime.toEpochMillis(at)) {
    return Option.none<BindingSelector>();
  }
  // ALL names no Catalog resource. Only a shared B2C Binding can use a default, never a profile or company.
  if (audience === 'sharedB2C' && selectsAll(row)) {
    return Option.some<BindingSelector>({ kind: 'ALL' });
  }
  if (row.selectorKind !== 'PRODUCT' || (row.purpose === 'PURCHASE' && row.effect !== 'DENY')) {
    return Option.none<BindingSelector>();
  }
  return Schema.decodeUnknownOption(CatalogProductRefSchema)({
    moduleId: row.selectorTargetOwnerModuleId,
    resourceId: row.selectorTargetResourceId,
    resourceType: row.selectorTargetResourceType,
    tenantId: scope.tenantId,
  }).pipe(
    Option.map((productRef): BindingSelector => ({ kind: 'PRODUCT', productRef }) as const),
    Option.filter((selector) => hasCanonicalAssortmentSelectorReference(selector)),
  );
});

type ProposedCurrentnessCheck = (
  transaction: ScopedTransactionExecutor,
  input: OwnerAuthorizationInput,
  target: AssortmentCurrentnessTarget,
) => Effect.Effect<OwnerAuthorizationOutcome> | null;

/** The refusal of a Rule or Binding whose Product Catalog decidedly does not hold as an ACTIVE Product. */
export const PRODUCT_NOT_ACTIVE_REASON = 'deny.owner.product_not_active';

/**
 * The refusal of a Closed Boundary for a Retail Customer Profile: Customer Context publishes no profile currentness, so
 * such a Boundary can never be proven Current. A decided refusal, not a transient one.
 */
export const BOUNDARY_SUBJECT_UNPROVABLE_REASON = 'deny.owner.boundary_subject_currentness_unpublished';

/** The refusal of a Closed Boundary whose Counterparty Party Registry decides is not Current, named by its reason. */
export const boundaryCounterpartyNotCurrentReason = (reason: CounterpartyNotCurrentReason) =>
  `deny.owner.boundary_counterparty_${reason.toLowerCase()}`;

/** The Boundary a create-boundary Action proposes, when its fingerprinted proposal travelled with the owner facts. */
const proposedBoundary = (
  operationKey: string,
  target: AssortmentCurrentnessTarget,
): CreateClosedAssortmentBoundaryPayload | undefined =>
  target.kind === 'assortment_boundary' &&
  target.mode === 'create' &&
  operationKey === 'commerce.assortment.create-closed-assortment-boundary'
    ? target.proposal
    : undefined;

/** The commercial scope names the selected company as seller on an OntOS sales channel. */
const scopeIsOwnCompany = (
  commercialScope: CreateClosedAssortmentBoundaryPayload['commercialScope'],
  scope: OperationalScope,
): boolean => {
  const { channelRef, sellingLegalEntityRef } = commercialScope;
  return (
    scope.legalEntityId !== undefined &&
    sellingLegalEntityRef.resourceId === scope.legalEntityId &&
    sellingLegalEntityRef.tenantId === scope.tenantId &&
    ((sellingLegalEntityRef.moduleId === 'core.identity' &&
      sellingLegalEntityRef.resourceType === 'core.identity.legal-entity') ||
      (sellingLegalEntityRef.moduleId === 'party.registry' &&
        sellingLegalEntityRef.resourceType === 'party.registry.legal-entity')) &&
    channelRef.moduleId === 'commerce.channel' &&
    channelRef.resourceType === 'commerce.channel.channel' &&
    channelRef.tenantId === scope.tenantId
  );
};

/** A proposed Product's currentness as the owner decision. */
const productDecision = (currentness: ProposedProductCurrentness): OwnerAuthorizationOutcome => {
  if (currentness === 'current') {
    return 'allowed';
  }
  return currentness === 'not_active' ? { decision: 'denied', reasons: [PRODUCT_NOT_ACTIVE_REASON] } : 'unavailable';
};

/** The owner's ordinary Current assessment of a target, used whenever no proposed-owner proof applies. */
const ordinaryOwnerDecision = (
  transaction: ScopedTransactionExecutor,
  input: OwnerAuthorizationInput,
  target: AssortmentCurrentnessTarget,
) =>
  assortmentAuthorizationCurrentForTransaction(transaction)
    .assess({ operationAt: input.operationAt, scope: input.scope, target })
    .pipe(Effect.map((result) => ownerDecisionFor(result.status)));

const revisionAction = 'commerce.assortment.create-rule-revision';
const replacementAction = 'commerce.assortment.replace-applicability-binding';

// A missing or malformed proposal for either amendment is not a targetless operation.
const proposedRevision = (input: OwnerAuthorizationInput, target: AssortmentCurrentnessTarget | undefined) =>
  input.operationKey === revisionAction &&
  input.operation === 'action' &&
  input.scope.legalEntityId === undefined &&
  target?.kind === 'assortment_rule' &&
  target.mode === 'revision_create' &&
  target.proposal?.stableRuleRef.tenantId === input.scope.tenantId
    ? target.proposal
    : undefined;

const proposedReplacement = (input: OwnerAuthorizationInput, target: AssortmentCurrentnessTarget | undefined) =>
  input.operationKey === replacementAction &&
  input.operation === 'action' &&
  input.scope.legalEntityId !== undefined &&
  target?.kind === 'assortment_binding' &&
  target.mode === 'replace' &&
  target.proposal?.existingBindingRef.tenantId === input.scope.tenantId
    ? target.proposal
    : undefined;

const sameCommercialScope = Schema.toEquivalence(AssortmentCommercialScopeSchema);
const sameProduct = Schema.toEquivalence(CatalogProductRefSchema);

/**
 * A replacement keeps its audience: SHARED stays SHARED (on B2C or B2B), and a company's Binding stays that same
 * company's on B2B. A Retail profile's or a Customer Group's Binding is replaced by no proven path.
 */
const sameAudience = (
  scope: OperationalScope,
  existing: Extract<Configuration, { readonly kind: 'BINDING' }>['value'],
  binding: CreateApplicabilityBindingPayload,
): boolean => {
  if (binding.audience.kind === 'SHARED') {
    return existing.audience.kind === 'SHARED';
  }
  const company = canonicalCounterpartyBindingRef(binding.audience, scope.tenantId);
  const previous = canonicalCounterpartyBindingRef(existing.audience, scope.tenantId);
  return company !== undefined && previous !== undefined && company.resourceId === previous.resourceId;
};

const sameBindingScope = (
  scope: OperationalScope,
  existing: Extract<Configuration, { readonly kind: 'BINDING' }>['value'],
  binding: CreateApplicabilityBindingPayload,
): boolean => {
  // Ordinary Bindings store the selected seller ID, not its Core/Party reference space. Check both
  // seller references against the selection before comparing every other owner-qualified identity.
  const { commercialScope } = binding;
  return (
    sameAudience(scope, existing, binding) &&
    scopeIsOwnCompany(existing.commercialScope, scope) &&
    scopeIsOwnCompany(commercialScope, scope) &&
    provableBindingChannel(binding.audience, commercialScope.channelRef.resourceId, scope.tenantId) !== undefined &&
    commercialScope.commerceMarketRef?.tenantId === scope.tenantId &&
    commercialScope.storefrontRef?.tenantId === scope.tenantId &&
    sameCommercialScope(
      { ...existing.commercialScope, sellingLegalEntityRef: commercialScope.sellingLegalEntityRef },
      commercialScope,
    )
  );
};

const proposedOwnerCheck = Effect.gen(function* proposedOwnerCheck() {
  const { bindingScope, counterparty, product } = yield* AssortmentProposedOwnerCurrentness;
  /**
   * A company's Binding is Current only for a Current Counterparty of the selected seller (Party Registry): one that
   * does not exist, is not active or belongs to another seller or Tenant is refused; an owner that cannot answer
   * leaves it unavailable. A SHARED Binding names no company.
   */
  const companyDecision = (scope: OperationalScope, binding: CreateApplicabilityBindingPayload) => {
    const company = canonicalCounterpartyBindingRef(binding.audience, scope.tenantId);
    return company === undefined
      ? Effect.succeed<OwnerAuthorizationDecision>('allowed')
      : counterparty(scope, company).pipe(
          Effect.map((answer): OwnerAuthorizationDecision => {
            if (answer.status === 'current') {
              return 'allowed';
            }
            return answer.status === 'not_current' ? 'denied' : 'unavailable';
          }),
        );
  };
  /**
   * A Boundary is Current when its Counterparty is a Current Counterparty of the selected company (Party Registry) and
   * every Product it admits is ACTIVE (Catalog). A decided refusal of either owner refuses the Boundary.
   */
  const boundaryDecision = (input: OwnerAuthorizationInput, proposal: CreateClosedAssortmentBoundaryPayload) =>
    Effect.gen(function* proveProposedBoundary() {
      const { operationAt, scope } = input;
      const { commercialScope, subject } = proposal;
      if (subject.kind !== 'COUNTERPARTY') {
        return { decision: 'denied', reasons: [BOUNDARY_SUBJECT_UNPROVABLE_REASON] } as const;
      }
      // Only Party Registry and Catalog publish what a Boundary names; a Market or storefront scope stays unproven.
      if (
        !scopeIsOwnCompany(commercialScope, scope) ||
        commercialScope.commerceMarketRef !== undefined ||
        commercialScope.storefrontRef !== undefined
      ) {
        return 'unavailable' as const;
      }
      const subjectCurrentness = yield* counterparty(scope, subject.counterpartyRef);
      if (subjectCurrentness.status !== 'current') {
        return subjectCurrentness.status === 'not_current'
          ? ({
              decision: 'denied',
              reasons: [boundaryCounterpartyNotCurrentReason(subjectCurrentness.reason)],
            } as const)
          : ('unavailable' as const);
      }
      // Catalog publishes the currentness of a Product only, never of a Category, Variant or Package Option.
      const admitted = yield* Effect.forEach(
        proposal.admissionSet.entries,
        (entry): Effect.Effect<OwnerAuthorizationOutcome> =>
          entry.kind === 'PRODUCT'
            ? product(scope, operationAt, entry.productRef).pipe(Effect.map(productDecision))
            : Effect.succeed(entry.kind === 'ALL' ? 'allowed' : 'unavailable'),
        { concurrency: 1 },
      );
      return (
        admitted.find((decision) => decision !== 'allowed' && decision !== 'unavailable') ??
        admitted.find((decision) => decision !== 'allowed') ??
        'allowed'
      );
    }).pipe(Effect.orElseSucceed((): OwnerAuthorizationOutcome => 'unavailable'));
  const revisionDecision = (
    transaction: ScopedTransactionExecutor,
    { operationAt, scope }: OwnerAuthorizationInput,
    proposal: CreateRuleRevisionPayload,
  ) =>
    Effect.gen(function* proveRevision() {
      const stable = yield* readConfiguration(transaction, scope, proposal.stableRuleRef);
      if (
        stable.kind !== 'RULE' ||
        stable.value.stableRuleRef.resourceId !== proposal.stableRuleRef.resourceId ||
        DateTime.Order(stable.value.createdAt, operationAt) > 0
      ) {
        return 'unavailable' as const;
      }
      const local = currentnessForConfiguration(stable, false, operationAt);
      if (local.status !== 'CURRENT' || proposal.selector.kind === 'ALL') {
        return ownerDecisionFor(local.status);
      }
      if (
        (proposal.purpose !== 'VISIBILITY' && proposal.effect !== 'DENY') ||
        proposal.selector.kind !== 'PRODUCT' ||
        proposal.selector.productRef.tenantId !== scope.tenantId
      ) {
        return 'unavailable' as const;
      }
      return productDecision(yield* product(scope, operationAt, proposal.selector.productRef));
    }).pipe(Effect.orElseSucceed((): OwnerAuthorizationOutcome => 'unavailable'));

  const replacementDecision = (
    transaction: ScopedTransactionExecutor,
    { operationAt, scope }: OwnerAuthorizationInput,
    proposal: ReplaceApplicabilityBindingPayload,
  ) =>
    Effect.gen(function* proveReplacement() {
      const currentBinding = yield* readConfiguration(transaction, scope, proposal.existingBindingRef);
      if (
        currentBinding.kind !== 'BINDING' ||
        currentBinding.value.bindingRef.resourceId !== proposal.existingBindingRef.resourceId
      ) {
        return 'unavailable' as const;
      }
      const local = currentnessForConfiguration(currentBinding, false, operationAt);
      if (local.status !== 'CURRENT') {
        return ownerDecisionFor(local.status);
      }
      const binding: CreateApplicabilityBindingPayload = {
        audience: proposal.proposedAudience,
        commercialScope: proposal.proposedCommercialScope,
        effectiveFrom: proposal.proposedEffectiveFrom,
        provenanceRef: proposal.provenanceRef,
        reason: proposal.reason,
        ruleRevisionRef: proposal.proposedRuleRevisionRef,
      };
      if (!sameBindingScope(scope, currentBinding.value, binding)) {
        return 'unavailable' as const;
      }
      const company = yield* companyDecision(scope, binding);
      if (company !== 'allowed') {
        return company;
      }
      const previous = yield* proposedBindingSelector(
        transaction,
        scope,
        operationAt,
        currentBinding.value.ruleRevision,
      );
      if (Option.isNone(previous) || previous.value.kind !== 'PRODUCT') {
        return 'unavailable' as const;
      }
      const next = yield* proposedBindingSelector(transaction, scope, operationAt, binding.ruleRevisionRef);
      if (
        Option.isNone(next) ||
        next.value.kind !== 'PRODUCT' ||
        !sameProduct(previous.value.productRef, next.value.productRef) ||
        !(yield* bindingScope(scope, operationAt, binding))
      ) {
        return 'unavailable' as const;
      }
      return productDecision(yield* product(scope, operationAt, next.value.productRef));
    }).pipe(Effect.orElseSucceed((): OwnerAuthorizationOutcome => 'unavailable'));

  const bindingDecision: ProposedCurrentnessCheck = (transaction, input, target) => {
    const { operationAt, operationKey, scope } = input;
    if (
      target.kind !== 'assortment_binding' ||
      target.mode !== 'create' ||
      operationKey !== 'commerce.assortment.create-applicability-binding' ||
      target.proposal === undefined
    ) {
      return null;
    }
    const binding = target.proposal;
    const { channelRef, commerceMarketRef, storefrontRef } = binding.commercialScope;
    const retail = canonicalRetailBindingProfileId(binding.audience, scope.tenantId) !== undefined;
    const sharedB2C = binding.audience.kind === 'SHARED' && channelRef.resourceId === 'B2C';
    // SHARED on B2C or B2B, a Retail profile on B2C, a company on B2B; a Customer Group never reaches a company (D3).
    if (
      provableBindingChannel(binding.audience, channelRef.resourceId, scope.tenantId) === undefined ||
      commerceMarketRef === undefined ||
      storefrontRef === undefined
    ) {
      return null;
    }
    return Effect.gen(function* proveProposedBinding() {
      const individualAudience = retail ? 'retail' : 'visibilityProduct';
      const selected = yield* proposedBindingSelector(
        transaction,
        scope,
        operationAt,
        binding.ruleRevisionRef,
        sharedB2C ? 'sharedB2C' : individualAudience,
      );
      if (Option.isNone(selected)) {
        return 'unavailable' as const;
      }
      const companyAnswer = yield* companyDecision(scope, binding);
      if (companyAnswer !== 'allowed') {
        return companyAnswer;
      }
      if (!(yield* bindingScope(scope, operationAt, binding))) {
        return 'unavailable' as const;
      }
      return selected.value.kind === 'ALL'
        ? ('allowed' as const)
        : productDecision(yield* product(scope, operationAt, selected.value.productRef));
    }).pipe(Effect.orElseSucceed((): OwnerAuthorizationOutcome => 'unavailable'));
  };

  const check: ProposedCurrentnessCheck = (transaction, input, target) => {
    const { operation, operationAt, operationKey, scope } = input;
    if (operation !== 'action') {
      return null;
    }
    const revision = proposedRevision(input, target);
    if (revision !== undefined) {
      return revisionDecision(transaction, input, revision);
    }
    const replacement = proposedReplacement(input, target);
    if (replacement !== undefined) {
      return replacementDecision(transaction, input, replacement);
    }
    if (
      target.kind === 'assortment_rule' &&
      target.mode === 'create' &&
      operationKey === 'commerce.assortment.create-rule'
    ) {
      const { proposal } = target;
      if (proposal === undefined || scope.legalEntityId !== undefined) {
        return null;
      }
      if (proposal.selector.kind === 'ALL') {
        return Effect.succeed('allowed' as const);
      }
      if (proposal.selector.kind !== 'PRODUCT' || (proposal.purpose !== 'VISIBILITY' && proposal.effect !== 'DENY')) {
        return null;
      }
      return product(scope, operationAt, proposal.selector.productRef).pipe(Effect.map(productDecision));
    }
    const boundary = proposedBoundary(operationKey, target);
    if (boundary !== undefined) {
      return boundaryDecision(input, boundary);
    }
    return bindingDecision(transaction, input, target);
  };
  return check;
});

const makeAssortmentOwnerAuthorizationOverlay = (
  checkFixture?: FixtureCurrentnessCheck,
  checkProposed?: ProposedCurrentnessCheck,
): OwnerAuthorizationOverlayService => ({
  authorize: (transaction, input) => {
    const target = assortmentCurrentnessTargetFromFacts(input.ownerFacts);
    if (
      (input.operationKey === revisionAction && proposedRevision(input, target) === undefined) ||
      (input.operationKey === replacementAction && proposedReplacement(input, target) === undefined)
    ) {
      return Effect.succeed('unavailable' as const);
    }
    if (target === undefined) {
      // No Assortment Current question: the entrypoint gate alone answers this operation. Anything the
      // owner cannot place (a leftover owner-held target) keeps the Core fail-closed default.
      return input.targets.length === 0
        ? Effect.succeed('allowed' as const)
        : failClosedOwnerAuthorizationOverlay.authorize(transaction, input);
    }
    if (
      input.owningModuleKey !== 'commerce.assortment' ||
      transaction.scope.tenantId !== input.scope.tenantId ||
      transaction.scope.legalEntityId !== input.scope.legalEntityId
    ) {
      return Effect.succeed('unavailable' as const);
    }
    if (
      target.kind === 'assortment_fixture' &&
      target.commandFingerprint !== undefined &&
      input.operation === 'action' &&
      input.operationKey === importSymmyRuleActionKey &&
      checkFixture !== undefined
    ) {
      return checkFixture(input.scope, input.operationAt, target.commandFingerprint);
    }
    const proposal = checkProposed?.(transaction, input, target);
    if (proposal !== undefined && proposal !== null) {
      return proposal;
    }
    return ordinaryOwnerDecision(transaction, input, target);
  },
});

export const assortmentOwnerAuthorizationOverlay = makeAssortmentOwnerAuthorizationOverlay();

export const assortmentOwnerAuthorizationOverlayLive = Layer.effect(
  OwnerAuthorizationOverlay,
  Effect.gen(function* installAssortmentOwnerCurrentness() {
    const { check } = yield* AssortmentFixtureOwnerCurrentness;
    const proposed = yield* proposedOwnerCheck;
    return makeAssortmentOwnerAuthorizationOverlay(check, proposed);
  }),
);

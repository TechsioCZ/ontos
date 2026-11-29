import { defineScopedRoutine, ScopedRoutineInvocationError } from '@app/core-runtime';
import { readScopedAdmittedWorkload } from '@app/core-runtime/access/enforcement';
import { readVerifiedGatewayWorkload } from '@app/core-runtime/auth/system-principal-context-provenance';
import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { DateTime, Effect, Match, Option, Redacted, Schema } from 'effect';
import type {
  AssortmentBindingAudience,
  CreateApplicabilityBindingPayload,
  CreateRulePayload,
  CreateRuleRevisionPayload,
  EndApplicabilityBindingPayload,
  ImportSymmyRulePayload,
  ReplaceApplicabilityBindingPayload,
  RetireRulePayload,
} from '../../shared/actions/policy-administration.ts';
import { projectSymmyRuleFixtureDatabaseCommand } from '../../shared/actions/policy-administration.ts';
import { assortmentMeaningFingerprint, ruleMeaning } from '../../shared/domain/policy-fingerprint.ts';
import type {
  applicabilityBindingEndFacts,
  applicabilityBindings,
  ruleRetirementFacts,
  ruleRevisions,
  stableRules,
} from '../database/schema.ts';
import { assortmentPolicyRecords } from './policy-records.repository.ts';
import type { AssortmentPolicyRecordFailure } from './policy-records.repository.ts';
import {
  AssortmentPolicyPersistenceUnavailable,
  AssortmentSymmyFixtureAccessDenied,
} from '../../shared/domain/policy-errors.ts';
import type { AssortmentPolicyConflictKind } from '../../shared/domain/policy-errors.ts';

type PersistenceUnavailable = InstanceType<typeof AssortmentPolicyPersistenceUnavailable>;

// Keep the owner-local persistence capability behind the service factory.  The
// Action boundary only receives AssortmentPolicyPersistence; this inferred
// transaction type avoids leaking Core's executor name into the governed
// handler dependency graph.
type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

const MODULE_KEY = 'commerce.assortment' as const;
const STABLE_RULE_TYPE = 'commerce.assortment.stable-rule' as const;
const RULE_REVISION_TYPE = 'commerce.assortment.rule-revision' as const;
const BINDING_TYPE = 'commerce.assortment.applicability-binding' as const;

export const stableRuleRef = (tenantId: string, resourceId: string) => ({
  moduleId: MODULE_KEY,
  resourceId,
  resourceType: STABLE_RULE_TYPE,
  tenantId,
});
export const ruleRevisionRef = (tenantId: string, resourceId: string, revision: number) => ({
  ownerModuleId: MODULE_KEY,
  revision: String(revision),
  sourceRef: { moduleId: MODULE_KEY, resourceId, resourceType: RULE_REVISION_TYPE, tenantId },
});
export const bindingRef = (tenantId: string, resourceId: string) => ({
  moduleId: MODULE_KEY,
  resourceId,
  resourceType: BINDING_TYPE,
  tenantId,
});

export { assortmentMeaningFingerprint } from '../../shared/domain/policy-fingerprint.ts';

export type PolicyConflict = Readonly<{ readonly conflict: AssortmentPolicyConflictKind; readonly kind: 'conflict' }>;
export type PolicyNotFound = Readonly<{ readonly kind: 'not_found' }>;
export type PolicyStale = Readonly<{ readonly kind: 'stale_basis' }>;
export type PolicyLifecycle = Readonly<{ readonly kind: 'lifecycle_conflict' }>;

export interface AssortmentPolicyPersistence {
  readonly createBinding: (
    input: CreateApplicabilityBindingPayload &
      Readonly<{ actionInvocationId: string; actorPrincipalId: string; legalEntityId: string; tenantId: string }>,
  ) => Effect.Effect<
    Readonly<{ readonly bindingId: string; readonly created: boolean }> | PolicyConflict | PolicyNotFound,
    PersistenceUnavailable
  >;
  readonly createRule: (
    input: CreateRulePayload & Readonly<{ actionInvocationId: string; actorPrincipalId: string; tenantId: string }>,
  ) => Effect.Effect<
    | Readonly<{
        readonly created: boolean;
        readonly initialRevisionNumber: number;
        readonly initialRuleRevisionId: string;
        readonly meaningFingerprint: string;
        readonly stableRuleId: string;
      }>
    | PolicyConflict,
    PersistenceUnavailable
  >;
  readonly createRuleRevision: (
    input: CreateRuleRevisionPayload &
      Readonly<{ actionInvocationId: string; actorPrincipalId: string; tenantId: string }>,
  ) => Effect.Effect<
    | Readonly<{
        readonly created: boolean;
        readonly meaningFingerprint: string;
        readonly revisionNumber: number;
        readonly ruleRevisionId: string;
      }>
    | PolicyConflict
    | PolicyNotFound
    | PolicyStale,
    PersistenceUnavailable
  >;
  readonly endBinding: (
    input: EndApplicabilityBindingPayload &
      Readonly<{ actionInvocationId: string; actorPrincipalId: string; legalEntityId: string; tenantId: string }>,
  ) => Effect.Effect<
    Readonly<{ readonly ended: boolean }> | PolicyConflict | PolicyNotFound | PolicyStale | PolicyLifecycle,
    PersistenceUnavailable
  >;
  readonly replaceBinding: (
    input: ReplaceApplicabilityBindingPayload &
      Readonly<{ actionInvocationId: string; actorPrincipalId: string; legalEntityId: string; tenantId: string }>,
  ) => Effect.Effect<
    | Readonly<{ readonly createdBindingId: string; readonly endedBindingId: string; readonly replaced: boolean }>
    | PolicyConflict
    | PolicyNotFound
    | PolicyStale
    | PolicyLifecycle,
    PersistenceUnavailable
  >;
  readonly retireRule: (
    input: RetireRulePayload & Readonly<{ actionInvocationId: string; actorPrincipalId: string; tenantId: string }>,
  ) => Effect.Effect<
    Readonly<{ readonly retired: boolean }> | PolicyConflict | PolicyNotFound | PolicyStale,
    PersistenceUnavailable
  >;
}

const unavailable = (cause?: unknown): PersistenceUnavailable => {
  const failure = new AssortmentPolicyPersistenceUnavailable({
    code: 'assortment_policy_persistence_unavailable',
    reason: 'Assortment policy persistence is temporarily unavailable',
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

const query = <Value, Failure>(effect: Effect.Effect<Value, Failure>): Effect.Effect<Value, PersistenceUnavailable> =>
  effect.pipe(Effect.mapError(unavailable));

const uniqueViolationSqlState = ['23', '505'].join('');
const PolicyWriteConstraintNameSchema = Schema.Literals([
  'assortment_binding_end_facts_binding_uk',
  'assortment_binding_end_facts_idempotency_uk',
  'assortment_bindings_idempotency_uk',
  'assortment_rule_retirement_facts_idempotency_uk',
  'assortment_rule_retirement_facts_rule_uk',
  'assortment_rule_revisions_idempotency_uk',
  'assortment_rule_revisions_stable_number_uk',
  'assortment_stable_rules_code_uk',
  'assortment_stable_rules_idempotency_uk',
]);
type PolicyWriteConstraintName = typeof PolicyWriteConstraintNameSchema.Type;
const policyWriteConflictConstraints = {
  assortment_binding_end_facts_binding_uk: 'LIFECYCLE',
  assortment_binding_end_facts_idempotency_uk: 'IDEMPOTENCY_REUSED',
  assortment_bindings_idempotency_uk: 'IDEMPOTENCY_REUSED',
  assortment_rule_retirement_facts_idempotency_uk: 'IDEMPOTENCY_REUSED',
  assortment_rule_retirement_facts_rule_uk: 'LIFECYCLE',
  assortment_rule_revisions_idempotency_uk: 'IDEMPOTENCY_REUSED',
  assortment_rule_revisions_stable_number_uk: 'STALE_BASIS',
  assortment_stable_rules_code_uk: 'BUSINESS_CODE',
  assortment_stable_rules_idempotency_uk: 'IDEMPOTENCY_REUSED',
} satisfies Readonly<Record<PolicyWriteConstraintName, AssortmentPolicyConflictKind>>;
const conflictOf = (failure: AssortmentPolicyRecordFailure): AssortmentPolicyConflictKind | undefined => {
  if (
    !Schema.is(ScopedRoutineInvocationError)(failure) ||
    Option.getOrUndefined(failure.postgresCode) !== uniqueViolationSqlState
  ) {
    return undefined;
  }
  const constraint = Option.getOrUndefined(failure.constraint);
  return constraint === undefined || !Schema.is(PolicyWriteConstraintNameSchema)(constraint)
    ? undefined
    : policyWriteConflictConstraints[constraint];
};

/** An append: a unique constraint of this write is its domain conflict, anything else is unavailability. */
const mutation = <Value>(
  effect: Effect.Effect<Option.Option<Value>, AssortmentPolicyRecordFailure>,
): Effect.Effect<Value | PolicyConflict, PersistenceUnavailable> =>
  effect.pipe(
    Effect.matchEffect({
      onFailure: (failure) => {
        const conflict = conflictOf(failure);
        return conflict === undefined
          ? Effect.fail(unavailable(failure))
          : Effect.succeed<PolicyConflict>({ conflict, kind: 'conflict' });
      },
      onSuccess: Option.match({
        onNone: () => Effect.fail(unavailable()),
        onSome: (value: Value) => Effect.succeed(value),
      }),
    }),
  );

const selectorTargetAll = () => ({ id: null, ownerModuleId: null, type: null });
const selectorTargetCategory = ({
  categoryRef,
}: Extract<CreateRulePayload['selector'], { readonly kind: 'CATEGORY' }>) => ({
  id: categoryRef.resourceId,
  ownerModuleId: categoryRef.moduleId,
  type: categoryRef.resourceType,
});
const selectorTargetPackageOption = ({
  packageOptionRef,
}: Extract<CreateRulePayload['selector'], { readonly kind: 'PACKAGE_OPTION' }>) => ({
  id: packageOptionRef.resourceId,
  ownerModuleId: packageOptionRef.moduleId,
  type: packageOptionRef.resourceType,
});
const selectorTargetProduct = ({
  productRef,
}: Extract<CreateRulePayload['selector'], { readonly kind: 'PRODUCT' }>) => ({
  id: productRef.resourceId,
  ownerModuleId: productRef.moduleId,
  type: productRef.resourceType,
});
const selectorTargetVariant = ({
  variantRef,
}: Extract<CreateRulePayload['selector'], { readonly kind: 'VARIANT' }>) => ({
  id: variantRef.resourceId,
  ownerModuleId: variantRef.moduleId,
  type: variantRef.resourceType,
});
const selectorTarget = (selector: CreateRulePayload['selector']) =>
  Match.value(selector).pipe(
    Match.discriminatorsExhaustive('kind')({
      ALL: selectorTargetAll,
      CATEGORY: selectorTargetCategory,
      PACKAGE_OPTION: selectorTargetPackageOption,
      PRODUCT: selectorTargetProduct,
      VARIANT: selectorTargetVariant,
    }),
  );

const selectorTenantAll = (): string | undefined => Option.getOrUndefined(Option.none<string>());
const selectorTenantCategory = ({
  categoryRef,
}: Extract<CreateRulePayload['selector'], { readonly kind: 'CATEGORY' }>) => categoryRef.tenantId;
const selectorTenantPackageOption = ({
  packageOptionRef,
}: Extract<CreateRulePayload['selector'], { readonly kind: 'PACKAGE_OPTION' }>) => packageOptionRef.tenantId;
const selectorTenantProduct = ({ productRef }: Extract<CreateRulePayload['selector'], { readonly kind: 'PRODUCT' }>) =>
  productRef.tenantId;
const selectorTenantVariant = ({ variantRef }: Extract<CreateRulePayload['selector'], { readonly kind: 'VARIANT' }>) =>
  variantRef.tenantId;
const selectorTenant = (selector: CreateRulePayload['selector']): string | undefined =>
  Match.value(selector).pipe(
    Match.discriminatorsExhaustive('kind')({
      ALL: selectorTenantAll,
      CATEGORY: selectorTenantCategory,
      PACKAGE_OPTION: selectorTenantPackageOption,
      PRODUCT: selectorTenantProduct,
      VARIANT: selectorTenantVariant,
    }),
  );

const trustedTenant = (scope: OperationalScope, tenantId: string, refs: readonly (string | undefined)[]): boolean =>
  tenantId === scope.tenantId && refs.every((ref) => ref === undefined || ref === scope.tenantId);

const audienceColumns = (audience: AssortmentBindingAudience) => {
  if (audience.kind === 'SHARED') {
    return {
      bindingKind: 'SHARED' as const,
      customerGroupResourceId: null,
      subjectKind: null,
      subjectResourceId: null,
    };
  }
  if (audience.kind === 'COMMERCE_CUSTOMER_GROUP') {
    return {
      bindingKind: 'COMMERCE_CUSTOMER_GROUP' as const,
      customerGroupResourceId: audience.groupRef.resourceId,
      subjectKind: null,
      subjectResourceId: null,
    };
  }
  const { subject } = audience;
  return {
    bindingKind: 'SUBJECT' as const,
    customerGroupResourceId: null,
    subjectKind: subject.kind,
    subjectResourceId:
      subject.kind === 'COUNTERPARTY' ? subject.counterpartyRef.resourceId : subject.profileRef.resourceId,
  };
};

const audienceTenantId = (audience: AssortmentBindingAudience): string | undefined => {
  if (audience.kind === 'SHARED') {
    return undefined;
  }
  if (audience.kind === 'COMMERCE_CUSTOMER_GROUP') {
    return audience.groupRef.tenantId;
  }
  if (audience.subject.kind === 'COUNTERPARTY') {
    return audience.subject.counterpartyRef.tenantId;
  }
  return audience.subject.profileRef.tenantId;
};

const bindingInputFingerprint = (input: {
  readonly audience: AssortmentBindingAudience;
  readonly commercialScope: CreateApplicabilityBindingPayload['commercialScope'];
  readonly effectiveFrom: CreateApplicabilityBindingPayload['effectiveFrom'];
  readonly ruleRevisionRef: CreateApplicabilityBindingPayload['ruleRevisionRef'];
}) => {
  const audience = audienceColumns(input.audience);
  return assortmentMeaningFingerprint({
    ...audience,
    channelResourceId: input.commercialScope.channelRef.resourceId,
    effectiveFrom: DateTime.formatIso(input.effectiveFrom),
    marketResourceId: input.commercialScope.commerceMarketRef?.resourceId ?? null,
    ruleRevisionId: input.ruleRevisionRef.sourceRef.resourceId,
    storefrontResourceId: input.commercialScope.storefrontRef?.resourceId ?? null,
  });
};

const bindingFingerprint = (row: {
  readonly bindingKind: string;
  readonly channelResourceId: string;
  readonly customerGroupResourceId: string | null;
  readonly effectiveFrom: Date;
  readonly marketResourceId: string | null;
  readonly ruleRevisionId: string;
  readonly storefrontResourceId: string | null;
  readonly subjectKind: string | null;
  readonly subjectResourceId: string | null;
}) =>
  assortmentMeaningFingerprint({
    bindingKind: row.bindingKind,
    channelResourceId: row.channelResourceId,
    customerGroupResourceId: row.customerGroupResourceId,
    effectiveFrom: DateTime.formatIso(DateTime.makeUnsafe(row.effectiveFrom)),
    marketResourceId: row.marketResourceId,
    ruleRevisionId: row.ruleRevisionId,
    storefrontResourceId: row.storefrontResourceId,
    subjectKind: row.subjectKind,
    subjectResourceId: row.subjectResourceId,
  });

type CreateRuleReplayStable = Pick<
  typeof stableRules.$inferSelect,
  | 'actionInvocationId'
  | 'actorPrincipalId'
  | 'idempotencyKey'
  | 'provenanceRef'
  | 'reason'
  | 'stableCode'
  | 'stableRuleId'
>;
type CreateRuleReplayRevision = Pick<
  typeof ruleRevisions.$inferSelect,
  | 'actionInvocationId'
  | 'actorPrincipalId'
  | 'idempotencyKey'
  | 'provenanceRef'
  | 'reason'
  | 'revisionNumber'
  | 'semanticFingerprint'
  | 'stableRuleId'
>;
type CreateRuleReplayInput = CreateRulePayload & Readonly<{ actionInvocationId: string; actorPrincipalId: string }>;

export const matchesCreateRuleReplay = (
  stable: CreateRuleReplayStable,
  revision: CreateRuleReplayRevision,
  input: CreateRuleReplayInput,
): boolean =>
  [
    stable.actionInvocationId === input.actionInvocationId,
    stable.actorPrincipalId === input.actorPrincipalId,
    stable.idempotencyKey === input.actionInvocationId,
    stable.provenanceRef === input.provenanceRef,
    stable.reason === input.reason,
    stable.stableCode === input.stableCode,
    revision.actionInvocationId === input.actionInvocationId,
    revision.actorPrincipalId === input.actorPrincipalId,
    revision.idempotencyKey === input.actionInvocationId,
    revision.provenanceRef === input.provenanceRef,
    revision.reason === input.reason,
    revision.revisionNumber === 1,
    revision.semanticFingerprint === assortmentMeaningFingerprint(ruleMeaning(input)),
    revision.stableRuleId === stable.stableRuleId,
  ].every(Boolean);

type RuleRevisionReplayRow = Pick<
  typeof ruleRevisions.$inferSelect,
  | 'actionInvocationId'
  | 'actorPrincipalId'
  | 'idempotencyKey'
  | 'provenanceRef'
  | 'reason'
  | 'revisionNumber'
  | 'semanticFingerprint'
  | 'stableRuleId'
>;
type RuleRevisionReplayInput = CreateRuleRevisionPayload &
  Readonly<{ actionInvocationId: string; actorPrincipalId: string }>;

export const matchesRuleRevisionReplay = (row: RuleRevisionReplayRow, input: RuleRevisionReplayInput): boolean =>
  [
    row.actionInvocationId === input.actionInvocationId,
    row.actorPrincipalId === input.actorPrincipalId,
    row.idempotencyKey === input.actionInvocationId,
    row.provenanceRef === input.provenanceRef,
    row.reason === input.reason,
    row.semanticFingerprint === assortmentMeaningFingerprint(ruleMeaning(input)),
    row.stableRuleId === input.stableRuleRef.resourceId,
  ].every(Boolean);

type RetirementReplayRow = Pick<
  typeof ruleRetirementFacts.$inferSelect,
  | 'actionInvocationId'
  | 'actorPrincipalId'
  | 'effectiveAt'
  | 'idempotencyKey'
  | 'provenanceRef'
  | 'reason'
  | 'stableRuleId'
>;
type RetirementReplayInput = RetireRulePayload & Readonly<{ actionInvocationId: string; actorPrincipalId: string }>;

export const matchesRetirementReplay = (row: RetirementReplayRow, input: RetirementReplayInput): boolean =>
  [
    row.actionInvocationId === input.actionInvocationId,
    row.actorPrincipalId === input.actorPrincipalId,
    row.effectiveAt.getTime() === DateTime.toDateUtc(input.effectiveAt).getTime(),
    row.idempotencyKey === input.actionInvocationId,
    row.provenanceRef === input.provenanceRef,
    row.reason === input.reason,
    row.stableRuleId === input.stableRuleRef.resourceId,
  ].every(Boolean);

type BindingReplayRow = Pick<
  typeof applicabilityBindings.$inferSelect,
  'actionInvocationId' | 'actorPrincipalId' | 'idempotencyKey' | 'provenanceRef' | 'reason' | 'applicabilityBindingId'
> &
  Parameters<typeof bindingFingerprint>[0];
type BindingReplayInput = CreateApplicabilityBindingPayload &
  Readonly<{ actionInvocationId: string; actorPrincipalId: string }>;

export const matchesBindingReplay = (row: BindingReplayRow, input: BindingReplayInput): boolean =>
  [
    row.actionInvocationId === input.actionInvocationId,
    row.actorPrincipalId === input.actorPrincipalId,
    row.idempotencyKey === input.actionInvocationId,
    row.provenanceRef === input.provenanceRef,
    row.reason === input.reason,
    bindingFingerprint(row) === bindingInputFingerprint(input),
  ].every(Boolean);

type BindingEndReplayRow = Pick<
  typeof applicabilityBindingEndFacts.$inferSelect,
  | 'actionInvocationId'
  | 'actorPrincipalId'
  | 'applicabilityBindingId'
  | 'effectiveAt'
  | 'idempotencyKey'
  | 'provenanceRef'
  | 'reason'
>;
type BindingEndReplayInput = EndApplicabilityBindingPayload &
  Readonly<{ actionInvocationId: string; actorPrincipalId: string }>;

export const matchesBindingEndReplay = (row: BindingEndReplayRow, input: BindingEndReplayInput): boolean =>
  [
    row.actionInvocationId === input.actionInvocationId,
    row.actorPrincipalId === input.actorPrincipalId,
    row.applicabilityBindingId === input.applicabilityBindingRef.resourceId,
    row.effectiveAt.getTime() === DateTime.toDateUtc(input.effectiveAt).getTime(),
    row.idempotencyKey === input.actionInvocationId,
    row.provenanceRef === input.provenanceRef,
    row.reason === input.reason,
  ].every(Boolean);

type ReplacementReplayInput = ReplaceApplicabilityBindingPayload &
  Readonly<{ actionInvocationId: string; actorPrincipalId: string }>;

export const matchesReplacementReplay = (
  binding: BindingReplayRow,
  end: BindingEndReplayRow,
  input: ReplacementReplayInput,
): boolean =>
  [
    binding.actionInvocationId === input.actionInvocationId,
    binding.actorPrincipalId === input.actorPrincipalId,
    binding.applicabilityBindingId !== input.existingBindingRef.resourceId,
    binding.idempotencyKey === input.actionInvocationId,
    binding.provenanceRef === input.provenanceRef,
    binding.reason === input.reason,
    bindingFingerprint(binding) ===
      bindingInputFingerprint({
        audience: input.proposedAudience,
        commercialScope: input.proposedCommercialScope,
        effectiveFrom: input.proposedEffectiveFrom,
        ruleRevisionRef: input.proposedRuleRevisionRef,
      }),
    end.actionInvocationId === input.actionInvocationId,
    end.actorPrincipalId === input.actorPrincipalId,
    end.applicabilityBindingId === input.existingBindingRef.resourceId,
    end.effectiveAt.getTime() === DateTime.toDateUtc(input.effectiveAt).getTime(),
    end.idempotencyKey === input.actionInvocationId,
    end.provenanceRef === input.provenanceRef,
    end.reason === input.reason,
  ].every(Boolean);

const trustedReplacementInput = (
  scope: OperationalScope,
  input: ReplaceApplicabilityBindingPayload & Readonly<{ legalEntityId: string; tenantId: string }>,
): boolean =>
  trustedTenant(scope, input.tenantId, [
    input.existingBindingRef.tenantId,
    input.proposedRuleRevisionRef.sourceRef.tenantId,
    input.proposedCommercialScope.channelRef.tenantId,
    input.proposedCommercialScope.sellingLegalEntityRef.tenantId,
    input.proposedCommercialScope.commerceMarketRef?.tenantId,
    input.proposedCommercialScope.storefrontRef?.tenantId,
    audienceTenantId(input.proposedAudience),
  ]) &&
  scope.legalEntityId === input.legalEntityId &&
  input.proposedCommercialScope.sellingLegalEntityRef.resourceId === input.legalEntityId;

/** Who appended a record and why; the Action invocation is also its idempotency key. */
const attributionOf = (
  input: Readonly<{ actionInvocationId: string; actorPrincipalId: string; provenanceRef: string; reason: string }>,
) => ({
  actionInvocationId: input.actionInvocationId,
  actorPrincipalId: input.actorPrincipalId,
  idempotencyKey: input.actionInvocationId,
  provenanceRef: input.provenanceRef,
  reason: input.reason,
});

export const assortmentPolicyPersistenceForScope = (
  transaction: ScopedTransaction,
  scope: OperationalScope,
): AssortmentPolicyPersistence => {
  const records = assortmentPolicyRecords(transaction);

  const createRule: AssortmentPolicyPersistence['createRule'] = Effect.fn(
    'assortmentPolicyPersistenceForScope.createRule',
  )(function* createRuleEffect(input) {
    if (!trustedTenant(scope, input.tenantId, [selectorTenant(input.selector)])) {
      return yield* unavailable();
    }
    const byInvocation = yield* query(records.findStableRule({ idempotencyKey: input.actionInvocationId }));
    if (Option.isSome(byInvocation)) {
      const { stableRuleId } = byInvocation.value;
      const revision = yield* query(
        records.findRuleRevision({ idempotencyKey: input.actionInvocationId, stableRuleId }),
      );
      if (Option.isNone(revision)) {
        return yield* unavailable();
      }
      if (!matchesCreateRuleReplay(byInvocation.value, revision.value, input)) {
        return { conflict: 'IDEMPOTENCY_REUSED' as const, kind: 'conflict' as const };
      }
      return {
        created: false,
        initialRevisionNumber: revision.value.revisionNumber,
        initialRuleRevisionId: revision.value.ruleRevisionId,
        meaningFingerprint: revision.value.semanticFingerprint,
        stableRuleId,
      };
    }
    const duplicate = yield* query(records.findStableRule({ stableCode: input.stableCode }));
    if (Option.isSome(duplicate)) {
      return { conflict: 'BUSINESS_CODE' as const, kind: 'conflict' };
    }
    const row = yield* mutation(records.appendStableRule({ ...attributionOf(input), stableCode: input.stableCode }));
    if ('kind' in row) {
      return row;
    }
    const target = selectorTarget(input.selector);
    const meaningFingerprint = assortmentMeaningFingerprint(ruleMeaning(input));
    const revision = yield* mutation(
      records.appendRuleRevision({
        ...attributionOf(input),
        effect: input.effect,
        purpose: input.purpose,
        revisionNumber: 1,
        selectorKind: input.selector.kind,
        selectorTargetOwnerModuleId: target.ownerModuleId,
        selectorTargetResourceId: target.id,
        selectorTargetResourceType: target.type,
        semanticFingerprint: meaningFingerprint,
        stableRuleId: row.stableRuleId,
      }),
    );
    if ('kind' in revision) {
      return revision;
    }
    return {
      created: true,
      initialRevisionNumber: revision.revisionNumber,
      initialRuleRevisionId: revision.ruleRevisionId,
      meaningFingerprint,
      stableRuleId: row.stableRuleId,
    };
  });

  const createRuleRevision: AssortmentPolicyPersistence['createRuleRevision'] = Effect.fn(
    'assortmentPolicyPersistenceForScope.createRuleRevision',
  )(function* createRuleRevisionEffect(input) {
    if (!trustedTenant(scope, input.tenantId, [input.stableRuleRef.tenantId, selectorTenant(input.selector)])) {
      return yield* unavailable();
    }
    const replay = yield* query(records.findRuleRevision({ idempotencyKey: input.actionInvocationId }));
    if (Option.isSome(replay)) {
      if (!matchesRuleRevisionReplay(replay.value, input)) {
        return { conflict: 'IDEMPOTENCY_REUSED' as const, kind: 'conflict' as const };
      }
      return {
        created: false,
        meaningFingerprint: replay.value.semanticFingerprint,
        revisionNumber: replay.value.revisionNumber,
        ruleRevisionId: replay.value.ruleRevisionId,
      };
    }
    const { resourceId: stableRuleId } = input.stableRuleRef;
    const stable = yield* query(records.findStableRule({ lock: true, stableRuleId }));
    if (Option.isNone(stable)) {
      return { kind: 'not_found' as const };
    }
    if (Option.isSome(yield* query(records.findRuleRetirement({ stableRuleId })))) {
      return { conflict: 'LIFECYCLE' as const, kind: 'conflict' as const };
    }
    const latest = yield* query(records.findRuleRevision({ stableRuleId }));
    const latestNumber = Option.match(latest, { onNone: () => 0, onSome: ({ revisionNumber }) => revisionNumber });
    if (input.expectedLatestRevision !== latestNumber) {
      return { kind: 'stale_basis' as const };
    }
    const target = selectorTarget(input.selector);
    const meaningFingerprint = assortmentMeaningFingerprint(ruleMeaning(input));
    const row = yield* mutation(
      records.appendRuleRevision({
        ...attributionOf(input),
        effect: input.effect,
        purpose: input.purpose,
        revisionNumber: latestNumber + 1,
        selectorKind: input.selector.kind,
        selectorTargetOwnerModuleId: target.ownerModuleId,
        selectorTargetResourceId: target.id,
        selectorTargetResourceType: target.type,
        semanticFingerprint: meaningFingerprint,
        stableRuleId,
      }),
    );
    if ('kind' in row) {
      return row;
    }
    return {
      created: true,
      meaningFingerprint,
      revisionNumber: row.revisionNumber,
      ruleRevisionId: row.ruleRevisionId,
    };
  });

  const retireRule: AssortmentPolicyPersistence['retireRule'] = Effect.fn(
    'assortmentPolicyPersistenceForScope.retireRule',
  )(function* retireRuleEffect(input) {
    if (!trustedTenant(scope, input.tenantId, [input.stableRuleRef.tenantId])) {
      return yield* unavailable();
    }
    const replay = yield* query(records.findRuleRetirement({ idempotencyKey: input.actionInvocationId }));
    if (Option.isSome(replay)) {
      if (!matchesRetirementReplay(replay.value, input)) {
        return { conflict: 'IDEMPOTENCY_REUSED' as const, kind: 'conflict' as const };
      }
      return { retired: false };
    }
    const { resourceId: stableRuleId } = input.stableRuleRef;
    const stable = yield* query(records.findStableRule({ lock: true, stableRuleId }));
    if (Option.isNone(stable)) {
      return { kind: 'not_found' as const };
    }
    const latest = yield* query(records.findRuleRevision({ stableRuleId }));
    if (Option.isNone(latest)) {
      return yield* unavailable();
    }
    if (
      input.expectedBasisFingerprint !==
      assortmentMeaningFingerprint({
        latestRevisionId: latest.value.ruleRevisionId,
        latestRevisionNumber: latest.value.revisionNumber,
        retired: false,
        stableCode: stable.value.stableCode,
      })
    ) {
      return { kind: 'stale_basis' as const };
    }
    if (Option.isSome(yield* query(records.findRuleRetirement({ stableRuleId })))) {
      return { conflict: 'LIFECYCLE' as const, kind: 'conflict' as const };
    }
    const inserted = yield* mutation(
      records.appendRuleRetirement({
        ...attributionOf(input),
        effectiveAt: input.effectiveAt,
        stableRuleId,
      }),
    );
    if ('kind' in inserted) {
      return inserted;
    }
    return { retired: true };
  });

  const createBinding: AssortmentPolicyPersistence['createBinding'] = Effect.fn(
    'assortmentPolicyPersistenceForScope.createBinding',
  )(function* createBindingEffect(input) {
    const bindingRefs = [
      input.ruleRevisionRef.sourceRef.tenantId,
      input.commercialScope.channelRef.tenantId,
      input.commercialScope.sellingLegalEntityRef.tenantId,
      input.commercialScope.commerceMarketRef?.tenantId,
      input.commercialScope.storefrontRef?.tenantId,
      audienceTenantId(input.audience),
    ];
    if (
      !trustedTenant(scope, input.tenantId, bindingRefs) ||
      scope.legalEntityId !== input.legalEntityId ||
      input.commercialScope.sellingLegalEntityRef.resourceId !== input.legalEntityId
    ) {
      return yield* unavailable();
    }
    const byInvocation = yield* query(records.findBinding({ idempotencyKey: input.actionInvocationId }));
    if (Option.isSome(byInvocation)) {
      if (!matchesBindingReplay(byInvocation.value, input)) {
        return { conflict: 'IDEMPOTENCY_REUSED' as const, kind: 'conflict' as const };
      }
      return { bindingId: byInvocation.value.applicabilityBindingId, created: false };
    }
    const revision = yield* query(
      records.findRuleRevision({ ruleRevisionId: input.ruleRevisionRef.sourceRef.resourceId }),
    );
    if (Option.isNone(revision)) {
      return { kind: 'not_found' as const };
    }
    const { stableRuleId } = revision.value;
    if (Option.isNone(yield* query(records.findStableRule({ lock: true, stableRuleId })))) {
      return { kind: 'not_found' as const };
    }
    if (Option.isSome(yield* query(records.findRuleRetirement({ stableRuleId })))) {
      return { conflict: 'LIFECYCLE' as const, kind: 'conflict' as const };
    }
    const row = yield* mutation(
      records.appendBinding({
        ...audienceColumns(input.audience),
        ...attributionOf(input),
        channelResourceId: input.commercialScope.channelRef.resourceId,
        effectiveFrom: input.effectiveFrom,
        marketResourceId: input.commercialScope.commerceMarketRef?.resourceId ?? null,
        ruleRevisionId: input.ruleRevisionRef.sourceRef.resourceId,
        storefrontResourceId: input.commercialScope.storefrontRef?.resourceId ?? null,
      }),
    );
    if ('kind' in row) {
      return row;
    }
    return { bindingId: row.applicabilityBindingId, created: true };
  });

  const endBinding: AssortmentPolicyPersistence['endBinding'] = Effect.fn(
    'assortmentPolicyPersistenceForScope.endBinding',
  )(function* endBindingEffect(input) {
    if (
      !trustedTenant(scope, input.tenantId, [input.applicabilityBindingRef.tenantId]) ||
      scope.legalEntityId !== input.legalEntityId
    ) {
      return yield* unavailable();
    }
    const replay = yield* query(records.findBindingEnd({ idempotencyKey: input.actionInvocationId }));
    if (Option.isSome(replay)) {
      if (!matchesBindingEndReplay(replay.value, input)) {
        return { conflict: 'IDEMPOTENCY_REUSED' as const, kind: 'conflict' as const };
      }
      return { ended: false };
    }
    const { resourceId: applicabilityBindingId } = input.applicabilityBindingRef;
    const binding = yield* query(records.findBinding({ applicabilityBindingId, lock: true }));
    if (Option.isNone(binding)) {
      return { kind: 'not_found' as const };
    }
    if (input.expectedBasisFingerprint !== bindingFingerprint(binding.value)) {
      return { kind: 'stale_basis' as const };
    }
    if (Option.isSome(yield* query(records.findBindingEnd({ applicabilityBindingId })))) {
      return { kind: 'lifecycle_conflict' as const };
    }
    const inserted = yield* mutation(
      records.appendBindingEnd({
        ...attributionOf(input),
        applicabilityBindingId,
        effectiveAt: input.effectiveAt,
      }),
    );
    if ('kind' in inserted) {
      return inserted;
    }
    return { ended: true };
  });

  const replaceBinding: AssortmentPolicyPersistence['replaceBinding'] = Effect.fn(
    'assortmentPolicyPersistenceForScope.replaceBinding',
  )(function* replaceBindingEffect(input) {
    if (!trustedReplacementInput(scope, input)) {
      return yield* unavailable();
    }
    const replay = yield* query(records.findBinding({ idempotencyKey: input.actionInvocationId }));
    if (Option.isSome(replay)) {
      const replayEnd = yield* query(records.findBindingEnd({ idempotencyKey: input.actionInvocationId }));
      if (Option.isNone(replayEnd) || !matchesReplacementReplay(replay.value, replayEnd.value, input)) {
        return { conflict: 'IDEMPOTENCY_REUSED' as const, kind: 'conflict' as const };
      }
      return {
        createdBindingId: replay.value.applicabilityBindingId,
        endedBindingId: replayEnd.value.applicabilityBindingId,
        replaced: false,
      };
    }
    const { resourceId: applicabilityBindingId } = input.existingBindingRef;
    const old = yield* query(records.findBinding({ applicabilityBindingId, lock: true }));
    if (Option.isNone(old)) {
      return { kind: 'not_found' as const };
    }
    if (input.expectedExistingBasisFingerprint !== bindingFingerprint(old.value)) {
      return { kind: 'stale_basis' as const };
    }
    if (Option.isSome(yield* query(records.findBindingEnd({ applicabilityBindingId })))) {
      return { kind: 'lifecycle_conflict' as const };
    }
    const revision = yield* query(
      records.findRuleRevision({ ruleRevisionId: input.proposedRuleRevisionRef.sourceRef.resourceId }),
    );
    if (Option.isNone(revision)) {
      return { kind: 'not_found' as const };
    }
    const { stableRuleId } = revision.value;
    if (Option.isNone(yield* query(records.findStableRule({ lock: true, stableRuleId })))) {
      return { kind: 'not_found' as const };
    }
    if (Option.isSome(yield* query(records.findRuleRetirement({ stableRuleId })))) {
      return { conflict: 'LIFECYCLE' as const, kind: 'conflict' as const };
    }
    const insertedEnd = yield* mutation(
      records.appendBindingEnd({
        ...attributionOf(input),
        applicabilityBindingId: old.value.applicabilityBindingId,
        effectiveAt: input.effectiveAt,
      }),
    );
    if ('kind' in insertedEnd) {
      return insertedEnd;
    }
    const created = yield* mutation(
      records.appendBinding({
        ...audienceColumns(input.proposedAudience),
        ...attributionOf(input),
        channelResourceId: input.proposedCommercialScope.channelRef.resourceId,
        effectiveFrom: input.proposedEffectiveFrom,
        marketResourceId: input.proposedCommercialScope.commerceMarketRef?.resourceId ?? null,
        ruleRevisionId: input.proposedRuleRevisionRef.sourceRef.resourceId,
        storefrontResourceId: input.proposedCommercialScope.storefrontRef?.resourceId ?? null,
      }),
    );
    if ('kind' in created) {
      return created;
    }
    return {
      createdBindingId: created.applicabilityBindingId,
      endedBindingId: old.value.applicabilityBindingId,
      replaced: true,
    };
  });

  return Object.freeze({
    createBinding,
    createRule,
    createRuleRevision,
    endBinding,
    replaceBinding,
    retireRule,
  });
};

export const assortmentPolicyServiceFactory = (transaction: ScopedTransaction, scope: OperationalScope) =>
  Effect.succeed(assortmentPolicyPersistenceForScope(transaction, scope));

export const assortmentSymmyRuleFixtureWorkload = 'commerce.assortment.symmy-fixture-rule-import';
const fixtureResourceId = Schema.String.check(Schema.isUUID());

const importSymmyRuleFixture = defineScopedRoutine({
  name: 'import_c14_rule_fixture',
  ownerModuleKey: MODULE_KEY,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'jsonb' },
  ],
  resultSchema: Schema.Struct({
    binding_id: fixtureResourceId,
    revision_id: fixtureResourceId,
    rule_id: fixtureResourceId,
  }),
  routineKey: 'commerce.assortment.import-c14-rule-fixture',
  schema: 'assortment',
});

export const assortmentSymmyRuleFixtureServiceFactory = (transaction: ScopedTransaction, scope: OperationalScope) =>
  Effect.succeed({
    persistFixture: Effect.fn('AssortmentPolicyPersistence.persistSymmyRuleFixture')(function* persist(
      payload: ImportSymmyRulePayload,
      actionInvocationId: string,
      permit: Redacted.Redacted,
    ) {
      const source = readVerifiedGatewayWorkload(scope);
      const admitted = yield* readScopedAdmittedWorkload(transaction, scope, assortmentSymmyRuleFixtureWorkload).pipe(
        Effect.mapError(unavailable),
      );
      const command = projectSymmyRuleFixtureDatabaseCommand(payload);
      if (!admitted || source === undefined || command === null) {
        return yield* new AssortmentSymmyFixtureAccessDenied({
          code: 'assortment_symmy_fixture_access_denied',
          reason: 'The exact internal fixture is outside the approved execution scope',
        });
      }
      const rows = yield* transaction
        .invoke(importSymmyRuleFixture, [
          actionInvocationId,
          scope.principalId,
          source.admissionInvocationId,
          source.originalPrincipalId,
          Redacted.value(permit),
          command,
        ])
        .pipe(Effect.mapError(unavailable));
      const [row] = rows;
      return row === undefined
        ? null
        : {
            bindingId: row.binding_id,
            created: true,
            initialRevisionNumber: 1,
            initialRuleRevisionId: row.revision_id,
            meaningFingerprint: command.fingerprint,
            stableRuleId: row.rule_id,
          };
    }),
  });

export type AssortmentSymmyRuleFixtureService = Effect.Success<
  ReturnType<typeof assortmentSymmyRuleFixtureServiceFactory>
>;

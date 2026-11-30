import { Context, DateTime, Effect, Layer, Match, Option, Schema } from 'effect';
import { failClosedOwnerAuthorizationOverlay, OwnerAuthorizationOverlay } from '@app/core-runtime';
import type {
  OperationalScope,
  OwnerAccessFacts,
  OwnerAuthorizationDecision,
  OwnerAuthorizationOverlayService,
  ScopedTransactionExecutor,
} from '@app/core-runtime';
import { AssortmentConfigurationRequestSchema } from '../../shared/domain/governed-read-contracts.ts';
import type {
  AssortmentConfigurationRequest,
  AssortmentConfigurationResponse,
} from '../../shared/domain/governed-read-contracts.ts';
import { AssortmentPolicyPersistenceUnavailable } from '../../shared/domain/policy-errors.ts';
import { assortmentConfigurationReadSourceForScope } from './governed-configuration-read.service.ts';
import { assortmentPolicyRecords } from './policy-records.repository.ts';
import { importSymmyRuleActionKey } from './symmy-rule-fixture-enrollment.ts';

type Configuration = AssortmentConfigurationResponse['configuration'];
type Failure = InstanceType<typeof AssortmentPolicyPersistenceUnavailable>;

/** One Assortment-owned record a Current check reads. It is never a capability: the gate owns that. */
export interface AssortmentRecordRef {
  readonly moduleId: string;
  readonly resourceId: string;
  readonly resourceType: string;
}

/**
 * Where a proposed Binding applies. Staff publish only `SHOP_WIDE`: the SHARED audience of the Selling Legal Entity's
 * B2C channel, narrowed to no Market and no Storefront. Everything else is `OTHER`.
 */
export const AssortmentBindingReachSchema = Schema.Literals(['OTHER', 'SHOP_WIDE']);
export type AssortmentBindingReach = typeof AssortmentBindingReachSchema.Type;

/** The one record a Rule selector names in another owner, whose existence that owner has to prove. */
export const AssortmentSelectorTargetKindSchema = Schema.Literals(['CATEGORY', 'PRODUCT']);
export type AssortmentSelectorTarget = Readonly<{
  readonly kind: typeof AssortmentSelectorTargetKindSchema.Type;
  readonly targetId: string;
}>;

/** What a proposed Rule means: its purpose and the selector, with the selected record's identity unless `ALL`. */
type ProposedRuleMeaning = Readonly<{
  readonly purpose: string;
  readonly selectorKind: string;
  readonly selectorTargetId?: string;
}>;

/**
 * The owner-local Current question one command or read asks about its own state.
 *
 * It replaces the removed Assortment permission targets: v2 gates the capability (scope-wide, O67-Q2)
 * and this seam only answers "is the record this command names still live and provable?". The target
 * travels from the payload as `accessOwnerFacts` (O70) so the overlay keeps reading owner state inside
 * Core's operation transaction without becoming a second permission system.
 */
export type AssortmentCurrentnessTarget =
  | Readonly<{ readonly kind: 'assortment_configuration'; readonly resource: AssortmentRecordRef }>
  | Readonly<{ readonly kind: 'assortment_decision' }>
  | Readonly<{
      readonly commandFingerprint?: string;
      readonly kind: 'assortment_fixture';
      readonly selectorKind: 'PRODUCT';
    }>
  | (ProposedRuleMeaning & Readonly<{ readonly kind: 'assortment_rule'; readonly mode: 'create' }>)
  | (ProposedRuleMeaning &
      Readonly<{
        readonly kind: 'assortment_rule';
        readonly mode: 'revision_create';
        readonly stableRule: AssortmentRecordRef;
      }>)
  | Readonly<{ readonly kind: 'assortment_rule'; readonly mode: 'retire'; readonly stableRule: AssortmentRecordRef }>
  | Readonly<{
      readonly kind: 'assortment_binding';
      readonly mode: 'create';
      readonly reach: AssortmentBindingReach;
      readonly ruleRevision: AssortmentRecordRef;
    }>
  | Readonly<{ readonly binding: AssortmentRecordRef; readonly kind: 'assortment_binding'; readonly mode: 'end' }>
  | Readonly<{
      readonly binding: AssortmentRecordRef;
      readonly kind: 'assortment_binding';
      readonly mode: 'replace';
      readonly reach: AssortmentBindingReach;
      readonly ruleRevision: AssortmentRecordRef;
    }>
  | Readonly<{ readonly kind: 'assortment_boundary'; readonly mode: 'create' }>
  | Readonly<{ readonly boundary: AssortmentRecordRef; readonly kind: 'assortment_boundary'; readonly mode: 'end' }>
  | Readonly<{
      readonly boundary: AssortmentRecordRef;
      readonly kind: 'assortment_boundary';
      readonly mode: 'replace';
    }>;

const CURRENTNESS = 'assortment.currentness';
const kindKey = `${CURRENTNESS}.kind` as const;
const modeKey = `${CURRENTNESS}.mode` as const;
const fixtureCommandFingerprintKey = `${CURRENTNESS}.fixtureCommandFingerprint` as const;
const selectorKindKey = `${CURRENTNESS}.selectorKind` as const;
const selectorTargetIdKey = `${CURRENTNESS}.selectorTargetId` as const;
const purposeKey = `${CURRENTNESS}.purpose` as const;
const reachKey = `${CURRENTNESS}.reach` as const;
const recordModuleKey = `${CURRENTNESS}.recordModuleKey` as const;
const recordTypeKey = `${CURRENTNESS}.recordType` as const;
const recordIdKey = `${CURRENTNESS}.recordId` as const;
const secondaryModuleKey = `${CURRENTNESS}.secondaryModuleKey` as const;
const secondaryTypeKey = `${CURRENTNESS}.secondaryType` as const;
const secondaryIdKey = `${CURRENTNESS}.secondaryId` as const;

const recordFacts = (record: AssortmentRecordRef): OwnerAccessFacts => ({
  [recordIdKey]: record.resourceId,
  [recordModuleKey]: record.moduleId,
  [recordTypeKey]: record.resourceType,
});
const secondaryRecordFacts = (record: AssortmentRecordRef): OwnerAccessFacts => ({
  [secondaryIdKey]: record.resourceId,
  [secondaryModuleKey]: record.moduleId,
  [secondaryTypeKey]: record.resourceType,
});

const bindingFacts = (
  value: Extract<AssortmentCurrentnessTarget, { readonly kind: 'assortment_binding' }>,
): OwnerAccessFacts => {
  if (value.mode === 'create') {
    return {
      [kindKey]: value.kind,
      [modeKey]: value.mode,
      [reachKey]: value.reach,
      ...recordFacts(value.ruleRevision),
    };
  }
  if (value.mode === 'end') {
    return { [kindKey]: value.kind, [modeKey]: value.mode, ...recordFacts(value.binding) };
  }
  return {
    [kindKey]: value.kind,
    [modeKey]: value.mode,
    [reachKey]: value.reach,
    ...recordFacts(value.binding),
    ...secondaryRecordFacts(value.ruleRevision),
  };
};

const boundaryFacts = (
  value: Extract<AssortmentCurrentnessTarget, { readonly kind: 'assortment_boundary' }>,
): OwnerAccessFacts =>
  value.mode === 'create'
    ? { [kindKey]: value.kind, [modeKey]: value.mode }
    : { [kindKey]: value.kind, [modeKey]: value.mode, ...recordFacts(value.boundary) };

const ruleFacts = (
  value: Extract<AssortmentCurrentnessTarget, { readonly kind: 'assortment_rule' }>,
): OwnerAccessFacts => {
  if (value.mode === 'retire') {
    return { [kindKey]: value.kind, [modeKey]: value.mode, ...recordFacts(value.stableRule) };
  }
  const selected = {
    [kindKey]: value.kind,
    [modeKey]: value.mode,
    [purposeKey]: value.purpose,
    [selectorKindKey]: value.selectorKind,
  };
  const meaning =
    value.selectorTargetId === undefined ? selected : { ...selected, [selectorTargetIdKey]: value.selectorTargetId };
  return value.mode === 'create' ? meaning : { ...meaning, ...recordFacts(value.stableRule) };
};

/** The owner facts a descriptor declares so the overlay can ask its own Current question (O70). */
export const assortmentCurrentnessFacts = (target: AssortmentCurrentnessTarget): OwnerAccessFacts =>
  Match.value(target).pipe(
    Match.discriminatorsExhaustive('kind')({
      assortment_binding: bindingFacts,
      assortment_boundary: boundaryFacts,
      assortment_configuration: (value) => ({ [kindKey]: value.kind, ...recordFacts(value.resource) }),
      assortment_decision: (value) => ({ [kindKey]: value.kind }),
      assortment_fixture: (value) => {
        const facts = { [kindKey]: value.kind, [selectorKindKey]: value.selectorKind };
        return value.commandFingerprint === undefined
          ? facts
          : { ...facts, [fixtureCommandFingerprintKey]: value.commandFingerprint };
      },
      assortment_rule: ruleFacts,
    }),
  );

const recordFrom = (
  moduleId: string | undefined,
  resourceType: string | undefined,
  resourceId: string | undefined,
): AssortmentRecordRef | undefined =>
  moduleId === undefined || resourceType === undefined || resourceId === undefined
    ? undefined
    : { moduleId, resourceId, resourceType };

const recordFromFacts = (facts: OwnerAccessFacts): AssortmentRecordRef | undefined =>
  recordFrom(facts[recordModuleKey], facts[recordTypeKey], facts[recordIdKey]);

const secondaryRecordFromFacts = (facts: OwnerAccessFacts): AssortmentRecordRef | undefined =>
  recordFrom(facts[secondaryModuleKey], facts[secondaryTypeKey], facts[secondaryIdKey]);

const ruleTargetFromFacts = (
  facts: OwnerAccessFacts,
  mode: string | undefined,
): AssortmentCurrentnessTarget | undefined => {
  const stableRule = recordFromFacts(facts);
  if (mode === 'retire') {
    return stableRule === undefined ? undefined : { kind: 'assortment_rule', mode, stableRule };
  }
  const purpose = facts[purposeKey];
  const selectorKind = facts[selectorKindKey];
  if (purpose === undefined || selectorKind === undefined) {
    return undefined;
  }
  const selectorTargetId = facts[selectorTargetIdKey];
  const selector = selectorTargetId === undefined ? { selectorKind } : { selectorKind, selectorTargetId };
  if (mode === 'create') {
    return { kind: 'assortment_rule', mode, purpose, ...selector };
  }
  return mode === 'revision_create' && stableRule !== undefined
    ? { kind: 'assortment_rule', mode, purpose, ...selector, stableRule }
    : undefined;
};

const reachFromFacts = (facts: OwnerAccessFacts): AssortmentBindingReach | undefined =>
  Option.getOrUndefined(Schema.decodeUnknownOption(AssortmentBindingReachSchema)(facts[reachKey]));

const bindingTargetFromFacts = (
  facts: OwnerAccessFacts,
  mode: string | undefined,
): AssortmentCurrentnessTarget | undefined => {
  const primary = recordFromFacts(facts);
  if (primary === undefined) {
    return undefined;
  }
  if (mode === 'end') {
    return { binding: primary, kind: 'assortment_binding', mode };
  }
  const reach = reachFromFacts(facts);
  if (reach === undefined) {
    return undefined;
  }
  if (mode === 'create') {
    return { kind: 'assortment_binding', mode, reach, ruleRevision: primary };
  }
  const ruleRevision = secondaryRecordFromFacts(facts);
  return mode === 'replace' && ruleRevision !== undefined
    ? { binding: primary, kind: 'assortment_binding', mode, reach, ruleRevision }
    : undefined;
};

const boundaryTargetFromFacts = (
  facts: OwnerAccessFacts,
  mode: string | undefined,
): AssortmentCurrentnessTarget | undefined => {
  if (mode === 'create') {
    return { kind: 'assortment_boundary', mode };
  }
  const boundary = recordFromFacts(facts);
  if (boundary === undefined) {
    return undefined;
  }
  return mode === 'end' || mode === 'replace' ? { boundary, kind: 'assortment_boundary', mode } : undefined;
};

/**
 * The Current question a request asks, decoded fail-safe: a fact bag that does not name one exact
 * target decodes to nothing. The overlay refuses such a bag when it is an Assortment one.
 */
export const assortmentCurrentnessTargetFromFacts = (
  facts?: OwnerAccessFacts,
): AssortmentCurrentnessTarget | undefined => {
  const kind = facts?.[kindKey];
  if (facts === undefined || kind === undefined) {
    return undefined;
  }
  const mode = facts[modeKey];
  const selectorKind = facts[selectorKindKey];
  if (kind === 'assortment_decision') {
    return { kind };
  }
  if (kind === 'assortment_fixture' && selectorKind === 'PRODUCT') {
    const commandFingerprint = facts[fixtureCommandFingerprintKey];
    return commandFingerprint === undefined ? { kind, selectorKind } : { commandFingerprint, kind, selectorKind };
  }
  if (kind === 'assortment_configuration') {
    const resource = recordFromFacts(facts);
    return resource === undefined ? undefined : { kind, resource };
  }
  if (kind === 'assortment_rule') {
    return ruleTargetFromFacts(facts, mode);
  }
  if (kind === 'assortment_binding') {
    return bindingTargetFromFacts(facts, mode);
  }
  return kind === 'assortment_boundary' ? boundaryTargetFromFacts(facts, mode) : undefined;
};

/** The configuration read asks the same Current question about the exact requested resource. */
export const configurationCurrentnessFacts = (request: AssortmentConfigurationRequest) => ({
  [kindKey]: 'assortment_configuration',
  [recordIdKey]: request.resource.resourceId,
  [recordModuleKey]: request.resource.moduleId,
  [recordTypeKey]: request.resource.resourceType,
});

/** The explanation read proves Current meaning of one exact decision, which no owner contract does yet. */
export const decisionExplanationCurrentnessFacts = () => ({ [kindKey]: 'assortment_decision' });

export type AssortmentAuthorizationCurrentResult =
  | Readonly<{ readonly status: 'CURRENT' }>
  | Readonly<{
      readonly reason: 'resource_ended' | 'resource_not_yet_effective' | 'rule_retired' | 'selector_target_refused';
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
const selectorTargetRefused = (): AssortmentAuthorizationCurrentResult => ({
  reason: 'selector_target_refused',
  status: 'NOT_CURRENT',
});
const current = (): AssortmentAuthorizationCurrentResult => ({ status: 'CURRENT' });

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

/** Another owner's answer for whether a selector's target exists in the Tenant of the scope. */
export type AssortmentSelectorTargetCheck = (
  scope: OperationalScope,
  operationAt: DateTime.Utc,
  target: AssortmentSelectorTarget,
) => Effect.Effect<OwnerAuthorizationDecision>;

/*
 * Staff administer only the policy anonymous browsing reads: VISIBILITY Rules and Revisions and the SHARED Bindings
 * that pin them (#700, #701). Everything else has no proof here and stays unavailable.
 */
type PolicyRecords = ReturnType<typeof assortmentPolicyRecords>;
type RevisionKey = Parameters<PolicyRecords['findRuleRevision']>[0];

/** Whether the Revision under this key, the latest one under a Stable Rule key, is a VISIBILITY one. */
const isVisibilityRevision = (records: PolicyRecords, key: RevisionKey): Effect.Effect<boolean, Failure> =>
  records
    .findRuleRevision(key)
    .pipe(Effect.map(Option.exists(({ purpose }) => String(purpose) === 'VISIBILITY')), Effect.mapError(unavailable));

const provenWhen = (proven: boolean): AssortmentAuthorizationCurrentResult =>
  proven ? current() : foreignCurrentnessUnavailable();

const selectorTargetKind = Schema.decodeUnknownOption(AssortmentSelectorTargetKindSchema);

/**
 * Whether a proposed Rule meaning can be published. `ALL` needs nothing outside Assortment; a Product or Category
 * selector needs Catalog to say that the target exists, so that a mistyped `DENY` cannot succeed and hide nothing.
 */
const proposedMeaning = (
  scope: OperationalScope,
  operationAt: DateTime.Utc,
  { purpose, selectorKind, selectorTargetId }: ProposedRuleMeaning,
  checkSelectorTarget: AssortmentSelectorTargetCheck | undefined,
): Effect.Effect<AssortmentAuthorizationCurrentResult> => {
  if (purpose !== 'VISIBILITY') {
    return Effect.succeed(foreignCurrentnessUnavailable());
  }
  if (selectorKind === 'ALL') {
    return Effect.succeed(current());
  }
  const kind = selectorTargetKind(selectorKind);
  if (Option.isNone(kind) || selectorTargetId === undefined || checkSelectorTarget === undefined) {
    return Effect.succeed(foreignCurrentnessUnavailable());
  }
  return checkSelectorTarget(scope, operationAt, { kind: kind.value, targetId: selectorTargetId }).pipe(
    Effect.map((decision) => (decision === 'denied' ? selectorTargetRefused() : provenWhen(decision === 'allowed'))),
  );
};

/** Whether anonymous browsing reads a Binding of this audience that pins this Revision. */
const isBrowsedBinding = (
  records: PolicyRecords,
  shared: boolean,
  ruleRevisionId: string,
): Effect.Effect<boolean, Failure> =>
  shared ? isVisibilityRevision(records, { ruleRevisionId }) : Effect.succeed(false);

/** The verdict of a period that does not contain the trusted operation time, if it does not. */
const periodVerdict = (
  operationAt: DateTime.Utc,
  effectiveFrom: number,
  effectiveTo: number | undefined,
): AssortmentAuthorizationCurrentResult | undefined => {
  const operationEpoch = DateTime.toEpochMillis(operationAt);
  if (effectiveFrom > operationEpoch) {
    return resourceNotYetEffective();
  }
  return effectiveTo !== undefined && effectiveTo <= operationEpoch ? resourceEnded() : undefined;
};

const lifecycleVerdict = (
  configuration: Configuration,
  operationAt: DateTime.Utc,
): AssortmentAuthorizationCurrentResult | undefined => {
  if (configuration.kind === 'BOUNDARY' || configuration.kind === 'BINDING') {
    const { effectiveFrom, effectiveTo } = configuration.value;
    return periodVerdict(
      operationAt,
      DateTime.toEpochMillis(effectiveFrom),
      effectiveTo === undefined ? undefined : DateTime.toEpochMillis(effectiveTo),
    );
  }
  return configuration.kind === 'RULE' &&
    configuration.value.retiredAt !== undefined &&
    DateTime.toEpochMillis(configuration.value.retiredAt) <= DateTime.toEpochMillis(operationAt)
    ? ruleRetired()
    : undefined;
};

const isStaffReadable = (records: PolicyRecords, configuration: Configuration): Effect.Effect<boolean, Failure> =>
  Match.value(configuration).pipe(
    Match.discriminatorsExhaustive('kind')({
      BINDING: ({ value }) =>
        isBrowsedBinding(records, value.audience.kind === 'SHARED', value.ruleRevision.sourceRef.resourceId),
      BOUNDARY: () => Effect.succeed(false),
      REVISION: ({ value }) => Effect.succeed(value.decisionPurpose === 'VISIBILITY'),
      RULE: ({ value }) => isVisibilityRevision(records, { stableRuleId: value.stableRuleRef.resourceId }),
    }),
  );

/** Current meaning of one exact configuration record, as the removed configuration target read it. */
const configurationCurrentness = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  operationAt: DateTime.Utc,
  resource: AssortmentRecordRef,
): Effect.Effect<AssortmentAuthorizationCurrentResult> =>
  readConfiguration(transaction, scope, resource).pipe(
    Effect.flatMap((configuration) => {
      const lifecycle = lifecycleVerdict(configuration, operationAt);
      return lifecycle === undefined
        ? isStaffReadable(assortmentPolicyRecords(transaction), configuration).pipe(Effect.map(provenWhen))
        : Effect.succeed(lifecycle);
    }),
    Effect.orElseSucceed(() => localCurrentnessUnavailable()),
  );

const ruleTargetCurrentness = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  operationAt: DateTime.Utc,
  target: Extract<AssortmentCurrentnessTarget, { readonly kind: 'assortment_rule' }>,
  checkSelectorTarget: AssortmentSelectorTargetCheck | undefined,
): Effect.Effect<AssortmentAuthorizationCurrentResult> => {
  if (target.mode === 'create') {
    return proposedMeaning(scope, operationAt, target, checkSelectorTarget);
  }
  return readConfiguration(transaction, scope, target.stableRule).pipe(
    Effect.flatMap((configuration) => {
      if (configuration.kind !== 'RULE') {
        return Effect.succeed(localCurrentnessUnavailable());
      }
      const retired = lifecycleVerdict(configuration, operationAt);
      if (retired !== undefined) {
        return Effect.succeed(retired);
      }
      const records = assortmentPolicyRecords(transaction);
      return isVisibilityRevision(records, { stableRuleId: target.stableRule.resourceId }).pipe(
        Effect.flatMap((visibilityRule) =>
          visibilityRule && target.mode === 'revision_create'
            ? proposedMeaning(scope, operationAt, target, checkSelectorTarget)
            : Effect.succeed(provenWhen(visibilityRule)),
        ),
      );
    }),
    Effect.orElseSucceed(() => localCurrentnessUnavailable()),
  );
};

/**
 * A new Binding reaches the whole shop and pins a VISIBILITY Revision of a staff selector. The Rule command proved
 * the selector's target, and one that has vanished since matches nothing, so no owner is asked again.
 */
const bindingCreateCurrentness = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  reach: AssortmentBindingReach,
  ruleRevision: AssortmentRecordRef,
): Effect.Effect<AssortmentAuthorizationCurrentResult> =>
  readConfiguration(transaction, scope, ruleRevision).pipe(
    Effect.map((configuration) => {
      if (configuration.kind !== 'REVISION') {
        return localCurrentnessUnavailable();
      }
      const { decisionPurpose, selector } = configuration.value;
      return provenWhen(
        reach === 'SHOP_WIDE' &&
          decisionPurpose === 'VISIBILITY' &&
          (selector.kind === 'ALL' || Option.isSome(selectorTargetKind(selector.kind))),
      );
    }),
    Effect.orElseSucceed(() => localCurrentnessUnavailable()),
  );

/**
 * Whether one stored Binding is Current and anonymous browsing reads it. Revocation asks nothing about its stored scope
 * or selector, so a Binding those reads cannot compare can still be ended.
 */
const storedBindingCurrentness = (
  transaction: ScopedTransactionExecutor,
  operationAt: DateTime.Utc,
  binding: AssortmentRecordRef,
): Effect.Effect<AssortmentAuthorizationCurrentResult> =>
  Effect.gen(function* assessStoredBinding() {
    const records = assortmentPolicyRecords(transaction);
    const key = { applicabilityBindingId: binding.resourceId };
    const found = yield* records.findBinding(key);
    if (Option.isNone(found)) {
      return localCurrentnessUnavailable();
    }
    const { bindingKind, effectiveFrom, ruleRevisionId } = found.value;
    const end = yield* records.findBindingEnd(key);
    const outOfPeriod = periodVerdict(
      operationAt,
      effectiveFrom.getTime(),
      Option.getOrUndefined(end)?.effectiveAt.getTime(),
    );
    if (outOfPeriod !== undefined) {
      return outOfPeriod;
    }
    return provenWhen(yield* isBrowsedBinding(records, String(bindingKind) === 'SHARED', ruleRevisionId));
  }).pipe(Effect.orElseSucceed(() => localCurrentnessUnavailable()));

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
  // A replacement must end a live Binding and create one that could be created on its own: the same
  // conjunction the removed end + create permission targets demanded.
  Effect.all(
    [
      storedBindingCurrentness(transaction, operationAt, target.binding),
      bindingCreateCurrentness(transaction, scope, target.reach, target.ruleRevision),
    ] as const,
    { concurrency: 1 },
  ).pipe(Effect.map(conjunction));

const boundaryReplacementCurrentness = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  operationAt: DateTime.Utc,
  target: Extract<AssortmentCurrentnessTarget, { readonly kind: 'assortment_boundary'; readonly mode: 'replace' }>,
): Effect.Effect<AssortmentAuthorizationCurrentResult> =>
  // The old Boundary must still be live and the replacement Boundary needs the owner-evidence contract
  // that does not exist yet, so a replacement stays unavailable exactly as before.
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
      assortment_binding: () => null,
      assortment_boundary: (value) => (value.mode === 'create' ? null : value.boundary),
      assortment_configuration: (value) => value.resource,
      assortment_decision: () => null,
      assortment_fixture: () => null,
      assortment_rule: () => null,
    }),
  );

/**
 * Reads Assortment-owned Current meaning inside Core's operation transaction. Temporal facts are
 * evaluated against Core's trusted transaction start instant. A CURRENT result needs no foreign
 * proof (a self-contained proposal, a revocation, or a read of Assortment's own record) or the one
 * `checkSelectorTarget` gives for a new selector. Everything else stays unavailable until the
 * referenced owner publishes a matching Current contract.
 */
export const assortmentAuthorizationCurrentForTransaction = (
  transaction: ScopedTransactionExecutor,
  checkSelectorTarget?: AssortmentSelectorTargetCheck,
): AssortmentAuthorizationCurrentService => ({
  assess: ({ operationAt, scope, target }) => {
    if (transaction.scope.tenantId !== scope.tenantId || transaction.scope.legalEntityId !== scope.legalEntityId) {
      return Effect.succeed(localCurrentnessUnavailable());
    }
    if (scope.legalEntityId === undefined && target.kind !== 'assortment_rule') {
      return Effect.succeed(localCurrentnessUnavailable());
    }
    if (target.kind === 'assortment_rule') {
      return ruleTargetCurrentness(transaction, scope, operationAt, target, checkSelectorTarget);
    }
    if (target.kind === 'assortment_fixture') {
      // The atomic fixture is proved only by its own enrolled owner check, installed beside this service.
      return Effect.succeed(localCurrentnessUnavailable());
    }
    if (target.kind === 'assortment_binding') {
      if (target.mode === 'create') {
        return bindingCreateCurrentness(transaction, scope, target.reach, target.ruleRevision);
      }
      return target.mode === 'end'
        ? storedBindingCurrentness(transaction, operationAt, target.binding)
        : replacementCurrentness(transaction, scope, operationAt, target);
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

interface AssortmentOwnerChecks {
  readonly checkFixture: FixtureCurrentnessCheck;
  readonly checkSelectorTarget: AssortmentSelectorTargetCheck;
}

/** The questions only another owner can answer, supplied by the deployment that composes the overlay. */
export class AssortmentOwnerCurrentness extends Context.Service<AssortmentOwnerCurrentness, AssortmentOwnerChecks>()(
  '@app/assortment/services/assortment-currentness/AssortmentOwnerCurrentness',
) {}

const makeAssortmentOwnerAuthorizationOverlay = ({
  checkFixture,
  checkSelectorTarget,
}: Partial<AssortmentOwnerChecks> = {}): OwnerAuthorizationOverlayService => ({
  authorize: (transaction, input) => {
    const target = assortmentCurrentnessTargetFromFacts(input.ownerFacts);
    if (target === undefined) {
      // An Assortment question that cannot be read is never answered by the gate alone.
      if (input.ownerFacts?.[kindKey] !== undefined) {
        return Effect.succeed('unavailable' as const);
      }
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
    const currentService = assortmentAuthorizationCurrentForTransaction(transaction, checkSelectorTarget);
    return currentService
      .assess({ operationAt: input.operationAt, scope: input.scope, target })
      .pipe(Effect.map((result) => ownerDecisionFor(result.status)));
  },
});

export const assortmentOwnerAuthorizationOverlay = makeAssortmentOwnerAuthorizationOverlay();

export const assortmentOwnerAuthorizationOverlayLive = Layer.effect(
  OwnerAuthorizationOverlay,
  AssortmentOwnerCurrentness.pipe(Effect.map(makeAssortmentOwnerAuthorizationOverlay)),
);

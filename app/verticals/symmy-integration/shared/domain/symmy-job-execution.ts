import { DefinePricePayloadSchema } from '@app/pricing/actions/define-price';
import { SetProductLocalizedFactsPayloadSchema } from '@app/catalog/api/set-product-localized-facts-action';
import { SetProductUnitTargetDivisibilityPayloadSchema } from '@app/catalog/api/set-product-unit-target-divisibility-action';
import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import { PrincipalIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import {
  SymmyEffectIdSchema,
  SymmyEffectOutcomeSchema,
  SymmyItemOutcomeSchema,
  SymmyOwnerEffectRefSchema,
  SymmySourceRecordRefSchema,
} from '@app/shared-contracts/symmy';
import { Match, Schema } from 'effect';

import { SymmyJobLifecyclePolicyRefSchema } from './symmy-job-notification.ts';
import { SymmyDurableJobRouteKeySchema, SymmyJobIdSchema } from './symmy-job-identities.ts';
import {
  SymmyCatalogPricingInventoryIntentSchema,
  SymmyCatalogPricingInventoryReceiptSchema,
} from './symmy-catalog-pricing-inventory-intents.ts';
import {
  SymmyPartyCommerceIntentSchema,
  SymmyPartyCommerceOwnerReceiptSchema,
  symmyMembershipCustomerSource,
} from './symmy-party-commerce-intents.ts';

import { SymmyPolicyFixtureIntentSchema } from './symmy-policy-fixture-intents.ts';
import { SymmyPriceSourceSchema } from './symmy-price-list-batch.ts';
import { SymmyProductMediaIntentSchema } from './symmy-product-media.ts';
import { symmyPlanHoldsCompletion } from './symmy-source-product-completion.ts';
import { SymmyInventorySourceSchema } from './symmy-stock-batch.ts';

export const SymmyOwnerIntentSchema = Schema.Union([
  SymmyCatalogPricingInventoryIntentSchema,
  SymmyPartyCommerceIntentSchema,
  SymmyProductMediaIntentSchema,
]);
const fixtureOwnerIntentDefinition = Schema.Union([SymmyOwnerIntentSchema, SymmyPolicyFixtureIntentSchema]);
type FixtureOwnerIntentDefinition = typeof fixtureOwnerIntentDefinition;
/**
 * The name every owner command is printed by. Each schema below holds the commands of all owners, and declaration
 * emit serializes an anonymous union again in each of them, past the compiler's serialization limit (TS7056).
 */
export interface SymmyFixtureOwnerIntentSchema extends FixtureOwnerIntentDefinition {
  readonly members: FixtureOwnerIntentDefinition['members'];
}
const fixtureOwnerIntent: SymmyFixtureOwnerIntentSchema = fixtureOwnerIntentDefinition;
export const SymmyOwnerReceiptSchema = Schema.Union([
  SymmyCatalogPricingInventoryReceiptSchema,
  SymmyPartyCommerceOwnerReceiptSchema,
]);
export type SymmyOwnerReceipt = typeof SymmyOwnerReceiptSchema.Type;

const key = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/u));
const effectKeySchema = key.pipe(Schema.brand('SymmyExecutionEffectKey'));
const itemKeySchema = key.pipe(Schema.brand('SymmyExecutionItemKey'));
const dependencySchema = Schema.Union([
  effectKeySchema,
  Schema.Struct({ effectKey: effectKeySchema, itemKey: itemKeySchema }),
]);
const { itemId: itemIdSchema } = SymmyItemOutcomeSchema.fields;
const routeIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('SymmyExecutionRouteId'));
const source = Schema.Struct({
  entityKind: SymmySourceRecordRefSchema.fields.entityKind,
  issuerId: SymmySourceRecordRefSchema.fields.issuerId,
  sourceNamespace: SymmySourceRecordRefSchema.fields.sourceNamespace,
  sourceRecordId: SymmySourceRecordRefSchema.fields.sourceRecordId,
});
const unsupportedBranchSchema = Schema.Struct({
  branchKey: key.pipe(Schema.brand('SymmyUnsupportedBranchKey')),
  kind: Schema.Literals([
    'TaxHint',
    'AssortmentHint',
    'ReservedQuantityHint',
    'CategoryHint',
    'AttributeHint',
    'MediaHint',
    'VariantUpdateHint',
    'DescriptiveHint',
    'ClassificationHint',
    'VariantUnitHint',
    'PriceHint',
    'StockProvisioningHint',
    'IdentifierHint',
    'CustomerHint',
  ]),
});
const unsupportedBranches = Schema.optionalKey(
  Schema.Array(unsupportedBranchSchema).check(
    Schema.isMaxLength(8),
    Schema.makeFilter(
      (branches) =>
        (new Set(branches.map(({ branchKey }) => branchKey)).size === branches.length &&
          new Set(branches.map(({ kind }) => kind)).size === branches.length) ||
        'Unsupported branch meanings and keys must be distinct',
    ),
  ),
);
const pinnedUnsupportedBranches = Schema.optionalKey(
  Schema.Array(
    Schema.Struct({
      ...unsupportedBranchSchema.fields,
      branchId: Schema.String.check(Schema.isUUID()).pipe(Schema.brand('SymmyUnsupportedBranchId')),
    }),
  ).check(Schema.isMaxLength(8)),
);

/**
 * An item states at least one owner effect, or nothing but what it cannot deliver: an item whose source record names
 * no owner target the admission could resolve (a membership of a customer the owner names no profile for) is refused
 * alone, with its unsupported branch as its outcome. It makes no owner call and pins nothing of its source record.
 */
const itemStatesWork = Schema.makeFilter(
  (item: { readonly effects: readonly unknown[]; readonly unsupportedBranches?: readonly unknown[] }) =>
    item.effects.length > 0 ||
    (item.unsupportedBranches?.length ?? 0) > 0 ||
    'An item states an owner effect or an unsupported branch',
);

const effectDefinition = Schema.Struct({
  dependsOn: dependencySchema.pipe(Schema.Array, Schema.optionalKey),
  effectKey: effectKeySchema,
  intent: Schema.optionalKey(SymmyOwnerIntentSchema),
  operation: SymmyOwnerEffectRefSchema.fields.operation,
  originalTarget: SymmyOwnerEffectRefSchema.fields.originalTarget,
});
const selectorSchema = Schema.Struct({
  kind: Schema.Literals(['CUSTOMER_GROUP', 'PRICE_GROUP']),
  source: SymmySourceRecordRefSchema,
  target: SymmyOwnerEffectRefSchema.fields.originalTarget,
}).check(
  Schema.makeFilter(
    ({ target }) => target !== undefined || 'A configured selector must name its exact native owner target',
  ),
);

const identity = (itemKey: string, effectKey: string) => `${itemKey}\u0000${effectKey}`;
const isEffectKey = Schema.is(Schema.String);

/** Named cross-item edges are explicit; array order never chooses a source or owner target. */
export const symmyPlanDependenciesValid = (
  items: readonly {
    readonly effects: readonly {
      readonly dependsOn?: readonly (string | { readonly effectKey: string; readonly itemKey: string })[];
      readonly effectKey: string;
    }[];
    readonly itemKey: string;
  }[],
): boolean => {
  const effectCount = items.reduce((count, item) => count + item.effects.length, 0);
  /** Every effect with the effects that wait for it, so that each edge is walked once whatever order the plan has. */
  const dependents = new Map<string, string[]>();
  for (const item of items) {
    for (const { effectKey } of item.effects) {
      dependents.set(identity(item.itemKey, effectKey), []);
    }
  }
  if (dependents.size !== effectCount) {
    return false;
  }
  const waitingFor = new Map<string, number>();
  const ready: string[] = [];
  for (const item of items) {
    for (const { dependsOn = [], effectKey } of item.effects) {
      const id = identity(item.itemKey, effectKey);
      const parents = new Set(
        dependsOn.map((dependency) =>
          isEffectKey(dependency)
            ? identity(item.itemKey, dependency)
            : identity(dependency.itemKey, dependency.effectKey),
        ),
      );
      if (parents.size !== dependsOn.length) {
        return false;
      }
      for (const parent of parents) {
        const children = dependents.get(parent);
        if (children === undefined) {
          return false;
        }
        children.push(id);
      }
      waitingFor.set(id, parents.size);
      if (parents.size === 0) {
        ready.push(id);
      }
    }
  }
  // `ready` grows while it is walked: an effect joins it once its last parent was visited, and one on a cycle never.
  for (const id of ready) {
    for (const child of dependents.get(id) ?? []) {
      const left = (waitingFor.get(child) ?? 0) - 1;
      waitingFor.set(child, left);
      if (left === 0) {
        ready.push(child);
      }
    }
  }
  return ready.length === effectCount;
};

const executionPlanItemFields = {
  effects: Schema.Array(effectDefinition),
  itemKey: itemKeySchema,
  source,
  sourceOccurrenceId: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300), Schema.isTrimmed()).pipe(
      Schema.brand('SymmySourceOccurrenceId'),
    ),
  ),
  unsupportedBranches,
};
const executionPlanItem = Schema.Struct(executionPlanItemFields).check(itemStatesWork);

const executionPlanDefinition = Schema.Struct({
  inventoryBackendId: Schema.optionalKey(SymmyInventorySourceSchema.fields.issuer.fields.backendId),
  items: Schema.NonEmptyArray(executionPlanItem),
  pricingSourceSystem: Schema.optionalKey(
    DefinePricePayloadSchema.fields.sourceAssertion.fields.sourceRecord.fields.sourceSystem,
  ),
  selector: Schema.optionalKey(selectorSchema),
  sourceMappingVersion: Schema.optionalKey(SymmyOwnerEffectRefSchema.fields.mappingVersion),
  sourceRouteId: Schema.optionalKey(routeIdSchema),
  sourceRouteRevision: Schema.optionalKey(SymmyOwnerEffectRefSchema.fields.routeRevision),
});
const validPlanGraph = Schema.makeFilter(
  ({ items }: { readonly items: Parameters<typeof symmyPlanDependenciesValid>[0] }) =>
    (new Set(items.map(({ itemKey }) => itemKey)).size === items.length && symmyPlanDependenciesValid(items)) ||
    'Fixture item and effect keys must be distinct within their scope',
);

/** No caller and no route template may write a completion: a stored job that has one is executed, never admitted. */
const statesNoCompletion = Schema.makeFilter(
  (plan: Parameters<typeof symmyPlanHoldsCompletion>[0]) =>
    !symmyPlanHoldsCompletion(plan) || 'A Product is not completed at once by a stated plan',
);

/** Operator-owned synthetic source plans. No request payload can register or change one. */
export const SymmyFixtureExecutionPlanSchema = Schema.Struct({
  ...executionPlanDefinition.fields,
  items: Schema.NonEmptyArray(
    Schema.Struct({
      ...executionPlanItemFields,
      effects: Schema.Array(
        Schema.Struct({ ...effectDefinition.fields, intent: Schema.optionalKey(fixtureOwnerIntent) }),
      ),
    }).check(itemStatesWork),
  ),
  /** Only the price list routes: the grant refs a price assertion names. Prices are never enrolled themselves. */
  priceSource: Schema.optionalKey(SymmyPriceSourceSchema),
  /** One integration-wide Inventory policy, shared by product completion and stock resolution. */
  inventorySource: Schema.optionalKey(SymmyInventorySourceSchema),
  /** Explicit operator authority for source-requested ACTIVE, axis-free, untyped Products. */
  catalogReadiness: Schema.optionalKey(
    Schema.Struct({
      divisible: SetProductUnitTargetDivisibilityPayloadSchema.fields.divisible,
      kind: Schema.Literal('AXIS_FREE_UNTYPED'),
      locale: SetProductLocalizedFactsPayloadSchema.fields.locale,
      unitRef: SetProductUnitTargetDivisibilityPayloadSchema.fields.target.fields.unit,
    }),
  ),
}).check(validPlanGraph, statesNoCompletion);

/** Explicit normalized internal business inputs; real Symmy wire acceptance is separate. */
export const SymmyInternalExecutionPlanSchema = executionPlanDefinition.check(
  validPlanGraph,
  statesNoCompletion,
  Schema.makeFilter(
    ({
      inventoryBackendId,
      items,
      pricingSourceSystem,
      selector,
      sourceMappingVersion,
      sourceRouteId,
      sourceRouteRevision,
    }) =>
      (inventoryBackendId === undefined &&
        pricingSourceSystem === undefined &&
        sourceRouteId === undefined &&
        sourceRouteRevision === undefined &&
        sourceMappingVersion === undefined &&
        selector === undefined &&
        items.every(
          ({ effects, sourceOccurrenceId, unsupportedBranches: branches }) =>
            branches?.some(({ kind }) => kind === 'CustomerHint') !== true &&
            sourceOccurrenceId !== undefined &&
            effects.every(
              ({ intent }) =>
                intent !== undefined &&
                Match.value(intent).pipe(
                  // Only an ERP admission pins the customer record its membership was resolved from.
                  Match.tag(
                    'CustomerGroupMembership',
                    ({ payload }) => symmyMembershipCustomerSource(payload) === undefined,
                  ),
                  Match.orElse(() => true),
                ),
            ),
        )) ||
      'Every internal owner effect requires a finite typed intent',
  ),
);

type SymmyFixtureExecutionPlanDecoded = typeof SymmyFixtureExecutionPlanSchema.Type;
export interface SymmyFixtureExecutionPlan extends SymmyFixtureExecutionPlanDecoded {
  readonly items: SymmyFixtureExecutionPlanDecoded['items'];
}

export const SymmyPinnedEffectSchema = Schema.Struct({
  authContextRef: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))),
  dependsOn: effectDefinition.fields.dependsOn,
  effectKey: effectKeySchema,
  executorBindingIncarnation: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  executorPrincipalId: Schema.optionalKey(PrincipalIdSchema),
  intent: Schema.optionalKey(fixtureOwnerIntent),
  itemId: itemIdSchema,
  originalInvocationId: Schema.optionalKey(
    Schema.String.check(Schema.isUUID()).pipe(Schema.brand('SymmyOwnerActionInvocationId')),
  ),
  originalInvocationStatus: Schema.optionalKey(Schema.String),
  ref: SymmyOwnerEffectRefSchema,
  requestHash: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u))),
});
type SymmyPinnedEffectDecoded = typeof SymmyPinnedEffectSchema.Type;
export interface SymmyPinnedEffect extends SymmyPinnedEffectDecoded {
  readonly ref: SymmyPinnedEffectDecoded['ref'];
}

export const SymmyPinnedJobPlanSchema = Schema.Struct({
  inventoryBackendId: SymmyFixtureExecutionPlanSchema.fields.inventoryBackendId,
  items: Schema.NonEmptyArray(
    Schema.Struct({
      effects: Schema.Array(SymmyPinnedEffectSchema),
      itemId: itemIdSchema,
      itemKey: itemKeySchema,
      unsupportedBranches: pinnedUnsupportedBranches,
    }).check(itemStatesWork),
  ),
  pricingSourceSystem: SymmyFixtureExecutionPlanSchema.fields.pricingSourceSystem,
  selector: Schema.optionalKey(selectorSchema),
  sourceMappingVersion: Schema.optionalKey(SymmyOwnerEffectRefSchema.fields.mappingVersion),
  sourceRouteId: Schema.optionalKey(routeIdSchema),
  sourceRouteRevision: Schema.optionalKey(SymmyOwnerEffectRefSchema.fields.routeRevision),
}).check(
  Schema.makeFilter(({ items }) => {
    const effects = items.flatMap((item) => item.effects);
    return (
      (new Set(items.map(({ itemId }) => itemId)).size === items.length &&
        new Set(items.map(({ itemKey }) => itemKey)).size === items.length &&
        new Set(effects.map(({ ref }) => ref.effectId)).size === effects.length &&
        symmyPlanDependenciesValid(items) &&
        items.every((item) => item.effects.every((effect) => effect.itemId === item.itemId))) ||
      'Pinned item and effect identities must be distinct and preserve item grouping'
    );
  }),
);
type SymmyPinnedJobPlanDecoded = typeof SymmyPinnedJobPlanSchema.Type;
export interface SymmyPinnedJobPlan extends SymmyPinnedJobPlanDecoded {
  readonly items: SymmyPinnedJobPlanDecoded['items'];
}

export const SymmyExecutionEffectPhaseSchema = Schema.Literals([
  'planned',
  'attempting',
  'indeterminate',
  'blocked',
  'settled',
]);
export type SymmyExecutionEffectPhase = typeof SymmyExecutionEffectPhaseSchema.Type;

/**
 * The bulk owner call an effect was sent in, pinned on every effect of the call before it is sent: the key Core knows
 * the call by, and the effects of the call in the order of its items. A resend repeats exactly this list under this
 * key, so its request hash is the pinned one and Core answers what it committed. An effect without one was sent alone,
 * under its own id, or was not sent.
 */
export const SymmyOwnerCallSchema = Schema.Struct({
  effectIds: Schema.Array(SymmyEffectIdSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(16),
    Schema.makeFilter((effectIds) =>
      new Set(effectIds).size === effectIds.length ? undefined : 'A bulk owner call names each effect once',
    ),
  ),
  idempotencyKey: Schema.String.check(Schema.isUUID()).pipe(Schema.brand('SymmyOwnerCallKey')),
});
export type SymmyOwnerCall = typeof SymmyOwnerCallSchema.Type;

export const SymmyExecutionEffectStateSchema = Schema.Struct({
  effect: SymmyPinnedEffectSchema,
  outcome: Schema.OptionFromNullOr(SymmyEffectOutcomeSchema),
  ownerAuthContextRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)).pipe(
    Schema.OptionFromNullOr,
    Schema.optionalKey,
  ),
  ownerCall: SymmyOwnerCallSchema.pipe(Schema.OptionFromNullOr, Schema.optionalKey),
  ownerExecutorPrincipalId: PrincipalIdSchema.pipe(Schema.OptionFromNullOr, Schema.optionalKey),
  ownerInvocationId: Schema.String.check(Schema.isUUID()).pipe(
    Schema.brand('SymmyOwnerActionInvocationId'),
    Schema.OptionFromNullOr,
    Schema.optionalKey,
  ),
  ownerReceipt: SymmyOwnerReceiptSchema.pipe(Schema.OptionFromNullOr, Schema.optionalKey),
  ownerRequestHash: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)).pipe(
    Schema.OptionFromNullOr,
    Schema.optionalKey,
  ),
  resolvedEffect: SymmyPinnedEffectSchema.pipe(Schema.OptionFromNullOr, Schema.optionalKey),
  state: SymmyExecutionEffectPhaseSchema,
  version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type SymmyExecutionEffectState = typeof SymmyExecutionEffectStateSchema.Type;

/**
 * What a wave refresh reads of every effect: no pinned effect or plan payload, except the full state of an effect the
 * reader named and whose version moved past the one it knew.
 */
export const SymmyExecutionEffectStateUpdateSchema = Schema.Struct({
  effectId: SymmyEffectIdSchema,
  full: Schema.optionalKey(SymmyExecutionEffectStateSchema),
  outcome: Schema.OptionFromNullOr(SymmyEffectOutcomeSchema),
  state: SymmyExecutionEffectPhaseSchema,
  version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type SymmyExecutionEffectStateUpdate = typeof SymmyExecutionEffectStateUpdateSchema.Type;

export const SymmyExecutionJobSchema = Schema.Struct({
  effects: Schema.Array(SymmyExecutionEffectStateSchema),
  jobId: SymmyJobIdSchema,
  legalEntityId: Schema.OptionFromNullOr(LegalEntityIdSchema),
  lifecyclePolicy: SymmyJobLifecyclePolicyRefSchema.pipe(Schema.OptionFromNullOr, Schema.optionalKey),
  mappingVersion: Schema.String,
  originalPrincipalId: PrincipalIdSchema,
  plan: SymmyPinnedJobPlanSchema,
  routeId: routeIdSchema,
  routeKey: Schema.optionalKey(SymmyDurableJobRouteKeySchema),
  routeRevision: Schema.String,
});
export type SymmyExecutionJob = typeof SymmyExecutionJobSchema.Type;

/**
 * A job as its status is read, held to everything an execution job is. A stored effect names its own pin only when that
 * is not the one the plan holds: without `effect` it is the plan's effect of this id, which is checked there.
 */
export const SymmyJobStatusFactsSchema = Schema.Struct({
  ...SymmyExecutionJobSchema.fields,
  effects: Schema.Array(
    Schema.Struct({
      effect: Schema.optionalKey(SymmyPinnedEffectSchema),
      effectId: SymmyEffectIdSchema,
      outcome: SymmyExecutionEffectStateSchema.fields.outcome,
      state: SymmyExecutionEffectStateSchema.fields.state,
      version: SymmyExecutionEffectStateSchema.fields.version,
    }),
  ),
});

export const SymmyEffectClaimSchema = Schema.Struct({
  effect: Schema.OptionFromNullOr(SymmyPinnedEffectSchema),
  mode: Schema.Literals(['execute', 'recover', 'settled', 'busy', 'blocked', 'waiting']),
  version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type SymmyEffectClaim = typeof SymmyEffectClaimSchema.Type;
export type SymmyExecutionOutcome = typeof SymmyEffectOutcomeSchema.Type;

export const SymmyJobExecutionPhaseSchema = Schema.Literals([
  'admitted',
  'running',
  'blocked',
  'completed_all',
  'completed_partial',
  'completed_none',
  'indeterminate',
]);

/** The job facts the staff search entry and its version are built from, without the admitted plan or effects. */
export const SymmyJobStaffFactsSchema = Schema.Struct({
  jobId: SymmyJobIdSchema,
  legalEntityId: Schema.OptionFromNullOr(LegalEntityIdSchema),
  partnerPrincipalId: PrincipalIdSchema,
  routeKey: Schema.OptionFromNullOr(Schema.String),
  status: SymmyJobExecutionPhaseSchema,
  version: Schema.Int.check(Schema.isGreaterThan(0)),
});
export type SymmyJobStaffFacts = typeof SymmyJobStaffFactsSchema.Type;

export const SymmyJobExecutionProjectionSchema = Schema.Struct({
  items: Schema.Array(SymmyItemOutcomeSchema),
  jobId: SymmyJobIdSchema,
  phase: SymmyJobExecutionPhaseSchema,
});

const unsupportedCatalogMeaning = { owner: 'commerce.catalog', reason: 'unsupported_meaning' } as const;
const unsupportedBranchOutcomes = {
  AssortmentHint: { owner: 'commerce.assortment', reason: 'owner_not_activated' },
  AttributeHint: { ...unsupportedCatalogMeaning, branchKind: 'AttributeHint' },
  CategoryHint: { ...unsupportedCatalogMeaning, branchKind: 'CategoryHint' },
  ClassificationHint: { ...unsupportedCatalogMeaning, branchKind: 'ClassificationHint' },
  CustomerHint: { branchKind: 'CustomerHint', owner: 'commerce.customer-context', reason: 'missing_context' },
  DescriptiveHint: { ...unsupportedCatalogMeaning, branchKind: 'DescriptiveHint' },
  IdentifierHint: { branchKind: 'IdentifierHint', owner: 'party.registry', reason: 'owner_not_activated' },
  MediaHint: { ...unsupportedCatalogMeaning, branchKind: 'MediaHint' },
  PriceHint: { branchKind: 'PriceHint', owner: 'commerce.pricing', reason: 'missing_context' },
  ReservedQuantityHint: { owner: 'commerce.inventory', reason: 'unsupported_meaning' },
  StockProvisioningHint: {
    branchKind: 'StockProvisioningHint',
    owner: 'commerce.inventory',
    reason: 'missing_context',
  },
  TaxHint: { owner: 'commerce.tax', reason: 'owner_not_activated' },
  VariantUnitHint: { ...unsupportedCatalogMeaning, branchKind: 'VariantUnitHint' },
  VariantUpdateHint: { ...unsupportedCatalogMeaning, branchKind: 'VariantUpdateHint', reason: 'missing_context' },
} as const;

/** Unsupported source hints are immutable safe outcomes, never fictitious executable owner operations. */
export const projectSymmyUnsupportedBranches = (
  item: Pick<SymmyPinnedJobPlan['items'][number], 'unsupportedBranches'>,
): readonly SymmyExecutionOutcome[] =>
  (item.unsupportedBranches ?? []).map((branch) => ({
    branchId: branch.branchId,
    ...unsupportedBranchOutcomes[branch.kind],
    status: 'unsupported',
  }));

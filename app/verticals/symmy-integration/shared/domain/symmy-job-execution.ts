import { ProductCategoryRefSchema } from '@app/catalog-selection-contracts/resources/product-category';
import { DefinePricePayloadSchema } from '@app/pricing/actions/define-price';
import { SetProductLocalizedFactsPayloadSchema } from '@app/catalog/api/set-product-localized-facts-action';
import { SetProductSupplementaryFactsPayloadSchema } from '@app/catalog/api/set-product-supplementary-facts-action';
import { SetProductUnitTargetDivisibilityPayloadSchema } from '@app/catalog/api/set-product-unit-target-divisibility-action';
import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import { PrincipalIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import {
  SYMMY_BATCH_MAX_PLAN_ITEMS,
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

import { SymmyCategoryIntentSchema, SymmyCategoryReceiptSchema } from './symmy-category-intents.ts';
import { SymmyOrderInvoiceImportIntentSchema } from './symmy-invoices.ts';
import { SymmyPolicyFixtureIntentSchema } from './symmy-policy-fixture-intents.ts';
import { SymmyPriceSourceSchema } from './symmy-price-list-batch.ts';
import { SymmyVatRateSchema } from './symmy-product-batch.ts';
import { SymmyImageSourcesSchema, SymmyProductMediaIntentSchema } from './symmy-product-media.ts';
import { SymmyEshopScopesSchema, SymmyProductVisibilityIntentSchema } from './symmy-product-visibility.ts';
import { SymmyInventorySourceSchema } from './symmy-stock-batch.ts';

export const SymmyOwnerIntentSchema = Schema.Union([
  SymmyCatalogPricingInventoryIntentSchema,
  SymmyPartyCommerceIntentSchema,
  SymmyOrderInvoiceImportIntentSchema,
  SymmyCategoryIntentSchema,
  SymmyProductMediaIntentSchema,
  SymmyProductVisibilityIntentSchema,
]);
const fixtureOwnerIntent = Schema.Union([SymmyOwnerIntentSchema, SymmyPolicyFixtureIntentSchema]);
export const SymmyOwnerReceiptSchema = Schema.Union([
  SymmyCatalogPricingInventoryReceiptSchema,
  SymmyPartyCommerceOwnerReceiptSchema,
  SymmyCategoryReceiptSchema,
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
    'PriceHint',
    'StockProvisioningHint',
    'StockTargetHint',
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
  dependsOn: Schema.optionalKey(Schema.Array(dependencySchema).check(Schema.isMaxLength(511))),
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
  const nodes = items.flatMap((item) => item.effects.map((effect) => ({ itemKey: item.itemKey, ...effect })));
  const remaining = new Map(nodes.map((node) => [identity(node.itemKey, node.effectKey), node]));
  if (remaining.size !== nodes.length) {
    return false;
  }
  const edges = (node: (typeof nodes)[number]) =>
    (node.dependsOn ?? []).map((dependency) =>
      Schema.is(Schema.String)(dependency)
        ? identity(node.itemKey, dependency)
        : identity(dependency.itemKey, dependency.effectKey),
    );
  if (
    nodes.some((node) => {
      const dependencies = edges(node);
      return (
        new Set(dependencies).size !== dependencies.length ||
        dependencies.some(
          (dependency) => dependency === identity(node.itemKey, node.effectKey) || !remaining.has(dependency),
        )
      );
    })
  ) {
    return false;
  }
  const visited = new Set<string>();
  for (const _node of nodes) {
    for (const [id, node] of remaining) {
      if (edges(node).every((dependency) => visited.has(dependency))) {
        visited.add(id);
        remaining.delete(id);
      }
    }
  }
  return remaining.size === 0;
};

const executionPlanItemFields = {
  effects: Schema.Array(effectDefinition).check(Schema.isMaxLength(32)),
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
  items: Schema.NonEmptyArray(executionPlanItem).check(Schema.isMaxLength(SYMMY_BATCH_MAX_PLAN_ITEMS)),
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

/** Operator-owned synthetic source plans. No request payload can register or change one. */
export const SymmyFixtureExecutionPlanSchema = Schema.Struct({
  ...executionPlanDefinition.fields,
  items: Schema.NonEmptyArray(
    Schema.Struct({
      ...executionPlanItemFields,
      effects: Schema.Array(
        Schema.Struct({ ...effectDefinition.fields, intent: Schema.optionalKey(fixtureOwnerIntent) }),
      ).check(Schema.isMaxLength(32)),
    }).check(itemStatesWork),
  ).check(Schema.isMaxLength(SYMMY_BATCH_MAX_PLAN_ITEMS)),
  /** Only the price list routes: the grant refs a price assertion names. Prices are never enrolled themselves. */
  priceSource: Schema.optionalKey(SymmyPriceSourceSchema),
  /** One integration-wide Inventory policy, shared by product completion and stock resolution. */
  inventorySource: Schema.optionalKey(SymmyInventorySourceSchema),
  /**
   * Only the products route: the Product Categories each of its products is assigned to. No ERP record names one, and
   * Pricing accepts a price only for a product inside the selection of its price policy.
   */
  catalogCategories: Schema.optionalKey(
    Schema.NonEmptyArray(ProductCategoryRefSchema).check(
      Schema.isMaxLength(8),
      Schema.makeFilter(
        (refs) =>
          new Set(refs.map(({ resourceId }) => resourceId)).size === refs.length || 'Category refs must be distinct',
      ),
    ),
  ),
  /** Only the products route: the commercial scope each e-shop code of the ERP stands for. */
  catalogEshops: Schema.optionalKey(SymmyEshopScopesSchema),
  /** Only the products route: the URL prefixes product images may be fetched from. */
  catalogImageSources: Schema.optionalKey(SymmyImageSourcesSchema),
  /** Only the products route: the tax category each VAT rate of the ERP stands for. */
  catalogTaxCategories: Schema.optionalKey(
    Schema.Record(SymmyVatRateSchema, SetProductSupplementaryFactsPayloadSchema.fields.taxCategory.schema),
  ),
  /** Explicit operator authority for source-requested ACTIVE, axis-free, untyped Products. */
  catalogReadiness: Schema.optionalKey(
    Schema.Struct({
      divisible: SetProductUnitTargetDivisibilityPayloadSchema.fields.divisible,
      kind: Schema.Literal('AXIS_FREE_UNTYPED'),
      locale: SetProductLocalizedFactsPayloadSchema.fields.locale,
      unitRef: SetProductUnitTargetDivisibilityPayloadSchema.fields.target.fields.unit,
    }),
  ),
}).check(validPlanGraph);

/** Explicit normalized internal business inputs; real Symmy wire acceptance is separate. */
export const SymmyInternalExecutionPlanSchema = executionPlanDefinition.check(
  validPlanGraph,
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

const pinnedEffectStruct = Schema.Struct({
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
type PinnedEffectStruct = typeof pinnedEffectStruct;
/** Named, so a schema that nests an effect refers to this type instead of spelling every intent out again. */
export interface SymmyPinnedEffectStruct extends PinnedEffectStruct {
  readonly fields: PinnedEffectStruct['fields'];
}
export const SymmyPinnedEffectSchema: SymmyPinnedEffectStruct = pinnedEffectStruct;
type SymmyPinnedEffectDecoded = typeof SymmyPinnedEffectSchema.Type;
export interface SymmyPinnedEffect extends SymmyPinnedEffectDecoded {
  readonly ref: SymmyPinnedEffectDecoded['ref'];
}

export const SymmyPinnedJobPlanSchema = Schema.Struct({
  inventoryBackendId: SymmyFixtureExecutionPlanSchema.fields.inventoryBackendId,
  items: Schema.NonEmptyArray(
    Schema.Struct({
      effects: Schema.Array(SymmyPinnedEffectSchema).check(Schema.isMaxLength(32)),
      itemId: itemIdSchema,
      itemKey: itemKeySchema,
      unsupportedBranches: pinnedUnsupportedBranches,
    }).check(itemStatesWork),
  ).check(Schema.isMaxLength(SYMMY_BATCH_MAX_PLAN_ITEMS)),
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

export const SymmyExecutionEffectStateSchema = Schema.Struct({
  effect: SymmyPinnedEffectSchema,
  outcome: Schema.OptionFromNullOr(SymmyEffectOutcomeSchema),
  ownerAuthContextRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)).pipe(
    Schema.OptionFromNullOr,
    Schema.optionalKey,
  ),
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
  state: Schema.Literals(['planned', 'attempting', 'indeterminate', 'blocked', 'settled']),
  version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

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

export const SymmyEffectClaimSchema = Schema.Struct({
  effect: Schema.OptionFromNullOr(SymmyPinnedEffectSchema),
  mode: Schema.Literals(['execute', 'recover', 'settled', 'busy', 'blocked', 'waiting']),
  version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type SymmyEffectClaim = typeof SymmyEffectClaimSchema.Type;
export type SymmyExecutionOutcome = typeof SymmyEffectOutcomeSchema.Type;

export const SymmyJobExecutionProjectionSchema = Schema.Struct({
  items: Schema.Array(SymmyItemOutcomeSchema),
  jobId: SymmyJobIdSchema,
  phase: Schema.Literals([
    'admitted',
    'running',
    'blocked',
    'completed_all',
    'completed_partial',
    'completed_none',
    'indeterminate',
  ]),
});

const inventoryOwner = 'commerce.inventory';
const unsupportedCatalogMeaning = { owner: 'commerce.catalog', reason: 'unsupported_meaning' } as const;
const unsupportedBranchOutcomes = {
  AssortmentHint: { branchKind: 'AssortmentHint', owner: 'commerce.assortment', reason: 'missing_context' },
  AttributeHint: { ...unsupportedCatalogMeaning, branchKind: 'AttributeHint' },
  CategoryHint: { ...unsupportedCatalogMeaning, branchKind: 'CategoryHint', reason: 'missing_context' },
  ClassificationHint: { ...unsupportedCatalogMeaning, branchKind: 'ClassificationHint' },
  CustomerHint: { branchKind: 'CustomerHint', owner: 'commerce.customer-context', reason: 'missing_context' },
  DescriptiveHint: { ...unsupportedCatalogMeaning, branchKind: 'DescriptiveHint' },
  IdentifierHint: { branchKind: 'IdentifierHint', owner: 'party.registry', reason: 'owner_not_activated' },
  MediaHint: { ...unsupportedCatalogMeaning, branchKind: 'MediaHint', reason: 'missing_context' },
  PriceHint: { branchKind: 'PriceHint', owner: 'commerce.pricing', reason: 'missing_context' },
  ReservedQuantityHint: { owner: inventoryOwner, reason: 'unsupported_meaning' },
  StockProvisioningHint: {
    branchKind: 'StockProvisioningHint',
    owner: inventoryOwner,
    reason: 'missing_context',
  },
  StockTargetHint: { branchKind: 'StockTargetHint', owner: inventoryOwner, reason: 'unsupported_meaning' },
  TaxHint: { ...unsupportedCatalogMeaning, branchKind: 'TaxHint', reason: 'missing_context' },
  VariantUpdateHint: { ...unsupportedCatalogMeaning, branchKind: 'VariantUpdateHint', reason: 'missing_context' },
} as const;

/** Unsupported source hints are immutable safe outcomes, never fictitious executable owner operations. */
export const projectSymmyUnsupportedBranches = (
  item: SymmyPinnedJobPlan['items'][number],
): readonly SymmyExecutionOutcome[] =>
  (item.unsupportedBranches ?? []).map((branch) => ({
    branchId: branch.branchId,
    ...unsupportedBranchOutcomes[branch.kind],
    status: 'unsupported',
  }));

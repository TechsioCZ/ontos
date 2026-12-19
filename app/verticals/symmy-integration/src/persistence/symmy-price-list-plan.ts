import { priceDecimalValuesEqual } from '@app/pricing-contracts/domain/price-definition';
import { Array as EffectArray, DateTime, Effect, Option, Schema } from 'effect';

import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyFixtureExecutionPlan } from '../../shared/domain/symmy-job-execution.ts';
import { SYMMY_PRICE_BATCH_REASON } from '../../shared/domain/symmy-price-batch.ts';
import type {
  SymmyCurrentPriceFact,
  SymmyPriceFacts,
  SymmyPriceListFact,
} from '../../shared/domain/symmy-price-batch.ts';
import {
  SYMMY_PRICE_GROUP_COMPATIBILITY_CONTRACTS,
  SYMMY_PRICE_LIST_REASON,
  SYMMY_PRICE_REASON,
} from '../../shared/domain/symmy-price-list-batch.ts';
import type {
  SymmyPriceListRows,
  SymmyPriceRow,
  SymmyRequestTenant,
} from '../../shared/domain/symmy-price-list-batch.ts';
import { uuidFromDigest } from './derived-identity.ts';

export const groupOperation = {
  entrypointKey: 'pricing.price-group-catalog.create-price-group',
  moduleId: 'pricing.price-group-catalog',
  schemaVersion: '1',
} as const;
export const groupRevisionOperation = {
  entrypointKey: 'pricing.price-group-catalog.create-price-group-definition-revision',
  moduleId: 'pricing.price-group-catalog',
  schemaVersion: '1',
} as const;
export const priceOperation = {
  entrypointKey: 'commerce.pricing.define-price',
  moduleId: 'commerce.pricing',
  schemaVersion: '2',
} as const;
export const reviseOperation = {
  entrypointKey: 'commerce.pricing.revise-price',
  moduleId: 'commerce.pricing',
  schemaVersion: '2',
} as const;
const groupEffectKey = 'group-create';
const priceEffectKey = 'price-define';

/** Every instant the owner receives has the canonical millisecond form, whether or not Symmy sent it. */
export const instant = (value: string): string => DateTime.formatIso(DateTime.makeUnsafe(value));

type TemplateItem = SymmyFixtureExecutionPlan['items'][number];
/** The template item that enrolls this kind of record together with the exact owner operation. */
export const enrolledItem = (
  template: SymmyFixtureExecutionPlan,
  entityKind: TemplateItem['source']['entityKind'],
  operation: { readonly entrypointKey: string; readonly moduleId: string; readonly schemaVersion: string },
): Option.Option<TemplateItem> =>
  Option.fromNullishOr(
    template.items.find(
      ({ effects, source }) =>
        source.entityKind === entityKind &&
        effects.some(
          ({ operation: enrolled }) =>
            enrolled.moduleId === operation.moduleId &&
            enrolled.entrypointKey === operation.entrypointKey &&
            enrolled.schemaVersion === operation.schemaVersion,
        ),
    ),
  );

export type Digest<Failure> = (value: string) => Effect.Effect<string, Failure>;
type TemplateSource = Pick<TemplateItem['source'], 'issuerId' | 'sourceNamespace'>;

/** What every price of a request shares: the route enrollment, the selling legal entity and the first admission. */
export interface PriceContext {
  readonly legalEntityId: string;
  readonly priceSource: NonNullable<SymmyFixtureExecutionPlan['priceSource']>;
  readonly source: TemplateSource;
  readonly sourceSystem: NonNullable<SymmyFixtureExecutionPlan['pricingSourceSystem']>;
}

export const priceContextOf = (
  template: SymmyFixtureExecutionPlan,
  legalEntityId: string | undefined,
  operation: Parameters<typeof enrolledItem>[2] = priceOperation,
): Option.Option<PriceContext> => {
  const { priceSource, pricingSourceSystem } = template;
  const priceItem = enrolledItem(template, 'PRICE', operation);
  return Option.isSome(priceItem) &&
    legalEntityId !== undefined &&
    priceSource !== undefined &&
    pricingSourceSystem !== undefined
    ? Option.some({ legalEntityId, priceSource, source: priceItem.value.source, sourceSystem: pricingSourceSystem })
    : Option.none();
};

/**
 * The source record of a price: qualified by tenant, issuer, namespace, source system and company, because Pricing keys a
 * source fact by tenant and source system alone, so another route's price of the same texts must not share its record.
 */
export const qualifiedPriceRecord = <Failure>(
  context: PriceContext,
  tenantId: string,
  digest: Digest<Failure>,
  purpose: string,
  identity: string,
) =>
  digest(
    [
      `${purpose}:v2`,
      tenantId,
      context.source.issuerId,
      context.source.sourceNamespace,
      context.sourceSystem.ownerModuleId,
      context.sourceSystem.sourceSystemRef,
      context.legalEntityId,
      identity,
    ]
      .map((part) => `${part.length}:${part}`)
      .join(''),
  );

const trimTrailingZeros = (quantity: string) =>
  quantity.includes('.') ? quantity.replace(/(?<!0)0+$/u, '').replace(/\.$/u, '') : quantity;

/** The two operations a price of a list is written with; a route enrolls each or cannot write that price. */
export interface PriceContexts {
  readonly define: Option.Option<PriceContext>;
  readonly revise: Option.Option<PriceContext>;
}

/** The list the prices go to: one the source already created, or the one an item of this plan creates. */
export type PriceListTarget =
  | { readonly priceGroupRef: SymmyCurrentPriceFact['priceGroupRef'] }
  | { readonly createdBy: { readonly effectKey: string; readonly itemKey: string } };

export interface PriceItemsInput<Failure> {
  readonly contexts: PriceContexts;
  readonly digest: Digest<Failure>;
  readonly facts: SymmyPriceFacts;
  readonly idempotencyKey: string;
  /** The instant of the first admission. A replay never reaches a builder, it reads the saved plan. */
  readonly importedAt: DateTime.Utc;
  readonly itemKeyPrefix: string;
  /** The ERP code of the list. It is part of each price's source record, the same on both price routes. */
  readonly listCode: string;
  readonly rows: readonly SymmyPriceRow[];
  readonly target: PriceListTarget;
  readonly tenantId: SymmyRequestTenant;
}

interface PriceItemFacts<Failure> extends Omit<PriceItemsInput<Failure>, 'contexts' | 'facts' | 'rows'> {
  readonly context: PriceContext;
  readonly itemKey: string;
  readonly row: SymmyPriceRow;
}

const itemSource = (context: PriceContext, sourceRecordId: string) => ({
  entityKind: 'PRICE',
  issuerId: context.source.issuerId,
  sourceNamespace: context.source.sourceNamespace,
  sourceRecordId,
});

/** The ids an item derives from the request: the same key and item always give the same ones. */
const itemIdentity = Effect.fn('SymmyPricePlan.identity')(function* itemIdentity<Failure>(
  facts: Pick<PriceItemFacts<Failure>, 'digest' | 'idempotencyKey' | 'itemKey'>,
) {
  const { digest, idempotencyKey, itemKey } = facts;
  const [price, occurrence] = yield* Effect.all(
    [
      digest(`price\u0000${idempotencyKey}\u0000${itemKey}`),
      digest(`price-occurrence\u0000${idempotencyKey}\u0000${itemKey}`),
    ],
    { concurrency: 2 },
  );
  return { occurrenceId: uuidFromDigest(occurrence), priceId: uuidFromDigest(price) };
});

/**
 * A price this request cannot write: its stock card has no variant, or it changes the amount of a current price
 * from a later date, which a value revision (effective at once) would apply too early. No owner is called.
 */
const unwrittenItem = Effect.fn('SymmyPricePlan.unwritten')(function* unwritten<Failure>(
  facts: PriceItemFacts<Failure>,
) {
  const { context, digest, itemKey, listCode, row, tenantId } = facts;
  const [{ occurrenceId }, record] = yield* Effect.all(
    [
      itemIdentity(facts),
      qualifiedPriceRecord(
        context,
        tenantId,
        digest,
        'price-unwritten',
        [listCode, row.sku, row.currencyCode].map((part) => `${part.length}:${part}`).join(''),
      ),
    ],
    { concurrency: 2 },
  );
  return {
    effects: [],
    itemKey,
    source: itemSource(context, `symmy-price:${record}`),
    sourceOccurrenceId: occurrenceId,
    unsupportedBranches: [{ branchKey: 'price', kind: 'PriceHint' }],
  };
});

const defineItem = Effect.fn('SymmyPricePlan.define')(function* define<Failure>(
  facts: PriceItemFacts<Failure> & { readonly variant: SymmyPriceFacts['variants'][number] },
) {
  const { context, digest, importedAt, itemKey, listCode, row, target, tenantId, variant } = facts;
  const { legalEntityId, priceSource, sourceSystem } = context;
  const { commercialScope, unitBasis } = priceSource.defaults ?? {};
  if (commercialScope === undefined || unitBasis === undefined) {
    return yield* unwrittenItem(facts);
  }
  const [{ occurrenceId, priceId }, record] = yield* Effect.all(
    [
      itemIdentity(facts),
      qualifiedPriceRecord(
        context,
        tenantId,
        digest,
        'price-record',
        [
          listCode,
          variant.variantRef.resourceId,
          row.currencyCode,
          commercialScope.channelId,
          commercialScope.marketId,
          unitBasis.unitRef.resourceId,
          trimTrailingZeros(unitBasis.quantity),
        ]
          .map((part) => `${part.length}:${part}`)
          .join(''),
      ),
    ],
    { concurrency: 2 },
  );
  const recordId = `symmy-price:${record}`;
  const effectiveFrom = instant(row.effectiveFrom ?? DateTime.formatIso(importedAt));
  const monetaryAmount = { amount: row.amount, currencyCode: row.currencyCode };
  const priceRef = {
    moduleId: priceOperation.moduleId,
    resourceId: priceId,
    resourceType: 'commerce.pricing.price',
    tenantId,
  };
  const payload = {
    effectiveFrom,
    identityKey: {
      catalogSelection: { productRef: variant.productRef, variantRef: variant.variantRef },
      commercialScope: { ...commercialScope, sellingLegalEntityId: legalEntityId },
      currencyCode: row.currencyCode,
      priceGroupSelector:
        'createdBy' in target ? { kind: 'PRICE_GROUP' } : { kind: 'PRICE_GROUP', priceGroupRef: target.priceGroupRef },
      unitBasis,
    },
    monetaryAmount,
    priceRef,
    reason: 'createdBy' in target ? SYMMY_PRICE_REASON : SYMMY_PRICE_BATCH_REASON,
    sourceAssertion: {
      lineage: { kind: 'INITIAL' },
      mapping: priceSource.mapping,
      originalAssertion: { monetaryAmount, monetaryBoundary: 'PRE_TAX', unitBasis },
      sourceAssertionId: occurrenceId,
      sourceAuthority: priceSource.sourceAuthority,
      sourceRecord: {
        // Stable per record, so a repeated or concurrent first definition of the same fact is a replay.
        sourceChangeCorrelation: `initial:${record}`,
        sourceRecordRef: recordId,
        sourceRecordVersion: '1',
        sourceSystem,
      },
      timing: {
        importedAt: DateTime.formatIso(importedAt),
        ownerBusinessEffectiveAt: effectiveFrom,
        sourceEffectiveAt: effectiveFrom,
      },
    },
  };
  const effect = {
    effectKey: priceEffectKey,
    operation: priceOperation,
    originalTarget: priceRef,
  };
  return {
    effects: [
      'createdBy' in target
        ? {
            ...effect,
            dependsOn: [target.createdBy],
            intent: { _tag: 'PriceDefineFromGroupEffect', fromPriceGroupEffect: target.createdBy, payload },
          }
        : { ...effect, intent: { _tag: 'PriceDefine', payload } },
    ],
    itemKey,
    source: itemSource(context, recordId),
    sourceOccurrenceId: occurrenceId,
  };
});

/**
 * A current price sent again. A changed amount is a value revision fenced by the revision the owners held when the
 * request arrived; the same amount, in the currency the price was found by, is kept and written to nobody.
 */
export const buildSymmyPriceRevision = Effect.fn('SymmyPricePlan.revise')(function* revise<Failure>(
  facts: Pick<PriceItemFacts<Failure>, 'context' | 'digest' | 'idempotencyKey' | 'importedAt' | 'itemKey' | 'row'> & {
    readonly current: SymmyCurrentPriceFact;
  },
) {
  const { context, current, importedAt, itemKey, row } = facts;
  const { priceSource, sourceSystem } = context;
  const { occurrenceId } = yield* itemIdentity(facts);
  const imported = DateTime.formatIso(importedAt);
  const monetaryAmount = { amount: row.amount, currencyCode: row.currencyCode };
  const intent = priceDecimalValuesEqual(current.amount, row.amount)
    ? {
        _tag: 'PriceKeep',
        mapping: priceSource.mapping,
        priceGroupRef: current.priceGroupRef,
        priceRef: current.priceRef,
        revisionId: current.revisionId,
        sourceRecord: { sourceRecordRef: current.sourceRecordRef, sourceSystem },
      }
    : {
        _tag: 'PriceRevise',
        payload: {
          // The source asserts the change at admission; the owner takes it as the instant the new value starts.
          effectiveFrom: imported,
          expectedCurrent: {
            effectivePeriod: current.effectivePeriod,
            priceRef: current.priceRef,
            revision: current.revision,
            revisionId: current.revisionId,
            scheduleRevision: current.scheduleRevision,
          },
          intent: 'VALUE_ONLY_CURRENT',
          monetaryAmount,
          priceRef: current.priceRef,
          reason: SYMMY_PRICE_BATCH_REASON,
          sourceAssertion: {
            lineage: {
              kind: 'SUPERSESSION',
              reason: SYMMY_PRICE_BATCH_REASON,
              supersededSourceAssertionId: current.currentSourceAssertionId,
            },
            mapping: priceSource.mapping,
            originalAssertion: { monetaryAmount, monetaryBoundary: 'PRE_TAX', unitBasis: current.unitBasis },
            sourceAssertionId: occurrenceId,
            sourceAuthority: priceSource.sourceAuthority,
            sourceRecord: {
              sourceChangeCorrelation: occurrenceId,
              sourceRecordRef: current.sourceRecordRef,
              sourceRecordVersion: occurrenceId,
              sourceSystem,
            },
            timing: { importedAt: imported, ownerBusinessEffectiveAt: imported, sourceEffectiveAt: imported },
          },
        },
        priceGroupRef: current.priceGroupRef,
      };
  return {
    effects: [
      {
        effectKey: 'price-revise',
        intent,
        operation: reviseOperation,
        originalTarget: current.priceRef,
      },
    ],
    itemKey,
    source: itemSource(context, current.sourceRecordRef),
    sourceOccurrenceId: occurrenceId,
  };
});

/** Every part of the identity Pricing holds one price under. */
export interface SymmyPriceIdentity {
  readonly channelId: string;
  readonly currencyCode: string;
  readonly marketId: string;
  readonly priceGroupId: string;
  readonly sellingLegalEntityId: string;
  readonly unitBasis: SymmyCurrentPriceFact['unitBasis'];
  readonly variantId: string;
}

export const findSymmyCurrentPrice = (
  prices: readonly SymmyCurrentPriceFact[],
  identity: SymmyPriceIdentity,
): Option.Option<SymmyCurrentPriceFact> =>
  Option.fromUndefinedOr(
    prices.find(
      (price) =>
        price.priceGroupRef.resourceId === identity.priceGroupId &&
        price.variantRef.resourceId === identity.variantId &&
        price.currencyCode === identity.currencyCode &&
        price.channelId === identity.channelId &&
        price.marketId === identity.marketId &&
        price.sellingLegalEntityId === identity.sellingLegalEntityId &&
        price.unitBasis.unitRef.resourceId === identity.unitBasis.unitRef.resourceId &&
        trimTrailingZeros(price.unitBasis.quantity) === trimTrailingZeros(identity.unitBasis.quantity),
    ),
  );

/** A later-dated change of a current amount: a value revision is effective at once and would apply it too early. */
export const revisesTooEarly = (
  row: Pick<SymmyPriceRow, 'amount' | 'effectiveFrom'>,
  current: SymmyCurrentPriceFact,
  importedAt: DateTime.Utc,
): boolean =>
  row.effectiveFrom !== undefined &&
  DateTime.toEpochMillis(DateTime.makeUnsafe(row.effectiveFrom)) > DateTime.toEpochMillis(importedAt) &&
  trimTrailingZeros(current.amount) !== trimTrailingZeros(row.amount);

/** The price the list already holds for a variant at the scope and unit basis the route prices in. */
const currentPriceOf = (
  { facts, target }: Pick<PriceItemsInput<never>, 'facts' | 'target'>,
  context: PriceContext,
  variant: SymmyPriceFacts['variants'][number],
  currencyCode: string,
): Option.Option<SymmyCurrentPriceFact> => {
  const { commercialScope, unitBasis } = context.priceSource.defaults ?? {};
  return 'createdBy' in target || commercialScope === undefined || unitBasis === undefined
    ? Option.none()
    : findSymmyCurrentPrice(facts.prices, {
        ...commercialScope,
        currencyCode,
        priceGroupId: target.priceGroupRef.resourceId,
        sellingLegalEntityId: context.legalEntityId,
        unitBasis,
        variantId: variant.variantRef.resourceId,
      });
};

/**
 * One item per price: a define for a price the list does not hold and a value revision for one it holds. A route
 * that cannot price (no define operation or no default scope and unit basis), or that does not enroll the revision
 * of a price that exists, yields nothing at all.
 */
export const buildSymmyPriceItems = Effect.fn('SymmyPricePlan.items')(function* items<Failure>(
  input: PriceItemsInput<Failure>,
) {
  const { contexts, facts, rows, tenantId } = input;
  if (rows.length === 0) {
    return Option.some<readonly object[]>([]);
  }
  if (Option.isNone(contexts.define) || contexts.define.value.priceSource.defaults === undefined) {
    return Option.none<readonly object[]>();
  }
  const defineContext = contexts.define.value;
  const built = yield* Effect.forEach(
    rows,
    (row, position): Effect.Effect<Option.Option<object>, Failure> => {
      const item = { ...input, context: defineContext, itemKey: `${input.itemKeyPrefix}${position}`, row };
      const variant = facts.variants.find(({ sku, variantRef }) => sku === row.sku && variantRef.tenantId === tenantId);
      if (variant === undefined) {
        return unwrittenItem(item).pipe(Effect.map(Option.some<object>));
      }
      const current = currentPriceOf(input, defineContext, variant, row.currencyCode);
      if (Option.isNone(current)) {
        return defineItem({ ...item, variant }).pipe(Effect.map(Option.some<object>));
      }
      if (revisesTooEarly(row, current.value, input.importedAt)) {
        return unwrittenItem(item).pipe(Effect.map(Option.some<object>));
      }
      return Option.match(contexts.revise, {
        onNone: () => Effect.succeed(Option.none<object>()),
        onSome: (context) =>
          buildSymmyPriceRevision({ ...item, context, current: current.value }).pipe(Effect.map(Option.some)),
      });
    },
    { concurrency: 1 },
  );
  return Option.all(built);
});

/** The route facts of the group source correlation: the issuer and namespace it enrolled and its route identity. */
interface GroupContext {
  readonly create: TemplateSource;
  readonly mappingVersion: string;
  /** The enrollment of the definition revision, which a list that already exists needs. */
  readonly revisable: boolean;
  readonly sourceRouteId: string;
}

interface ListFacts<Failure> {
  readonly contexts: PriceContexts;
  readonly digest: Digest<Failure>;
  readonly facts: SymmyPriceFacts;
  readonly group: GroupContext;
  readonly idempotencyKey: string;
  readonly importedAt: DateTime.Utc;
  readonly index: number;
  readonly row: SymmyPriceListRows[number];
  readonly tenantId: SymmyRequestTenant;
}

const sourceCorrelationOf = (group: GroupContext, code: string) => ({
  issuer: group.create.issuerId,
  mappingVersion: group.mappingVersion,
  namespace: group.create.sourceNamespace,
  recordKey: code,
  routeId: group.sourceRouteId,
});

/**
 * What the ERP changed that the owner cannot edit on a list that exists: its purpose is its meaning, and the date
 * it starts is part of the first definition. After a revision the current period starts at the revision, so only
 * the first definition still shows the date the list was created with.
 */
const unrevisableBranches = (row: SymmyPriceListRows[number], existing: SymmyPriceListFact) => [
  ...(row.purpose === existing.purpose ? [] : [{ branchKey: 'purpose', kind: 'ClassificationHint' }]),
  ...(existing.currentEvidence.definitionRevisionNumber === 1 &&
  instant(row.effectiveFrom) !== instant(existing.effectiveFrom)
    ? [{ branchKey: 'effective-from', kind: 'DescriptiveHint' }]
    : []),
];

/**
 * A list the source already created: a changed name or description is a new definition revision of the same
 * meaning, anything identical writes nothing and another business code is a conflict with the list it has.
 */
const existingListItem = ({ group, row }: Pick<ListFacts<never>, 'group' | 'row'>, existing: SymmyPriceListFact) => {
  const { priceGroupRef } = existing;
  const sourceCorrelation = sourceCorrelationOf(group, row.code);
  const sameIdentity = row.businessCode === existing.businessCode;
  const changed = row.name !== existing.name || row.description !== existing.description;
  const intent =
    sameIdentity && changed && !existing.retiring
      ? {
          _tag: 'PriceGroupReviseAtCurrent',
          payload: {
            classificationPurpose: existing.purpose,
            compatibilityContracts: existing.compatibilityContracts,
            description: row.description,
            displayName: row.name,
            effectiveTo: null,
            expectedCurrent: existing.currentEvidence,
            reason: SYMMY_PRICE_LIST_REASON,
            semanticDecision: {
              comparedDefinitionRevisionId: existing.currentEvidence.definitionRevisionId,
              decision: 'SAME_MEANING',
            },
            sourceCorrelation,
          },
        }
      : {
          _tag: 'PriceGroupKeep',
          priceGroupRef,
          sourceCorrelation,
          verdict: sameIdentity && !changed ? 'UNCHANGED' : 'CONFLICT',
        };
  return {
    effects: [{ effectKey: 'group-revise', intent, operation: groupRevisionOperation, originalTarget: priceGroupRef }],
    unsupportedBranches: sameIdentity ? unrevisableBranches(row, existing) : [],
  };
};

const newListEffect = ({ group, row }: Pick<ListFacts<never>, 'group' | 'row'>) => ({
  effectKey: groupEffectKey,
  intent: {
    _tag: 'PriceGroupCreateAtCatalogHead',
    payload: {
      businessCode: row.businessCode,
      classificationPurpose: row.purpose,
      compatibilityContracts: SYMMY_PRICE_GROUP_COMPATIBILITY_CONTRACTS,
      description: row.description,
      displayName: row.name,
      effectiveFrom: instant(row.effectiveFrom),
      effectiveTo: null,
      reason: SYMMY_PRICE_LIST_REASON,
      sourceCorrelation: sourceCorrelationOf(group, row.code),
    },
  },
  operation: groupOperation,
});

/** One list item and the items of its prices. A list waits for no other list: each fences on what it meets. */
const buildList = Effect.fn('SymmyPriceListPlan.list')(function* buildList<Failure>(input: ListFacts<Failure>) {
  const { digest, group, idempotencyKey, index, row, tenantId } = input;
  const existing = input.facts.lists.find(
    ({ code, priceGroupRef }) => code === row.code && priceGroupRef.tenantId === tenantId,
  );
  if (existing !== undefined && !group.revisable) {
    return Option.none<readonly object[]>();
  }
  const itemKey = `price-list-${index}`;
  const occurrence = yield* digest(`price-list-occurrence\u0000${idempotencyKey}\u0000${index}`);
  const content = existing === undefined ? { effects: [newListEffect(input)] } : existingListItem(input, existing);
  const listItem = {
    ...content,
    itemKey,
    source: {
      entityKind: 'PRICE_GROUP',
      issuerId: group.create.issuerId,
      sourceNamespace: group.create.sourceNamespace,
      sourceRecordId: row.code,
    },
    sourceOccurrenceId: uuidFromDigest(occurrence),
  };
  const prices = yield* buildSymmyPriceItems({
    ...input,
    itemKeyPrefix: `${itemKey}-price-`,
    listCode: row.code,
    rows: row.prices ?? [],
    target:
      existing === undefined
        ? { createdBy: { effectKey: groupEffectKey, itemKey } }
        : { priceGroupRef: existing.priceGroupRef },
  });
  return prices.pipe(Option.map((priceItems): readonly object[] => [listItem, ...priceItems]));
});

export interface SymmyPriceListPlanInput<Failure> {
  readonly digest: Digest<Failure>;
  /** What the owners held about the named lists and stock cards when the request arrived. */
  readonly facts: SymmyPriceFacts;
  readonly idempotencyKey: string;
  /** The selling legal entity of every price. It comes from the route scope, never from the body. */
  readonly legalEntityId: string | undefined;
  /** The instant of the first admission. A replay never reaches this builder, it reads the saved plan. */
  readonly receivedAt: DateTime.Utc;
  readonly route: { readonly mappingVersion: string; readonly routeId: string };
  readonly rows: SymmyPriceListRows;
  readonly template: SymmyFixtureExecutionPlan;
  readonly tenantId: SymmyRequestTenant;
}

/**
 * Maps the public price lists to one internal plan. A list the source has not created is a Price Group create
 * with its prices defined under it; an existing list is revised or left alone and its prices are written to it
 * directly. A create carries no catalog fence: the adapter reads the head right before the owner call. A route
 * that does not enroll what a list needs yields no plan at all.
 */
export const buildSymmyPriceListPlan = Effect.fn('SymmyPriceListPlan.build')(function* buildSymmyPriceListPlan<Failure>(
  input: SymmyPriceListPlanInput<Failure>,
) {
  const { legalEntityId, receivedAt, route, rows, template } = input;
  const groupItem = enrolledItem(template, 'PRICE_GROUP', groupOperation);
  if (Option.isNone(groupItem)) {
    return Option.none<SymmyFixtureExecutionPlan>();
  }
  const group = {
    create: groupItem.value.source,
    mappingVersion: template.sourceMappingVersion ?? route.mappingVersion,
    revisable: Option.isSome(enrolledItem(template, 'PRICE_GROUP', groupRevisionOperation)),
    sourceRouteId: template.sourceRouteId ?? route.routeId,
  };
  const contexts = {
    define: priceContextOf(template, legalEntityId),
    revise: priceContextOf(template, legalEntityId, reviseOperation),
  };
  const lists = yield* Effect.forEach(
    rows,
    (row, index) => buildList({ ...input, contexts, group, importedAt: receivedAt, index, row }),
    { concurrency: 1 },
  );
  return Option.flatMap(Option.all(lists), (planned) =>
    Schema.decodeUnknownOption(SymmyFixtureExecutionPlanSchema)({ items: EffectArray.flatten(planned) }),
  );
});

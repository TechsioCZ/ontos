import { createHash } from 'node:crypto';

import { Effect, Match, Schema } from 'effect';

import type { SymmyFixtureExecutionPlan } from '../../shared/domain/symmy-job-execution.ts';
import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import { SymmyPriceFactsSchema } from '../../shared/domain/symmy-price-batch.ts';
import { SymmyRequestTenantSchema } from '../../shared/domain/symmy-price-list-batch.ts';

export const tenantId = '11111111-1111-4111-8111-111111111111';
export const legalEntityId = '22222222-2222-4222-8222-222222222222';
export const otherTenantId = '77777777-7777-4777-8777-777777777777';
const priceGroupModule = 'pricing.price-group-catalog';
const catalogModule = 'commerce.catalog';
const pricingModule = 'commerce.pricing';

const ref = (moduleId: string, resourceType: string, suffix: string) => ({
  moduleId,
  resourceId: `33333333-3333-4333-8333-${suffix.padStart(12, '0')}`,
  resourceType,
  tenantId,
});
export const priceGroupRef = ref(priceGroupModule, 'pricing.price-group-catalog.price-group', '9');
export const productRef = ref(catalogModule, 'commerce.catalog.product', '1');
export const variantRef = ref(catalogModule, 'commerce.catalog.variant', '2');
export const unitRef = ref(catalogModule, 'commerce.catalog.product-unit', '3');
export const existingPriceRef = ref(pricingModule, 'commerce.pricing.price', '40');
export const definitionRevisionId = '44444444-4444-4444-8444-000000000001';

const operation = (moduleId: string, entrypointKey: string, schemaVersion: string) => ({
  entrypointKey,
  moduleId,
  schemaVersion,
});
export const groupCreate = operation(priceGroupModule, 'pricing.price-group-catalog.create-price-group', '1');
export const groupRevision = operation(
  priceGroupModule,
  'pricing.price-group-catalog.create-price-group-definition-revision',
  '1',
);
export const priceDefine = operation(pricingModule, 'commerce.pricing.define-price', '2');
export const priceRevise = operation(pricingModule, 'commerce.pricing.revise-price', '2');
export const enroll = (entityKind: string, sourceRecordId: string, ...operations: ReturnType<typeof operation>[]) => ({
  effects: operations.map((enrolled, index) => ({ effectKey: `authority-${index}`, operation: enrolled })),
  itemKey: `enrolled-${entityKind.toLowerCase()}`,
  source: { entityKind, issuerId: 'route-issuer', sourceNamespace: 'route-namespace', sourceRecordId },
});

export const templateInput = {
  items: [
    enroll('PRICE_GROUP', 'enrollment', groupCreate, groupRevision),
    enroll('PRICE', 'price-enrollment', priceDefine, priceRevise),
  ],
  priceSource: {
    defaults: { commercialScope: { channelId: 'B2B', marketId: 'cz-market' }, unitBasis: { quantity: '1', unitRef } },
    mapping: { mappingContractRef: 'SYMMY_PRICE_MAPPING', mappingContractVersion: 'mapping-v1' },
    sourceAuthority: { sourceAuthorityRef: 'SYMMY_PRICE_AUTHORITY', sourceAuthorityVersion: '1' },
  },
  pricingSourceSystem: { ownerModuleId: 'external.symmy', sourceSystemRef: 'SYMMY_PRICES' },
  sourceMappingVersion: 'mapping-v1',
  sourceRouteId: '66666666-6666-4666-8666-666666666666',
};
export const decodeTemplate = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema);
export const template = decodeTemplate(templateInput);
export const tenantOf = (value: string) => Schema.decodeUnknownSync(SymmyRequestTenantSchema)(value);
export const digest = (value: string) => Effect.succeed(createHash('sha256').update(value).digest('hex'));

export const row = (sku: string, amount = '25.50') => ({ amount, currencyCode: 'CZK', sku });
export const variantFact = (sku: string, suffix: string) => ({
  productRef,
  sku,
  variantRef: { ...variantRef, resourceId: `33333333-3333-4333-8333-${suffix.padStart(12, '0')}` },
});

export const sourceAssertionId = '55555555-5555-4555-8555-555555555555';
export const currentRevisionId = '44444444-4444-4444-8444-444444444444';
export const futureRevisionId = '44444444-4444-4444-8444-444444444445';

/** The assertion a revision was written with, by default by the route's own source without an amount with VAT. */
export const provenance = (
  sourceRecordVersion = 'existing-version',
  sourceSystem: {
    readonly ownerModuleId: string;
    readonly sourceSystemRef: string;
  } = templateInput.pricingSourceSystem,
) => ({
  kind: 'SOURCE_ASSERTION',
  sourceAssertionId,
  sourceRecordRef: 'symmy-price:existing-record',
  sourceRecordVersion,
  sourceSystem,
});

export const priceIdentity = (suffix: string, currencyCode = 'CZK') => ({
  catalogSelection: { productRef, variantRef: variantFact('any', suffix).variantRef },
  commercialScope: { channelId: 'B2B', marketId: 'cz-market', sellingLegalEntityId: legalEntityId },
  currencyCode,
  priceGroupSelector: { kind: 'PRICE_GROUP', priceGroupRef },
  unitBasis: { quantity: '1', unitRef },
});

export interface RevisionOptions {
  readonly amount?: string;
  readonly effectiveFrom?: string;
  readonly effectiveTo?: string | null;
  readonly provenance?: typeof Schema.Json.Type;
  readonly revision?: number;
  readonly revisionId?: string;
}

export const revisionFact = (identityKey: ReturnType<typeof priceIdentity>, options: RevisionOptions = {}) => {
  const effectiveFrom = options.effectiveFrom ?? '2026-01-01T00:00:00.000Z';
  return {
    definition: {
      identityKey,
      priceRef: existingPriceRef,
      revision: {
        effectiveFrom,
        monetaryAmount: { amount: options.amount ?? '25.50', currencyCode: identityKey.currencyCode },
        monetaryBoundary: 'PRE_TAX',
        revision: options.revision ?? 2,
        revisionId: options.revisionId ?? currentRevisionId,
      },
    },
    effectivePeriod: { effectiveFrom, effectiveTo: options.effectiveTo ?? null },
    lineage: { correctedRevisionId: null, kind: 'INITIAL', previousRevisionId: null },
    provenance: options.provenance ?? provenance(),
  };
};

/** A price Pricing holds in the price list, with the amount in force and whatever is scheduled after it. */
export const currentPriceFact = (
  suffix: string,
  amount = '25.50',
  options: { readonly current?: RevisionOptions; readonly future?: readonly RevisionOptions[] } = {},
) => {
  const identityKey = priceIdentity(suffix);
  return {
    current: revisionFact(identityKey, { amount, ...options.current }),
    future: (options.future ?? []).map((revision) => revisionFact(identityKey, revision)),
    identityKey,
    outcome: 'CURRENT',
    priceRef: existingPriceRef,
    scheduleRevision: 3,
  };
};

/** A price Pricing holds with nothing in force now: a retired one, or one that only starts later. */
export const noCurrentPriceFact = (
  suffix: string,
  options: { readonly future?: readonly RevisionOptions[]; readonly previous?: RevisionOptions } = {},
) => {
  const identityKey = priceIdentity(suffix);
  const held = {
    future: (options.future ?? []).map((revision) => revisionFact(identityKey, revision)),
    identityKey,
    outcome: 'NO_CURRENT',
    priceRef: existingPriceRef,
    scheduleRevision: 3,
  };
  return options.previous === undefined ? held : { ...held, previous: revisionFact(identityKey, options.previous) };
};

type Overrides = Readonly<Record<string, typeof Schema.Json.Type>>;
export const listFact = (code: string, overrides: Overrides = {}) => ({
  businessCode: code.toUpperCase().replaceAll('-', '_'),
  code,
  compatibilityContracts: [{ contractId: 'internal.c14-price-group', version: 1 }],
  currentEvidence: {
    catalogRevision: 7,
    definitionRevisionId,
    definitionRevisionNumber: 1,
    meaningFingerprint: 'a'.repeat(64),
    priceGroupRef,
  },
  description: 'Wholesale prices',
  effectiveFrom: '2026-01-01T00:00:00.000Z',
  latestDefinitionRevisionId: definitionRevisionId,
  name: `List ${code}`,
  priceGroupRef,
  purpose: `Purpose of ${code}`,
  retiring: false,
  ...overrides,
});

export const factsOf = (facts: {
  readonly lists?: readonly unknown[];
  readonly prices?: readonly unknown[];
  readonly variants?: readonly unknown[];
}) => Schema.decodeUnknownSync(SymmyPriceFactsSchema)({ lists: [], prices: [], variants: [], ...facts });

type PlannedEffect = SymmyFixtureExecutionPlan['items'][number]['effects'][number];
export const priceDefineOf = (effect: PlannedEffect | undefined) =>
  Match.value(effect?.intent).pipe(
    Match.when({ _tag: 'PriceDefine' }, (intent) => intent),
    Match.orElse(() => null),
  );
export const priceDefineFromGroupEffectOf = (effect: PlannedEffect | undefined) =>
  Match.value(effect?.intent).pipe(
    Match.when({ _tag: 'PriceDefineFromGroupEffect' }, (intent) => intent),
    Match.orElse(() => null),
  );
export const priceGroupCreateAtCatalogHeadOf = (effect: PlannedEffect | undefined) =>
  Match.value(effect?.intent).pipe(
    Match.when({ _tag: 'PriceGroupCreateAtCatalogHead' }, (intent) => intent),
    Match.orElse(() => null),
  );
export const priceGroupKeepOf = (effect: PlannedEffect | undefined) =>
  Match.value(effect?.intent).pipe(
    Match.when({ _tag: 'PriceGroupKeep' }, (intent) => intent),
    Match.orElse(() => null),
  );
export const priceGroupReviseOf = (effect: PlannedEffect | undefined) =>
  Match.value(effect?.intent).pipe(
    Match.when({ _tag: 'PriceGroupRevise' }, (intent) => intent),
    Match.orElse(() => null),
  );
export const priceKeepOf = (effect: PlannedEffect | undefined) =>
  Match.value(effect?.intent).pipe(
    Match.when({ _tag: 'PriceKeep' }, (intent) => intent),
    Match.orElse(() => null),
  );
export const priceReviseOf = (effect: PlannedEffect | undefined) =>
  Match.value(effect?.intent).pipe(
    Match.when({ _tag: 'PriceRevise' }, (intent) => intent),
    Match.orElse(() => null),
  );

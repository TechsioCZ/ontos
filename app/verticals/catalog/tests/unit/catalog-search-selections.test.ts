import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import {
  CatalogSearchPricingRequestSchema,
  CatalogSearchPricingResponseSchema,
  catalogSearchPricingMatchesRequest,
} from '@app/catalog-selection-contracts/catalog-search-pricing';
import { CatalogSearchSelectionsResponseSchema } from '@app/catalog-selection-contracts/catalog-search-selections';
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import {
  CatalogSelectionBasisSchema,
  CatalogSelectionMembershipSchema,
} from '@app/catalog-selection-contracts/catalog-selection-evidence';
import { TrustedPrincipalContextSchema, defineDatabaseIdentityEnrollment } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { NodeCrypto } from '@effect/platform-node';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DateTime, Effect, Layer, Logger, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { Reactivity } from 'effect/reactivity';
import { SqlError, UnknownError } from 'effect/sql/SqlError';
import { expect, it } from 'effect-rstest';

import { assembleCatalogQuantityHandoff } from '../../shared/domain/catalog-quantity-handoff.ts';
import { normalizePurchaseQuantity } from '../../shared/domain/purchase-quantity.ts';
import type { CatalogQuantityHandoffRequest } from '../../src/persistence/catalog-quantity-handoff.ts';
import type { CatalogSelectionCurrentFacts } from '../../shared/domain/catalog-selection-assessment.ts';
import {
  readCatalogRetailSearchPricing,
  readCatalogRetailSearchPricingWith,
} from '../../src/persistence/catalog-retail-search-pricing.ts';
import { catalogSearchMemberStatements } from '../../src/persistence/catalog-search-member-facts.ts';
import type { CatalogSearchMemberRows } from '../../src/persistence/catalog-search-member-facts.ts';
import {
  readCatalogSearchSelections,
  readCatalogSearchSelectionsWith,
} from '../../src/persistence/catalog-search-selections.ts';
import type { CatalogSearchSelectionsRequest } from '../../src/persistence/catalog-search-selections.ts';
import { catalogSelectionEvidenceFromCurrentReader } from '../../src/persistence/catalog-selection-evidence-service.ts';
import { CatalogPersistenceUnavailable } from '../../src/persistence/errors.ts';
import { catalogSearchMemberPopulation } from '../support/catalog-search-member-population.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const uuid = (n: number) => `f0000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const tenantId = uuid(1);
const productId = uuid(2);
const variantId = (index: number) => uuid(100 + index);
const ref = <Type extends string>(resourceType: Type, resourceId: string) =>
  ({ moduleId: 'commerce.catalog', resourceId, resourceType, tenantId }) as const;
const productRef = ref('commerce.catalog.product', productId);
const unitRef = ref('commerce.catalog.product-unit', uuid(3));
const typeRef = ref('commerce.catalog.product-type', uuid(4));
const optionRef = ref('commerce.catalog.package-definition', uuid(5));
const secondRef = { ...optionRef, resourceId: uuid(6) };
const packaging = { ...optionRef, resourceId: uuid(7) };
const instant = '2026-12-10T09:00:00.000Z';
const at = DateTime.makeUnsafe(instant);
const active = 'ACTIVE';
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:catalog-search-selections:run:1',
    authMethod: 'system',
    principalId: uuid(8),
    tenantId,
  }),
  correlationId: 'catalog-search-selections',
};
const expectedBasis = Schema.decodeUnknownSync(CatalogSearchBasisSchema)({
  incarnation: uuid(9),
  inventoryEpoch: '1',
  locale: 'cs',
  nextBoundary: '2027-01-01T00:00:00.000001Z',
  schemaVersion: '1',
  sourceEpoch: '21',
  tenantId,
});
const request = { expectedBasis, productRefs: [productRef] };
const page = { asOf: at, locale: expectedBasis.locale, productIds: [productId], tenantId };
const empty: CatalogSearchMemberRows = {
  allowances: [],
  axes: [],
  axisHeads: [],
  localized: [],
  packages: [],
  values: [],
  variants: [],
};
const definition = (definitionId: string, roleRevision: number) => ({
  contentLifecycle: active,
  currentRevision: 7,
  definitionId,
  historyComplete: true,
  independentlyRequested: true,
  lifecycle: active,
  looseUnitsSubstitutable: false,
  nextContentMillis: null,
  optionState: active,
  productId,
  revision: 7,
  roleContentRevision: 7,
  roleEffectiveAtMillis: DateTime.toEpochMillis(at) - 1,
  roleRevision,
  roleState: active,
  tenantId,
  unitLifecycle: active,
  unitResourceType: unitRef.resourceType,
  variantId: variantId(0),
});
const option = definition(optionRef.resourceId, 4);
const level = { ...definition(packaging.resourceId, 5), independentlyRequested: false, looseUnitsSubstitutable: true };
const population = (count: number): CatalogSearchMemberRows => ({
  ...catalogSearchMemberPopulation({ attributeDefinitionId: uuid(10), count, productId, tenantId, variantId }),
  packages: [option, level, definition(secondRef.resourceId, 8)],
});
const one = population(1);
const grant = (field: string, memberVariantId: string, resource: ReturnType<typeof ref>, n: number) => ({
  effectiveFrom: DateTime.toEpochMillis(at) - 1000,
  grantId: uuid(1000 + n),
  revision: 1,
  state: 'GRANTED',
  target: {
    field,
    memberVariantId,
    resourceId: resource.resourceId,
    resourceType: resource.resourceType,
    scope: 'B2C_GUEST_DISCOVERY',
    tenantId,
  },
  use: 'DISPLAY',
});
const grantsFor = (rows: CatalogSearchMemberRows) => [
  ...rows.variants.map(({ variantId: id }, index) =>
    grant('VARIANT_IDENTITY', id, ref('commerce.catalog.variant', id), index),
  ),
  grant('PACKAGE_ROLE', variantId(0), optionRef, 200),
  grant('PACKAGE_ROLE', variantId(0), secondRef, 201),
];
const grants = grantsFor(one);
const fact = (role: string, resourceRef: ReturnType<typeof ref>, revision: number) =>
  Schema.decodeUnknownSync(CatalogSelectionBasisSchema)({ role, source: { resourceRef, revision } });
const observation = (
  selection: CatalogSelection,
  unitRevision: number,
  substitute: boolean,
  productRevision = 3,
): CatalogSelectionCurrentFacts => {
  const { packageOption, variantRef } = selection;
  const target = substitute ? variantRef : (packageOption?.optionRef ?? variantRef);
  return {
    assessedAt: instant,
    basis: [
      fact('PRODUCT', productRef, productRevision),
      fact('VARIANT', variantRef, 2),
      fact('PRODUCT_TYPE', typeRef, 1),
      { ...fact('VARIANT_AXIS', productRef, 2), axisAllowances: [] },
      fact('UNIT_RULE', unitRef, unitRevision),
      fact('UNIT_TARGET_DIVISIBILITY', target, packageOption === undefined ? 1 : 2),
      ...(packageOption === undefined
        ? []
        : [
            fact('PACKAGE_CONTENT', packageOption.optionRef, 7),
            fact(
              'PACKAGE_OPTION_ROLE',
              packageOption.optionRef,
              packageOption.optionRef.resourceId === optionRef.resourceId ? 4 : 8,
            ),
          ]),
    ],
    dependentFactsComplete: true,
    membership: Schema.decodeUnknownSync(CatalogSelectionMembershipSchema)({
      attestationId: 'catalog-owner-read',
      observedAt: instant,
      productRef,
      source: 'CATALOG_OWNER_CURRENT_READ',
      variant: { resourceRef: variantRef, revision: 2 },
    }),
    productLifecycle: active,
    purpose: 'PURCHASE_ACCEPTANCE',
    selection,
    source: 'CATALOG_OWNER_CURRENT_READ',
    status: 'OBSERVED',
    variantLifecycle: active,
  };
};

interface Script {
  readonly amount?: string;
  readonly changedUnit?: boolean;
  readonly emptyHeadRevision?: number;
  readonly fail?: 'STORAGE' | 'OWNER';
  readonly grants?: readonly object[];
  readonly headAbsent?: boolean;
  readonly headRevision?: number;
  readonly input?: CatalogSearchSelectionsRequest;
  readonly members?: CatalogSearchMemberRows;
  readonly packageCount?: number;
  readonly pricing?: 'exact' | 'rounded' | 'open' | 'role' | 'product';
  readonly releaseBoundary?: string | null;
  readonly releaseCurrent?: boolean;
  readonly releaseEpoch?: string;
  readonly secondHeadRevision?: number;
  readonly substitute?: boolean;
  readonly variantCount?: number;
}
const statements = catalogSearchMemberStatements(page);
const dialect = new PgDialect();
const role = 'ontos_runtime';
const row = <Value>(value: Value) => ({ row: value });
const fields = (...values: readonly unknown[]) => Object.fromEntries(values.map((value, index) => [index, value]));
const basisResponse = (script: Script, release: boolean) => {
  const boundary =
    release && script.releaseBoundary !== undefined ? script.releaseBoundary : expectedBasis.nextBoundary;
  return Effect.succeed([
    fields(
      expectedBasis.incarnation,
      expectedBasis.inventoryEpoch,
      boundary,
      release ? (script.releaseEpoch ?? expectedBasis.sourceEpoch) : expectedBasis.sourceEpoch,
      ...(release ? [script.releaseCurrent ?? true] : []),
    ),
  ]);
};
const fixture = (script: Script) => {
  const members = script.members ?? one;
  const input = script.input ?? request;
  const productIds = input.productRefs.map(({ resourceId }) => resourceId);
  const heads = productIds.toReversed().map((id) => ({
    packageCount: id === productId ? (script.packageCount ?? members.packages.length) : 0,
    productId: id,
    revision: id === productId ? (script.headRevision ?? 3) : (script.emptyHeadRevision ?? 11),
    variantCount: id === productId ? (script.variantCount ?? members.variants.length) : 0,
  }));
  const memberQueries = Object.values(statements).map((statement) =>
    dialect.sqlToQuery(statement).sql.replaceAll(/\$\d+/gu, '$'),
  );
  const reads: CatalogSelection[] = [];
  const prepared: CatalogQuantityHandoffRequest[] = [];
  const prepare = (preparation: CatalogQuantityHandoffRequest) => {
    prepared.push(preparation);
    const { amount, selection } = preparation;
    const { packageOption } = selection;
    const productRevision = script.pricing === 'product' ? 9 : 3;
    const current = observation(selection, 6, false, productRevision);
    if (current.status !== 'OBSERVED') {
      throw new Error('Expected observation');
    }
    const step =
      script.pricing === 'rounded' && packageOption?.optionRef.resourceId === secondRef.resourceId ? '3' : '1';
    const divisible = packageOption?.optionRef.resourceId !== optionRef.resourceId;
    const quantity = normalizePurchaseQuantity(
      {
        amount,
        divisible,
        targetId: (packageOption?.optionRef ?? selection.variantRef).resourceId,
        tenantId,
        unitId: unitRef.resourceId,
      },
      { revision: 6, rounding: 'UP', step, tenantId, unitId: unitRef.resourceId },
      'PREPARE',
    );
    return Effect.succeed(
      assembleCatalogQuantityHandoff({
        basis: {
          contentPath:
            packageOption === undefined
              ? []
              : [
                  {
                    amount: '10',
                    configurationKey: null,
                    lowerCount: null,
                    packageDefinitionId: packageOption.optionRef.resourceId,
                    revision: 7,
                    unitId: unitRef.resourceId,
                  },
                ],
          productRevision,
          unit: {
            divisible,
            id: unitRef.resourceId,
            rounding: 'UP',
            ruleRevision: 6,
            step,
            targetDivisibilityRevision: packageOption === undefined ? 1 : 2,
          },
          variantRevision: 2,
        },
        current: {
          ...current,
          basis: [
            ...current.basis.map((entry) =>
              entry.role === 'PACKAGE_OPTION_ROLE' && script.pricing === 'role'
                ? fact(entry.role, entry.source.resourceRef, 9)
                : entry,
            ),
            fact('CATEGORY', ref('commerce.catalog.product-category', uuid(24)), 1),
          ],
          purpose: preparation.purpose,
          validUntil: script.pricing === 'open' ? undefined : '2026-12-10T09:01:00.000Z',
        },
        quantity,
        selection,
      }),
    );
  };
  const releases: (readonly unknown[])[] = [];
  const owned: string[] = [];
  let headReads = 0;
  const execute = (text: string, params: readonly unknown[]) => {
    if (text.includes("set_config('ontos.tenant_id'")) {
      return Effect.succeed([{ legal_entity_id: '', role, tenant_id: tenantId }]);
    }
    if (!text.includes('"catalog"') && !text.includes('clock_timestamp')) {
      return Effect.succeed(text.includes('current_user') ? [{ role }] : []);
    }
    owned.push(text);
    if (script.fail === 'STORAGE') {
      return Effect.fail(new SqlError({ reason: new UnknownError({ cause: 'offline' }) }));
    }
    if (text.includes('search_source_basis')) {
      const release = text.includes('release_clock');
      if (release) {
        releases.push(params);
      }
      return basisResponse(script, release);
    }
    if (text.includes('clock_timestamp')) {
      return Effect.succeed([row(instant)]);
    }
    expect(params).toContain(tenantId);
    expect(params).toContainEqual(productIds);
    // Heads, members and grants are read together, each by its own query of the one statement.
    expect(text).toContain('to_jsonb(grant_head)');
    expect(params).toContain(instant);
    const numbered = text.replaceAll(/\$\d+/gu, '$');
    expect(memberQueries.filter((query) => !numbered.includes(query))).toStrictEqual([]);
    headReads += 1;
    const revised = headReads === 2 ? script.secondHeadRevision : undefined;
    const answered = revised === undefined ? heads : heads.map((head) => ({ ...head, revision: revised }));
    return Effect.succeed([
      fields({
        ...members,
        grants: (script.grants ?? grantsFor(members)).map(row),
        heads: script.headAbsent === true ? [] : answered,
      }),
    ]);
  };
  const layer = scriptedPgClientLayer(Effect.succeed(testSqlConnection(execute))).pipe(
    Layer.provideMerge(Reactivity.layer),
  );
  const owner = catalogSelectionEvidenceFromCurrentReader({
    read: ({ selection }) => {
      reads.push(selection);
      if (script.fail === 'OWNER') {
        return Effect.fail(
          new CatalogPersistenceUnavailable({ code: 'catalog_persistence_unavailable', reason: 'unavailable' }),
        );
      }
      return Effect.succeed(
        observation(selection, script.changedUnit === true && reads.length > 3 ? 9 : 6, script.substitute ?? false),
      );
    },
  });
  return { headReads: () => headReads, input, layer, members, owned, owner, prepare, prepared, reads, releases };
};
const read = (script: Script = {}) => {
  const { input, layer, members, owned, owner, prepare, prepared, reads, releases } = fixture(script);
  const loads: (readonly CatalogSelection[])[] = [];
  const load = (selections: readonly CatalogSelection[]) => {
    loads.push(selections);
    return Effect.succeed({ prepare });
  };
  return Effect.gen(function* run() {
    const databaseContext = yield* Layer.build(Layer.mergeAll(layer, NodeCrypto.layer));
    const db = yield* makeWithDefaults().pipe(Effect.provideContext(databaseContext));
    const result = yield* db
      .transaction((transaction) =>
        installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(
          Effect.flatMap((executor) =>
            members === empty && script.pricing === undefined
              ? readCatalogSearchSelections(executor, scope, input)
              : readCatalogSearchSelectionsWith(
                  executor,
                  input,
                  owner,
                  script.pricing === undefined ? undefined : { amount: script.amount ?? '2', load },
                ),
          ),
        ),
      )
      .pipe(Effect.provideContext(databaseContext));
    return { loads, owned, prepared, reads, releases, result };
  }).pipe(Effect.scoped);
};

it.effect('prepares every plain Variant and both uncoded alternatives beyond 50, never the packaging level', () =>
  Effect.gen(function* allChoices() {
    const { reads, releases, result } = yield* read({ members: population(51) });
    expect(result.kind).toBe('verified');
    if (result.kind !== 'verified') {
      return;
    }
    const choices = result.products[0]?.selections;
    expect(choices).toHaveLength(53);
    expect(reads).toHaveLength(106);
    const variantRef = ref('commerce.catalog.variant', variantId(0));
    expect(choices?.[0]).toStrictEqual({
      quantityBasis: { targetDivisibilityRevision: 1, targetRef: variantRef, unitRef, unitRuleRevision: 6 },
      selection: { productRef, variantRef },
      variantRevision: 2,
    });
    expect(choices?.[1]).toStrictEqual({
      packageRoleRevision: 4,
      quantityBasis: { targetDivisibilityRevision: 2, targetRef: optionRef, unitRef, unitRuleRevision: 6 },
      selection: {
        packageOption: { contentRevision: { resourceRef: optionRef, revision: 7 }, optionRef },
        productRef,
        variantRef,
      },
      variantRevision: 2,
    });
    expect(choices?.[2]).toMatchObject({ packageRoleRevision: 8, quantityBasis: { targetRef: secondRef } });
    expect(choices?.at(-1)?.selection.variantRef.resourceId).toBe(variantId(50));
    expect(reads.some(({ packageOption }) => packageOption?.optionRef.resourceId === packaging.resourceId)).toBe(false);
    expect(releases).toHaveLength(1);
    expect(releases[0]).toContainEqual(choices?.map(({ quantityBasis }) => quantityBasis.targetRef.resourceId));
    expect(releases[0]).toContainEqual(choices?.map(({ quantityBasis }) => quantityBasis.targetDivisibilityRevision));
    // The live PostgreSQL driver cannot infer an element type from an all-null array.
    expect(releases[0]).not.toContainEqual(choices?.map(() => null));
  }),
);

it.effect('keeps an entire authorized page in request order, including empty Products', () =>
  Effect.gen(function* wholePage() {
    const productRefs = [
      ...Array.from({ length: 29 }, (_, index) => ({ ...productRef, resourceId: uuid(20 + index) })),
      productRef,
    ];
    const { result } = yield* read({ input: { expectedBasis, productRefs } });
    expect(result.kind).toBe('verified');
    if (result.kind === 'verified') {
      expect(result.products.map((product) => product.productRef)).toStrictEqual(productRefs);
      expect(result.products.slice(0, 29).every(({ selections }) => selections.length === 0)).toBe(true);
      expect(result.products[29]?.selections).toHaveLength(3);
    }
  }),
);

it.effect('only a verified active Product with no members is verified empty', () =>
  Effect.gen(function* emptyRoster() {
    const { result } = yield* read({ grants: [], members: empty });
    expect(result).toStrictEqual({
      basis: expectedBasis,
      kind: 'verified',
      products: [{ productRef, productRevision: 3, selections: [] }],
    });
    const absent = yield* read({ grants: [], headAbsent: true, members: empty });
    expect(absent.result).toStrictEqual({ kind: 'incomplete' });
    const missing = yield* read({ grants: [], members: empty, variantCount: 1 });
    expect(missing.result).toStrictEqual({ kind: 'incomplete' });
  }),
);

for (const [name, input] of [
  ['another Tenant', { ...request, productRefs: [{ ...productRef, tenantId: uuid(11) }] }],
  ['another Tenant basis', { ...request, expectedBasis: { ...expectedBasis, tenantId: uuid(11) } }],
  ['duplicate Products', { ...request, productRefs: [productRef, productRef] }],
  [
    'more than 30 Products',
    {
      ...request,
      productRefs: Array.from({ length: 31 }, (_, index) => ({ ...productRef, resourceId: uuid(index + 50) })),
    },
  ],
] as const) {
  it.effect(`rejects ${name} without querying`, () =>
    Effect.gen(function* invalidScope() {
      const { owned, result } = yield* read({ input });
      expect(result).toStrictEqual({ kind: 'incomplete' });
      expect(owned).toHaveLength(0);
    }).pipe(withStandInDatabaseClock),
  );
}

for (const [name, script] of [
  ['undisclosed Variant', { grants: grants.slice(1) }],
  ['undisclosed option', { grants: grants.slice(0, -1) }],
  [
    'another member’s option grant',
    {
      grants: grants.map((entry) =>
        entry.target.field === 'PACKAGE_ROLE'
          ? { ...entry, target: { ...entry.target, memberVariantId: variantId(1) } }
          : entry,
      ),
    },
  ],
  ['only MATCH', { grants: grants.map((entry) => ({ ...entry, use: 'MATCH' })) }],
  ['revoked authority', { grants: grants.map((entry) => ({ ...entry, state: 'REVOKED' })) }],
  ['expired authority', { grants: grants.map((entry) => ({ ...entry, effectiveTo: DateTime.toEpochMillis(at) })) }],
  ['duplicate Variant', { grants, members: { ...one, variants: [...one.variants, ...one.variants] } }],
  ['duplicate Package', { members: { ...one, packages: [...one.packages, option] } }],
  ['unproved option', { members: { ...one, packages: [{ ...option, roleRevision: null }] } }],
  ['missing packages', { packageCount: 10 }],
  ['foreign member', { members: { ...one, variants: one.variants.map((item) => ({ ...item, tenantId: uuid(12) })) } }],
] as const) {
  it.effect(`does not silently shrink a roster with ${name}`, () =>
    Effect.gen(function* incompleteRoster() {
      const { reads, result } = yield* read(script);
      expect(result).toStrictEqual({ kind: 'incomplete' });
      expect(reads).toHaveLength(0);
    }).pipe(withStandInDatabaseClock),
  );
}

for (const [name, script] of [
  [
    'another Variant revision',
    { members: { ...one, variants: one.variants.map((item) => ({ ...item, revision: 3 })) } },
  ],
  [
    'another content revision',
    { members: { ...one, packages: [{ ...option, currentRevision: 8, revision: 8, roleContentRevision: 8 }] } },
  ],
  ['changed quantity during assessment', { changedUnit: true }],
  ['substituted Variant instead of the Option target', { substitute: true }],
  ['changed population', { releaseEpoch: '22' }],
  ['crossed effective edge', { releaseBoundary: null }],
  ['changed non-indexed purchase sources', { releaseCurrent: false }],
] as const) {
  it.effect(`withholds every choice on ${name}`, () =>
    Effect.gen(function* changed() {
      const { reads, result } = yield* read(script);
      expect(reads.length).toBeGreaterThan(0);
      expect(result).toStrictEqual({ kind: 'incomplete' });
    }).pipe(withStandInDatabaseClock),
  );
}

for (const fail of ['STORAGE', 'OWNER'] as const) {
  it.effect(`preserves ${fail} unavailability`, () =>
    Effect.gen(function* outage() {
      const { result } = yield* read({ fail });
      expect(result).toStrictEqual({ kind: 'unavailable' });
    }).pipe(withStandInDatabaseClock),
  );
}

it.effect('prepares exact Pricing handoffs including uncoded options before one shared release', () =>
  Effect.gen(function* pricing() {
    const { loads, prepared, releases, result } = yield* read({ pricing: 'exact' });
    expect(loads).toStrictEqual([prepared.map(({ selection }) => selection)]);
    expect(
      prepared.map(({ amount, purpose, selection }) => [purpose, amount, selection.packageOption?.optionRef]),
    ).toStrictEqual([
      ['PRICING', '2', undefined],
      ['PRICING', '2', optionRef],
      ['PRICING', '2', secondRef],
    ]);
    expect(result).toMatchObject({
      basis: expectedBasis,
      handoffs: [{ status: 'READY' }, { status: 'READY' }, { status: 'READY' }],
      kind: 'verified',
    });
    expect(releases).toHaveLength(1);
    expect(releases[0]).toContainEqual([true, false, true]);
    expect(releases[0]).toContain('2026-12-10T09:01:00.000Z');
    expect((yield* read({ pricing: 'exact', releaseCurrent: false })).result).toStrictEqual({ kind: 'incomplete' });
  }),
);
it.effect('withholds the entire Pricing page on rounding, missing expiry, role drift or excess targets', () =>
  Effect.gen(function* withheld() {
    for (const pricing of ['rounded', 'open', 'role'] as const) {
      const { prepared, releases, result } = yield* read({ pricing });
      expect(prepared).toHaveLength(pricing === 'rounded' ? 3 : 2);
      expect(releases).toHaveLength(0);
      expect(result).toStrictEqual({ kind: 'incomplete' });
    }
    const overflow = yield* read({ members: population(29), pricing: 'exact' });
    expect(overflow.loads).toHaveLength(0);
    expect(overflow.prepared).toHaveLength(0);
    expect(overflow.reads).toHaveLength(0);
    expect(overflow.result).toStrictEqual({ kind: 'incomplete' });
  }),
);

it.effect('accepts equivalent decimal spellings but never rounds a positive excess or admits zero', () =>
  Effect.gen(function* decimalAmounts() {
    const exact = yield* read({ amount: '2.00', pricing: 'exact' });
    expect(exact.result).toMatchObject({
      handoffs: Array.from({ length: 3 }, () => ({ quantity: { changed: false, requested: '2', resulting: '2' } })),
      kind: 'verified',
    });
    const excess = yield* read({ amount: '2.00000000000000000001', pricing: 'exact' });
    expect(excess.result).toStrictEqual({ kind: 'incomplete' });
    expect(excess.prepared).toHaveLength(1);
    const zero = yield* read({ amount: '0.00', pricing: 'exact' });
    expect(zero.result).toStrictEqual({ kind: 'incomplete' });
    expect(zero.prepared).toHaveLength(0);
  }),
);

it.effect('releases the independently pinned Product revision even without Pricing targets', () =>
  Effect.gen(function* zeroChoices() {
    const { prepared, releases, result } = yield* read({
      grants: [],
      headRevision: 17,
      members: empty,
      pricing: 'exact',
    });
    expect(prepared).toHaveLength(0);
    expect(releases).toHaveLength(1);
    expect(result).toStrictEqual({
      basis: expectedBasis,
      handoffs: [],
      kind: 'verified',
      products: [{ productRef, productRevision: 17, selections: [] }],
    });
    const invalid = yield* read({ amount: '0', grants: [], members: empty, pricing: 'exact' });
    expect(invalid.result).toStrictEqual({ kind: 'incomplete' });
    expect(invalid.releases).toHaveLength(0);
  }),
);

it.effect(
  'rejects a substituted Product revision in either purchase evidence or a Pricing handoff before release',
  () =>
    Effect.gen(function* substitutedProduct() {
      const purchase = yield* read({ headRevision: 9 });
      expect(purchase.reads.length).toBeGreaterThan(0);
      expect(purchase.result).toStrictEqual({ kind: 'incomplete' });
      expect(purchase.releases).toHaveLength(0);
      const pricing = yield* read({ pricing: 'product' });
      expect(pricing.prepared).toHaveLength(1);
      expect(pricing.result).toStrictEqual({ kind: 'incomplete' });
      expect(pricing.releases).toHaveLength(0);
    }),
);

it.effect('matches an independent selection read and rejects a different head for an empty Product', () =>
  Effect.gen(function* independentRoster() {
    const emptyRef = { ...productRef, resourceId: uuid(20) };
    const input = { expectedBasis, productRefs: [emptyRef, productRef] };
    const { result } = yield* read({ input });
    const priced = yield* Schema.decodeUnknownEffect(CatalogSearchPricingResponseSchema)(
      (yield* read({ input, pricing: 'exact' })).result,
    );
    if (result.kind !== 'verified') {
      throw new Error('Expected independent roster');
    }
    expect(result.products.map(({ productRevision }) => productRevision)).toStrictEqual([11, 3]);
    const pricingRequest = { ...input, amount: '2' };
    expect(catalogSearchPricingMatchesRequest(pricingRequest, priced, result.products)).toBe(true);
    const changed = yield* read({ emptyHeadRevision: 12, input });
    if (changed.result.kind !== 'verified') {
      throw new Error('Expected changed roster');
    }
    expect(catalogSearchPricingMatchesRequest(pricingRequest, priced, changed.result.products)).toBe(false);
  }),
);

const retail = (script: Script) => {
  const { headReads, input, layer, releases } = fixture(script);
  return Effect.gen(function* paired() {
    const databaseContext = yield* Layer.build(Layer.mergeAll(layer, NodeCrypto.layer));
    const db = yield* makeWithDefaults().pipe(Effect.provideContext(databaseContext));
    const pricingRequest = yield* Schema.decodeUnknownEffect(CatalogSearchPricingRequestSchema)({
      ...input,
      amount: '2.00',
    });
    const result = yield* db
      .transaction((transaction) =>
        installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(
          Effect.flatMap((executor) => readCatalogRetailSearchPricing(executor, scope, pricingRequest)),
        ),
      )
      .pipe(Effect.provideContext(databaseContext));
    return { headReads: headReads(), releases: releases.length, result };
  }).pipe(Effect.scoped);
};

it.effect('pairs two independently released empty rosters only at the same Product revision', () =>
  Effect.gen(function* pairedEmpty() {
    const script = { grants: [], headRevision: 17, members: empty };
    const selections = {
      basis: expectedBasis,
      kind: 'verified',
      products: [{ productRef, productRevision: 17, selections: [] }],
    };
    expect(yield* retail(script)).toStrictEqual({
      headReads: 2,
      releases: 2,
      result: { kind: 'verified', pricing: { ...selections, handoffs: [] }, selections },
    });
    expect(yield* retail({ ...script, secondHeadRevision: 18 })).toStrictEqual({
      headReads: 2,
      releases: 2,
      result: { kind: 'unavailable' },
    });
  }).pipe(withStandInDatabaseClock),
);

/** The retail search pricing read over the real selections reader and this fixture's owner; no price may be read. */
const retailFromRoster = ({ layer, owner }: ReturnType<typeof fixture>) => {
  const readRetail = (executor: Parameters<typeof readCatalogSearchSelectionsWith>[0]) =>
    readCatalogRetailSearchPricingWith(
      { ...request, amount: '2' },
      {
        pricing: () => Effect.die('No price is read for a roster past one batch'),
        selections: (input, diagnostic) =>
          readCatalogSearchSelectionsWith(executor, input, owner, undefined, diagnostic),
      },
    );
  return Effect.gen(function* rosterOnly() {
    const databaseContext = yield* Layer.build(Layer.mergeAll(layer, NodeCrypto.layer));
    const db = yield* makeWithDefaults().pipe(Effect.provideContext(databaseContext));
    return yield* db
      .transaction((transaction) =>
        installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(
          Effect.flatMap(readRetail),
        ),
      )
      .pipe(Effect.provideContext(databaseContext));
  }).pipe(Effect.scoped);
};

it.effect('reports one closed reason per withheld Retail roster', () =>
  Effect.gen(function* diagnostics() {
    const messages: unknown[] = [];
    const logger = Logger.make(({ message }) => messages.push(message));
    for (const script of [{ fail: 'STORAGE' }, { fail: 'OWNER' }, { grants: [] }, { releaseCurrent: false }] as const) {
      expect(
        yield* retailFromRoster(fixture(script)).pipe(Effect.provideService(Logger.CurrentLoggers, new Set([logger]))),
      ).toEqual({ kind: 'unavailable' });
    }
    expect(messages).toStrictEqual(
      ['database', 'dependency', 'grant', 'sources-currentness'].map((reason) => [
        'Catalog retail search pricing withheld',
        { reason, stage: 'selections' },
      ]),
    );
  }).pipe(withStandInDatabaseClock),
);

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('prices 30 Retail targets and answers 31 as too many to price, before any price is read', () =>
    Effect.gen(function* overflow() {
      yield* TestClock.setTime(DateTime.toEpochMillis(at));
      const members = population(28);
      const accepted = yield* read({ members });
      const priced = yield* read({ members, pricing: 'exact' });
      const paired = yield* readCatalogRetailSearchPricingWith(
        { ...request, amount: '2' },
        {
          pricing: () => Effect.succeed(Schema.decodeUnknownSync(CatalogSearchPricingResponseSchema)(priced.result)),
          selections: () =>
            Effect.succeed(Schema.decodeUnknownSync(CatalogSearchSelectionsResponseSchema)(accepted.result)),
        },
      );
      expect(paired.kind).toBe('verified');
      if (paired.kind === 'verified') {
        expect(paired.selections.products[0]?.selections).toHaveLength(30);
        expect(paired.pricing.handoffs).toHaveLength(30);
      }
      // The roster is read in full, as for any Product the customer may see: 31 selections are a fact about the question.
      const excess = yield* read({ members: population(29) });
      expect(excess.result.kind).toBe('verified');
      if (excess.result.kind === 'verified') {
        expect(excess.result.products[0]?.selections).toHaveLength(31);
      }
      // One priced batch holds 30, so the retail read answers too many from that verified roster and never reads a
      // price: a retry cannot price it, unlike an outage.
      const oversized = fixture({ members: population(29) });
      const answer = yield* retailFromRoster(oversized);
      expect(answer).toStrictEqual({ kind: 'too_many' });
      // One roster read: one head read, one release, and the owner's two reads of each of the 31 selections.
      expect([oversized.headReads(), oversized.releases.length, oversized.reads.length]).toStrictEqual([1, 1, 62]);
    }).pipe(withStandInDatabaseClock),
  );
});

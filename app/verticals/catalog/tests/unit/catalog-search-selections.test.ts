import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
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
import { DateTime, Effect, Layer, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { SqlError, UnknownError } from 'effect/sql/SqlError';
import { expect, it } from 'effect-rstest';

import { assembleCatalogQuantityHandoff } from '../../shared/domain/catalog-quantity-handoff.ts';
import type { CatalogQuantityHandoffRequest } from '../../src/persistence/catalog-quantity-handoff.ts';
import type { CatalogSelectionCurrentFacts } from '../../shared/domain/catalog-selection-assessment.ts';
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
): CatalogSelectionCurrentFacts => {
  const { packageOption, variantRef } = selection;
  const target = substitute ? variantRef : (packageOption?.optionRef ?? variantRef);
  return {
    assessedAt: instant,
    basis: [
      fact('PRODUCT', productRef, 3),
      fact('VARIANT', variantRef, 2),
      fact('PRODUCT_TYPE', typeRef, 1),
      fact('VARIANT_AXIS', productRef, 2),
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
  readonly changedUnit?: boolean;
  readonly fail?: 'STORAGE' | 'OWNER';
  readonly grants?: readonly object[];
  readonly headAbsent?: boolean;
  readonly input?: CatalogSearchSelectionsRequest;
  readonly members?: CatalogSearchMemberRows;
  readonly packageCount?: number;
  readonly pricing?: 'exact' | 'rounded' | 'open' | 'role';
  readonly releaseBoundary?: string | null;
  readonly releaseCurrent?: boolean;
  readonly releaseEpoch?: string;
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
const read = (script: Script = {}) => {
  const members = script.members ?? one;
  const input = script.input ?? request;
  const productIds = input.productRefs.map(({ resourceId }) => resourceId);
  const heads = productIds.toReversed().map((id) =>
    row({
      packageCount: id === productId ? (script.packageCount ?? members.packages.length) : 0,
      productId: id,
      revision: 3,
      variantCount: id === productId ? (script.variantCount ?? members.variants.length) : 0,
    }),
  );
  const families = (['allowances', 'axes', 'axisHeads', 'localized', 'packages', 'values', 'variants'] as const).map(
    (key) => ({ sql: dialect.sqlToQuery(statements[key]).sql, values: members[key] }),
  );
  const reads: CatalogSelection[] = [];
  const prepared: CatalogQuantityHandoffRequest[] = [];
  const prepare = (preparation: CatalogQuantityHandoffRequest) => {
    prepared.push(preparation);
    const { amount, selection } = preparation;
    const { packageOption } = selection;
    const current = observation(selection, 6, false);
    if (current.status !== 'OBSERVED') {
      throw new Error('Expected observation');
    }
    const changed = script.pricing === 'rounded' && packageOption !== undefined;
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
          productRevision: 3,
          unit: {
            divisible: packageOption?.optionRef.resourceId !== optionRef.resourceId,
            id: unitRef.resourceId,
            rounding: 'UP',
            ruleRevision: 6,
            step: '1',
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
        quantity: {
          changed,
          notice: changed ? 'ROUNDED' : null,
          requested: amount,
          resulting: changed ? '3' : amount,
          rounding: 'UP',
          status: 'VALID',
          step: '1',
          targetId: (packageOption?.optionRef ?? selection.variantRef).resourceId,
          tenantId,
          unitId: unitRef.resourceId,
          unitRuleRevision: 6,
        },
        selection,
      }),
    );
  };
  const releases: (readonly unknown[])[] = [];
  const owned: string[] = [];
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
    if (text.includes('to_jsonb(head)')) {
      return Effect.succeed(script.headAbsent === true ? [] : heads);
    }
    if (text.includes('to_jsonb(grant_head)')) {
      expect(params).toContain(instant);
      return Effect.succeed((script.grants ?? grantsFor(members)).map(row));
    }
    const family = families.find((entry) => text.includes(entry.sql));
    expect(family, text).toBeDefined();
    return Effect.succeed(family?.values.map(row) ?? []);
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
  return Effect.gen(function* run() {
    const db = yield* makeWithDefaults();
    const result = yield* db.transaction((transaction) =>
      installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.flatMap((executor) =>
          members === empty
            ? readCatalogSearchSelections(executor, scope, input)
            : readCatalogSearchSelectionsWith(
                executor,
                input,
                owner,
                script.pricing === undefined ? undefined : { amount: '2', owner: { prepare } },
              ),
        ),
      ),
    );
    return { owned, prepared, reads, releases, result };
  }).pipe(Effect.provide(layer), Effect.provide(NodeCrypto.layer));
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
    expect(result).toStrictEqual({ kind: 'verified', products: [{ productRef, selections: [] }] });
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
    }),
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
    }),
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
    }),
  );
}

for (const fail of ['STORAGE', 'OWNER'] as const) {
  it.effect(`preserves ${fail} unavailability`, () =>
    Effect.gen(function* outage() {
      const { result } = yield* read({ fail });
      expect(result).toStrictEqual({ kind: 'unavailable' });
    }),
  );
}

it.effect('prepares exact Pricing handoffs including uncoded options before one shared release', () =>
  Effect.gen(function* pricing() {
    const { prepared, releases, result } = yield* read({ pricing: 'exact' });
    expect(
      prepared.map(({ amount, purpose, selection }) => [purpose, amount, selection.packageOption?.optionRef]),
    ).toStrictEqual([
      ['PRICING', '2', undefined],
      ['PRICING', '2', optionRef],
      ['PRICING', '2', secondRef],
    ]);
    expect(result).toMatchObject({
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
      expect(prepared).toHaveLength(2);
      expect(releases).toHaveLength(0);
      expect(result).toStrictEqual({ kind: 'incomplete' });
    }
    const overflow = yield* read({ members: population(29), pricing: 'exact' });
    expect(overflow.prepared).toHaveLength(0);
    expect(overflow.reads).toHaveLength(0);
    expect(overflow.result).toStrictEqual({ kind: 'incomplete' });
  }),
);

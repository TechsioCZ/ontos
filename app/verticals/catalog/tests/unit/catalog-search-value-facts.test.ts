import { PgDialect } from 'drizzle-orm/pg-core';
import { DateTime, Effect, Schema } from 'effect';
import { describe, expect, it, rs } from 'effect-rstest';

import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';

import {
  assembleCatalogSearchValues,
  catalogSearchValueStatements,
  CatalogSearchValueFactsUnavailable,
} from '../../src/persistence/catalog-search-value-facts.ts';
import type { CatalogSearchValueRows } from '../../src/persistence/catalog-search-value-facts.ts';
import { readDiscoveryPublicProfile } from '../../src/persistence/discovery-field-authority.ts';

const tenantId = 'c0a80101-0000-4000-8000-000000000001';
const productId = 'c0a80101-0000-4000-8000-000000000002';
const attributeDefinitionId = 'c0a80101-0000-4000-8000-000000000003';
const typeId = 'c0a80101-0000-4000-8000-000000000004';
const firstVariant = 'c0a80101-0000-4000-8000-000000000005';
const secondVariant = 'c0a80101-0000-4000-8000-000000000006';
const effectiveFrom = '2026-12-01T00:00:00.000Z';
const asOf = DateTime.makeUnsafe('2026-12-02T00:00:00.000Z');
const page = { asOf, locale: 'cs', productIds: [productId], tenantId };
const rule = {
  allowsNone: 0,
  allowsNotApplicable: 0,
  allowsUnknown: 1,
  applicabilityRemoved: false,
  applicabilityVerified: true,
  attributeDefinitionId,
  canonicalUnit: 'cm',
  controlledKind: null,
  decimalPlaces: 2,
  definitionEligible: true,
  definitionRevision: 1,
  effectiveFrom,
  levels: ['PRODUCT', 'VARIANT'],
  maximumValue: '1000',
  meaning: 'Width across the longest face',
  measuredQuantity: 'length',
  minimumValue: '0',
  multiplicity: 'SINGLE',
  name: 'Width',
  productId,
  productRule: 'OPTIONAL',
  tenantId,
  typeEligible: true,
  typeId,
  typeRevision: 1,
  typeRevisionId: 'c0a80101-0000-4000-8000-000000000007',
  valueKind: 'MEASUREMENT',
  variantRule: 'OPTIONAL',
  verifiedDefinitionRevision: 1,
};
const specialValue = { kind: 'SPECIAL', state: 'UNKNOWN' };
const snapshot = {
  attributeDefinitionRevision: 1,
  classification: null,
  productTypeId: typeId,
  productTypeRevision: 1,
  sourceProductValueRevision: null,
  values: [specialValue],
};
const productSet: CatalogSearchValueRows['sets'][number] = {
  amount: null,
  attributeDefinitionId,
  controlledEligible: null,
  controlledId: null,
  controlledKind: null,
  controlledRevision: null,
  kind: specialValue.kind,
  ordinal: 0,
  productId,
  revision: 1,
  revisionState: 'SET',
  setId: 'c0a80101-0000-4000-8000-000000000008',
  snapshot,
  snapshotAmount: null,
  special: specialValue.state,
  state: 'SET',
  tenantId,
  text: null,
  unit: null,
  variantId: null,
};
const classification = {
  evidenceRefs: ['catalog-review-1'],
  kind: 'NON_MATERIAL',
  reason: 'Correct the recorded Variant width',
};
const removal = {
  ...productSet,
  kind: null,
  ordinal: null,
  revision: 2,
  revisionState: 'REMOVED',
  setId: 'c0a80101-0000-4000-8000-000000000009',
  snapshot: { ...snapshot, classification, sourceProductValueRevision: 1, values: [] },
  special: null,
  state: 'REMOVED',
  variantId: firstVariant,
};
const rows: CatalogSearchValueRows = {
  conversions: [],
  rules: [rule],
  sets: [productSet, removal],
  standardConversions: [],
  units: [],
  unitSymbols: [],
  variants: [firstVariant, secondVariant].map((variantId) => ({ productId, tenantId, variantId })),
};
const grant = {
  effectiveFrom: DateTime.makeUnsafe(effectiveFrom),
  grantId: 'c0a80101-0000-4000-8000-00000000000a',
  revision: 1,
  state: 'GRANTED',
  target: {
    attributeDefinitionId,
    field: 'ATTRIBUTE_VALUE',
    resourceId: productId,
    resourceType: 'commerce.catalog.product',
    scope: 'B2C_GUEST_DISCOVERY',
    tenantId,
  },
  use: 'FACET',
} as const;
const variantGrant = (variantId: string, state: 'GRANTED' | 'REVOKED' = 'GRANTED') =>
  ({
    ...grant,
    grantId: variantId,
    state,
    target: {
      ...grant.target,
      memberVariantId: variantId,
      resourceId: variantId,
      resourceType: 'commerce.catalog.variant',
    },
  }) as const;
const pin: CatalogSearchBasis = {
  incarnation: 'c0ffee00-0000-4000-8000-000000000007',
  inventoryEpoch: '9',
  locale: 'cs',
  schemaVersion: '1',
  sourceEpoch: '41',
  tenantId,
};
const profile = readDiscoveryPublicProfile(
  { grants: [grant, variantGrant(firstVariant), variantGrant(secondVariant)], labels: [], tenantId },
  pin,
  asOf,
);

it.effect('inherits a Product special state on each Variant, including after override removal', () =>
  Effect.gen(function* inheritedValues() {
    const authority = yield* profile;
    const facts = yield* assembleCatalogSearchValues(page, rows, authority);
    expect(facts.productValues.get(productId)).toMatchObject([
      { sourceLevel: 'PRODUCT', sourceRevision: 1, uses: ['FACET'], value: specialValue },
    ]);
    expect(facts.variantValues.get(firstVariant)).toEqual(facts.productValues.get(productId));
    expect(facts.variantValues.get(secondVariant)).toEqual(facts.productValues.get(productId));
    const absent = yield* assembleCatalogSearchValues(page, { ...rows, sets: [removal] }, authority);
    expect(absent.productValues.size).toBe(0);
    expect(absent.variantValues.size).toBe(0);
  }),
);

const unit = {
  attributeDefinitionId,
  dimension: 'length',
  effectiveFrom,
  effectiveTo: null,
  eligible: true,
  evidenceRefs: [],
  meaning: 'Centimetre',
  productId,
  revision: 1,
  tenantId,
  unitId: 'c0a80101-0000-4000-8000-00000000000b',
  unitRevision: 2,
  unitSymbol: 'cm',
  verifiedBindingRevision: 1,
};

it.effect('does not publish ungranted definitions or infer units from the stored symbol', () =>
  Effect.gen(function* missingAuthority() {
    const withoutGrant = yield* readDiscoveryPublicProfile({ grants: [], labels: [], tenantId }, pin, asOf);
    const denied = yield* assembleCatalogSearchValues(page, rows, withoutGrant);
    expect(denied.productValues.size).toBe(0);
    expect(denied.variantValues.size).toBe(0);
    const value = { amount: 12.5, kind: 'MEASUREMENT', unit: 'cm' };
    const measured = {
      ...productSet,
      amount: '12.50',
      kind: value.kind,
      snapshot: { ...snapshot, values: [value] },
      snapshotAmount: String(value.amount),
      special: null,
      unit: value.unit,
    };
    const authority = yield* profile;
    const unbound = yield* assembleCatalogSearchValues(page, { ...rows, sets: [measured] }, authority);
    expect(unbound.productValues.size).toBe(0);
    expect(unbound.variantValues.size).toBe(0);
    const measure = (minimumValue: string | null, maximumValue: string | null) =>
      assembleCatalogSearchValues(
        page,
        {
          ...rows,
          rules: [{ ...rule, maximumValue, minimumValue }],
          sets: [measured],
          units: [unit],
        },
        authority,
      );
    const bounds = [
      [null, '13'],
      ['12', null],
      [null, null],
    ] as const;
    yield* Effect.forEach(
      bounds,
      ([lower, upper]) =>
        measure(lower, upper).pipe(
          Effect.tap((bound) =>
            Effect.sync(() => {
              expect(bound.productValues.get(productId)).toMatchObject([
                { value: { amount: '12.50', kind: 'MEASUREMENT', unit: { revision: 2 } } },
              ]);
            }),
          ),
        ),
      { concurrency: 1 },
    );
    const invalid = yield* measure(null, '12');
    expect(invalid.productValues.size).toBe(0);
    expect(invalid.variantValues.size).toBe(0);
  }),
);

it('uses the same statements and parameter counts for empty, single and multi-Product pages', () => {
  const dialect = new PgDialect();
  const render = (productIds: readonly string[]) =>
    Object.values(catalogSearchValueStatements({ ...page, productIds })).map((query) => dialect.sqlToQuery(query));
  const single = render([productId]);
  const statements = catalogSearchValueStatements(page);
  const conversionsSql = dialect.sqlToQuery(statements.conversions).sql;
  const { params: symbolParams, sql: unitSymbolsSql } = dialect.sqlToQuery(statements.unitSymbols);
  const standardSql = dialect.sqlToQuery(statements.standardConversions).sql;
  // Every family but the Tenant's Unit revisions, its BOUND bindings and Catalog's standard symbol
  // facts is bounded by the page's Products; those three are one fixed statement each.
  const tenantWide = new Set([conversionsSql, unitSymbolsSql, standardSql]);
  expect(single.filter(({ sql }) => !tenantWide.has(sql)).length).toBe(single.length - 3);
  expect(single.every(({ sql }) => tenantWide.has(sql) || /unnest[\s\S]*cross join lateral/iu.test(sql))).toBe(true);
  // The Current revision is the latest one started at the instant, still active and not ended.
  expect(conversionsSql.replaceAll(/\s+/gu, ' ')).toMatch(
    /later\.revision > u\.revision and later\.effective_from <= \$\d+::timestamptz/u,
  );
  const boundState = /r\.state = \$(?<state>\d+)/u.exec(unitSymbolsSql)?.groups?.['state'];
  expect(symbolParams[Number(boundState) - 1]).toBe('BOUND');
  expect(unitSymbolsSql).toContain('d.measured_quantity as "measuredQuantity"');
  expect(standardSql).toContain('"catalog"."standard_symbol_conversions"');
  const rulesSql = dialect.sqlToQuery(statements.rules).sql;
  expect(rulesSql).toContain('dr.revision as "verifiedDefinitionRevision"');
  expect(rulesSql.replaceAll(/\s+/gu, ' ')).toContain(
    `left join "catalog"."attribute_definition_revisions" dr on (dr.tenant_id, dr.attribute_definition_id, dr.revision) =
      (d.tenant_id, d.attribute_definition_id, d.current_revision)
      and (to_jsonb(dr) - array['attribute_definition_revision_id','revision','reason','effective_at','evidence_refs',
        'action_invocation_id','acting_principal_id','recorded_at']) =
      (to_jsonb(d) - array['current_revision','created_by_action_invocation_id','created_by_principal_id','created_at','updated_at'])
      left join`.replaceAll(/\s+/gu, ' '),
  );
  expect(rulesSql).toMatch(/t\.effective_at <= \$\d+::timestamptz as "typeEligible"/u);
  expect(rulesSql).toContain('pa.product_type_id as "typeId"');
  const unitsSql = dialect.sqlToQuery(statements.units).sql;
  expect(unitsSql).toMatch(/left join "catalog"\."discovery_unit_binding_revisions"/u);
  expect(unitsSql).toContain("to_char((u.effective_to + interval '999 microseconds') at time zone 'UTC',");
  expect(unitsSql).toMatch(/u\.effective_to is null or \$\d+::timestamptz < u\.effective_to/u);
  // A binding publishes while its revision is in force: until a later revision has started, the
  // same rule the Unit conversions and the Unit reads apply. An earlier open revision competes with nothing.
  expect(unitsSql.replaceAll(/\s+/gu, ' ')).toMatch(
    /later\.revision > u\.revision and later\.effective_from <= \$\d+::timestamptz\)\) as eligible/u,
  );
  expect(unitsSql).not.toContain('competing');
  expect(unitsSql).toContain('i.unit = b.unit_symbol');
  expect(unitsSql).toContain('p.attribute_definition_id = b.attribute_definition_id');
  const { params: setsParams, sql: setsSql } = dialect.sqlToQuery(statements.sets);
  expect(setsSql).toMatch(/case when i\.ordinal = 0 or i\.ordinal is null then r\.value_snapshot end/u);
  expect(setsSql).toContain("(r.value_snapshot -> 'values' -> i.ordinal -> 'amount')::text");
  const normalizedSets = setsSql.replaceAll(/\s+/gu, ' ');
  expect(normalizedSets).toContain(
    'on (cr.tenant_id, cr.attribute_definition_id, cr.controlled_attribute_value_id, cr.revision, cr.specialization, cr.lifecycle_state) = ' +
      '(c.tenant_id, c.attribute_definition_id, c.controlled_attribute_value_id, c.current_revision, c.specialization, c.lifecycle_state) ' +
      'and cr.name = c.name and cr.meaning = c.meaning',
  );
  const controlled =
    /cr\.effective_at <= \$(?<instant>\d+)::timestamptz and cr\.lifecycle_state in \(\$(?<active>\d+), \$(?<retired>\d+)\) as "controlledEligible"/u.exec(
      normalizedSets,
    );
  expect(controlled?.slice(1).map((position) => setsParams[Number(position) - 1])).toEqual([
    DateTime.formatIso(asOf),
    'ACTIVE',
    'RETIRED',
  ]);
  const admission =
    /p\.variant_id is null or exists \(select 1 from "catalog"\."product_variants" v where \(v\.tenant_id, v\.product_id, v\.variant_id\) = \(p\.tenant_id, p\.product_id, p\.variant_id\) and v\.lifecycle_state = \$(?<state>\d+)\)\)\) as family/u.exec(
      normalizedSets,
    );
  expect(admission?.slice(1).map((position) => setsParams[Number(position) - 1])).toEqual(['ACTIVE']);
  expect(render([]).map(({ params, sql }) => [sql, params.length])).toEqual(
    single.map(({ params, sql }) => [sql, params.length]),
  );
  expect(render([productId, typeId, firstVariant]).map(({ params, sql }) => [sql, params.length])).toEqual(
    single.map(({ params, sql }) => [sql, params.length]),
  );
});

const overrideValue = { kind: 'SPECIAL', state: 'NONE' };
const overrideRule = { ...rule, allowsNone: 1 };
const override = {
  ...productSet,
  revision: 3,
  setId: removal.setId,
  snapshot: { ...snapshot, classification, sourceProductValueRevision: 1, values: [overrideValue] },
  special: overrideValue.state,
  variantId: firstVariant,
};
const withGrants = (grants: Parameters<typeof readDiscoveryPublicProfile>[0]['grants'], at = asOf, basis = pin) =>
  readDiscoveryPublicProfile({ grants, labels: [], tenantId }, basis, at);
const expectIncomplete = (input: CatalogSearchValueRows, authority: Effect.Success<typeof profile>) =>
  assembleCatalogSearchValues(page, input, authority).pipe(
    Effect.flip,
    Effect.tap((failure) =>
      Effect.sync(() => {
        expect(Schema.is(CatalogSearchValueFactsUnavailable)(failure)).toBe(true);
        expect(failure).toMatchObject({ reason: 'INCOMPLETE' });
      }),
    ),
  );

it.effect('authorizes the disclosure target independently of the resolved source', () =>
  Effect.gen(function* disclosure() {
    const selective = yield* withGrants([grant, variantGrant(firstVariant), variantGrant(secondVariant, 'REVOKED')]);
    const inherited = yield* assembleCatalogSearchValues(page, rows, selective);
    expect(inherited.variantValues.get(firstVariant)).toMatchObject([
      { sourceLevel: 'PRODUCT', sourceRevision: 1, uses: ['FACET'] },
    ]);
    expect(inherited.variantValues.has(secondVariant)).toBe(false);
    const variantOnly = yield* withGrants([variantGrant(firstVariant)]);
    const noProductGrant = yield* assembleCatalogSearchValues(page, rows, variantOnly);
    expect(noProductGrant.productValues.size).toBe(0);
    expect(noProductGrant.variantValues.get(firstVariant)).toEqual(inherited.variantValues.get(firstVariant));
    const overridden = { ...rows, rules: [overrideRule], sets: [productSet, override] };
    const result = yield* assembleCatalogSearchValues(page, overridden, selective);
    expect(result.productValues.get(productId)).toMatchObject([{ sourceRevision: 1, value: specialValue }]);
    expect(result.variantValues.get(firstVariant)?.[0]).not.toHaveProperty('classification');
    expect(result.variantValues.get(firstVariant)).toMatchObject([
      { sourceLevel: 'VARIANT', sourceRevision: 3, value: overrideValue },
    ]);
    const restored = yield* assembleCatalogSearchValues(
      page,
      { ...overridden, sets: [productSet, removal] },
      selective,
    );
    expect(restored.variantValues.get(firstVariant)).toEqual(inherited.variantValues.get(firstVariant));
    const siblingOnly = yield* withGrants([grant, variantGrant(secondVariant)]);
    const withheld = yield* assembleCatalogSearchValues(page, overridden, siblingOnly);
    expect(withheld.variantValues.has(firstVariant)).toBe(false);
    expect(withheld.variantValues.get(secondVariant)).toEqual(inherited.variantValues.get(firstVariant));
  }),
);

it.effect('returns typed incomplete for missing or inconsistent required evidence', () =>
  Effect.gen(function* incomplete() {
    const authority = yield* profile;
    const badSets = [
      { ...override, revisionState: null, snapshot: null },
      { ...override, revisionState: 'REMOVED' },
      { ...override, snapshot },
    ];
    yield* Effect.forEach(
      badSets,
      (bad) => expectIncomplete({ ...rows, rules: [overrideRule], sets: [productSet, bad] }, authority),
      { concurrency: 1 },
    );
    const badRules = [
      { ...rule, verifiedDefinitionRevision: null },
      { ...rule, name: '' },
      { ...rule, definitionRevision: 0, verifiedDefinitionRevision: 0 },
    ];
    yield* Effect.forEach(badRules, (bad) => expectIncomplete({ ...rows, rules: [bad] }, authority), {
      concurrency: 1,
    });
    const future = yield* assembleCatalogSearchValues(
      page,
      { ...rows, rules: [{ ...rule, definitionEligible: false }] },
      authority,
    );
    expect(future.productValues.size).toBe(0);
  }),
);

it.effect('rejects disallowed Product SET evidence instead of publishing a Variant override', () =>
  Effect.gen(function* disallowed() {
    const authority = yield* profile;
    const input = {
      ...rows,
      rules: [{ ...overrideRule, productRule: null }],
      sets: [productSet, override],
      variants: rows.variants.filter(({ variantId }) => variantId === firstVariant),
    };
    const effectiveValues = yield* Effect.promise(() => import('../../shared/domain/effective-attribute-values.ts'));
    const resolver = rs.spyOn(effectiveValues, 'resolveEffectiveAttributeValues');
    try {
      yield* expectIncomplete(input, authority);
      expect(resolver).toHaveBeenCalledTimes(1);
      expect(resolver).toHaveBeenCalledWith(
        expect.objectContaining({
          productSet: { revision: productSet.revision, state: 'SET', values: [specialValue] },
          variantSet: { revision: override.revision, state: 'SET', values: [overrideValue] },
        }),
      );
      expect(resolver.mock.results).toMatchObject([{ type: 'return', value: { status: 'INVALID_AUTHORITY' } }]);
    } finally {
      resolver.mockRestore();
    }
    yield* expectIncomplete({ ...input, sets: [productSet], variants: [] }, authority);
    const absent = yield* assembleCatalogSearchValues(page, { ...input, sets: [override] }, authority);
    expect(absent.variantValues.get(firstVariant)).toMatchObject([
      { sourceLevel: 'VARIANT', sourceRevision: 3, value: overrideValue },
    ]);
  }),
);

it.effect('rejects a foreign or stale profile pin, but withholds an expired grant at a matching pin', () =>
  Effect.gen(function* pins() {
    const expiry = DateTime.makeUnsafe('2026-12-03T00:00:00.000Z');
    const expiring = { ...grant, effectiveTo: expiry };
    const early = yield* withGrants([expiring], DateTime.makeUnsafe('2026-12-02T23:59:59.999Z'), {
      ...pin,
      nextBoundary: '2026-12-03T00:00:00.000000Z',
    });
    const foreign = yield* readDiscoveryPublicProfile(
      { grants: [], labels: [], tenantId: typeId },
      { ...pin, tenantId: typeId },
      asOf,
    );
    const stale = yield* assembleCatalogSearchValues({ ...page, asOf: expiry }, rows, early).pipe(Effect.flip);
    expect(Schema.is(CatalogSearchValueFactsUnavailable)(stale)).toBe(true);
    expect(stale).toMatchObject({ reason: 'PIN_MISMATCH' });
    const wrongTenant = yield* assembleCatalogSearchValues(page, rows, foreign).pipe(Effect.flip);
    expect(Schema.is(CatalogSearchValueFactsUnavailable)(wrongTenant)).toBe(true);
    expect(wrongTenant).toMatchObject({ reason: 'PIN_MISMATCH' });
    const atExpiry = yield* withGrants([expiring], expiry);
    const facts = yield* assembleCatalogSearchValues({ ...page, asOf: expiry }, rows, atExpiry);
    expect(facts.productValues.size).toBe(0);
  }),
);

const measurementRows = (length: number) => {
  const values = Array.from({ length }, (_, ordinal) => ({ amount: ordinal + 1, kind: 'MEASUREMENT', unit: 'cm' }));
  return values.map((value, ordinal) => ({
    ...productSet,
    amount: value.amount.toFixed(2),
    kind: value.kind,
    ordinal,
    snapshot: ordinal === 0 ? { ...snapshot, values } : null,
    snapshotAmount: String(value.amount),
    special: null,
    unit: value.unit,
  }));
};
const multiple = { ...rule, maximumValue: '4096', multiplicity: 'MULTIPLE' };

it.effect('checks all ordered items against one snapshot', () =>
  Effect.gen(function* ordered() {
    const authority = yield* profile;
    const [first, second] = measurementRows(2);
    if (first === undefined || second === undefined) {
      yield* Effect.die('Missing measurement fixtures');
      return;
    }
    const input = { ...rows, rules: [multiple], sets: [second, first], units: [unit] };
    const facts = yield* assembleCatalogSearchValues(page, input, authority);
    expect(facts.productValues.get(productId)).toMatchObject([
      { value: { amount: '1.00' } },
      { value: { amount: '2.00' } },
    ]);
    yield* expectIncomplete({ ...input, sets: [first] }, authority);
    yield* expectIncomplete({ ...input, sets: [first, { ...second, amount: '3.00' }] }, authority);
  }),
);

it.effect('assembles each Product family the same with or without its page neighbor', () =>
  Effect.gen(function* bounds() {
    const otherId = typeId;
    const otherGrant = { ...grant, grantId: otherId, target: { ...grant.target, resourceId: otherId } };
    const authority = yield* withGrants([grant, otherGrant]);
    const children = measurementRows(2100);
    const both = { ...page, productIds: [productId, otherId] };
    const input = {
      conversions: [],
      rules: [multiple, { ...multiple, productId: otherId }],
      sets: [...children, ...children.map((row) => ({ ...row, productId: otherId, setId: removal.setId }))],
      standardConversions: [],
      units: [unit, { ...unit, productId: otherId }],
      unitSymbols: [],
      variants: [],
    };
    const together = yield* assembleCatalogSearchValues(both, input, authority);
    yield* Effect.forEach(
      both.productIds,
      (id) =>
        assembleCatalogSearchValues({ ...page, productIds: [id] }, input, authority).pipe(
          Effect.tap((alone) =>
            Effect.sync(() => {
              expect(alone.productValues.get(id)).toHaveLength(2100);
              expect(together.productValues.get(id)).toEqual(alone.productValues.get(id));
            }),
          ),
        ),
      { concurrency: 1 },
    );
  }),
);

it.effect('assembles Variant items only for admitted lineage', () =>
  Effect.gen(function* admittedItems() {
    const authority = yield* withGrants([grant, variantGrant(firstVariant), variantGrant(secondVariant)]);
    const retiredItems = measurementRows(4096).map((item) => ({
      ...item,
      setId: removal.setId,
      variantId: secondVariant,
    }));
    const input = {
      ...rows,
      sets: [productSet, ...retiredItems],
      variants: rows.variants.filter(({ variantId }) => variantId === firstVariant),
    };
    const admitted = yield* assembleCatalogSearchValues(page, input, authority);
    expect(admitted.productValues.get(productId)).toMatchObject([{ value: specialValue }]);
    expect(admitted.variantValues.get(firstVariant)).toEqual(admitted.productValues.get(productId));
    expect(admitted.variantValues.has(secondVariant)).toBe(false);
  }),
);

it.effect('requires separate authority for a retained controlled reference and its approved label', () =>
  Effect.gen(function* controlled() {
    const value = {
      kind: 'CONTROLLED',
      valueRef: {
        moduleId: 'commerce.catalog',
        resourceId: typeId,
        resourceType: 'commerce.catalog.controlled-attribute-value' as const,
        tenantId,
      },
    };
    const item = {
      ...productSet,
      controlledEligible: true,
      controlledId: typeId,
      controlledKind: 'GENERAL',
      controlledRevision: 2,
      kind: value.kind,
      snapshot: { ...snapshot, values: [value] },
      special: null,
    };
    const approved = {
      label: 'Rozměr',
      labelId: secondVariant,
      locale: page.locale,
      resourceId: value.valueRef.resourceId,
      resourceType: value.valueRef.resourceType,
      revision: 1,
      state: 'APPROVED',
      tenantId,
    } as const;
    const authority = yield* readDiscoveryPublicProfile({ grants: [grant], labels: [approved], tenantId }, pin, asOf);
    const input = {
      ...rows,
      rules: [{ ...rule, controlledKind: item.controlledKind, valueKind: value.kind }],
      sets: [item],
    };
    const facts = yield* assembleCatalogSearchValues(page, input, authority);
    const published = facts.productValues.get(productId)?.[0]?.value;
    expect(published).toEqual({ ...value, revision: 2 });
    const labelGrant = {
      ...grant,
      grantId: firstVariant,
      target: {
        field: 'CONTROLLED_VALUE_LABEL',
        language: approved.locale,
        resourceId: approved.resourceId,
        resourceType: approved.resourceType,
        scope: grant.target.scope,
        tenantId,
      },
    } as const;
    const labelAuthority = yield* readDiscoveryPublicProfile(
      { grants: [grant, labelGrant], labels: [approved], tenantId },
      pin,
      asOf,
    );
    const labeled = yield* assembleCatalogSearchValues(page, input, labelAuthority);
    expect(labeled.productValues.get(productId)?.[0]?.value).toEqual({
      ...value,
      label: { locale: approved.locale, revision: approved.revision, text: approved.label, uses: [labelGrant.use] },
      revision: 2,
    });
    const future = yield* assembleCatalogSearchValues(
      page,
      {
        ...input,
        sets: [{ ...item, controlledEligible: false }],
      },
      authority,
    );
    expect(future.productValues.size).toBe(0);
    expect(future.variantValues.size).toBe(0);
    yield* expectIncomplete(
      { ...input, sets: [{ ...item, controlledEligible: null, controlledRevision: null }] },
      authority,
    );
  }),
);

const controlledValueId = (hex: string) => `c0a80101-0000-4000-8000-0000000000${hex}`;
const controlledRefOf = (resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: 'commerce.catalog.controlled-attribute-value' as const,
  tenantId,
});
const controlledItem = (resourceId: string) => ({ kind: 'CONTROLLED', valueRef: controlledRefOf(resourceId) });
const controlledRule = { ...rule, controlledKind: 'GENERAL', valueKind: 'CONTROLLED' };
const controlledSet = (
  resourceId: string,
  options: {
    readonly definitionRevision?: number;
    readonly revision?: number;
    readonly setId?: string;
    readonly variantId?: string;
  } = {},
) => {
  const revision = options.revision ?? 1;
  const definitionRevision = options.definitionRevision ?? 1;
  return {
    ...productSet,
    controlledEligible: true,
    controlledId: resourceId,
    controlledKind: 'GENERAL',
    controlledRevision: revision,
    kind: 'CONTROLLED',
    revision,
    setId: options.setId ?? productSet.setId,
    snapshot: {
      ...snapshot,
      attributeDefinitionRevision: definitionRevision,
      sourceProductValueRevision: options.variantId === undefined ? null : 1,
      values: [controlledItem(resourceId)],
    },
    special: null,
    variantId: options.variantId ?? null,
  };
};
const controlledLabel = (resourceId: string, text: string, revision: number) => ({
  label: text,
  labelId: firstVariant,
  locale: page.locale,
  resourceId,
  resourceType: 'commerce.catalog.controlled-attribute-value' as const,
  revision,
  state: 'APPROVED' as const,
  tenantId,
});
const controlledLabelGrant = (resourceId: string, revision = 1) => ({
  ...grant,
  grantId: 'c0a80101-0000-4000-8000-00000000000c',
  revision,
  target: {
    field: 'CONTROLLED_VALUE_LABEL' as const,
    language: page.locale,
    resourceId,
    resourceType: 'commerce.catalog.controlled-attribute-value' as const,
    scope: grant.target.scope,
    tenantId,
  },
});

it.effect(
  'publishes a controlled Product value to inheriting Variants, keeps an override and follows product, definition and controlled-value edits',
  () =>
    Effect.gen(function* controlledEdits() {
      const original = controlledValueId('b1');
      const changed = controlledValueId('b2');
      const overrideId = controlledValueId('b3');
      const authority = yield* profile;
      const read = (input: CatalogSearchValueRows) => assembleCatalogSearchValues(page, input, authority);
      const productSetOf = (resourceId: string, revision = 1) => controlledSet(resourceId, { revision });
      const overrideSetOf = (resourceId: string) =>
        controlledSet(resourceId, { revision: 1, setId: removal.setId, variantId: secondVariant });

      const initial = yield* read({
        ...rows,
        rules: [controlledRule],
        sets: [productSetOf(original), overrideSetOf(overrideId)],
      });
      expect(initial.productValues.get(productId)).toMatchObject([
        { definitionRevision: 1, sourceLevel: 'PRODUCT', sourceRevision: 1, value: controlledItem(original) },
      ]);
      expect(initial.variantValues.get(firstVariant)).toMatchObject([
        { definitionRevision: 1, sourceLevel: 'PRODUCT', value: controlledItem(original) },
      ]);
      expect(initial.variantValues.get(secondVariant)).toMatchObject([
        { definitionRevision: 1, sourceLevel: 'VARIANT', value: controlledItem(overrideId) },
      ]);

      // A Product-level edit moves the inheriting Variant and leaves the Variant override in place.
      const productEdited = yield* read({
        ...rows,
        rules: [controlledRule],
        sets: [productSetOf(changed, 2), overrideSetOf(overrideId)],
      });
      expect(productEdited.productValues.get(productId)?.[0]?.value).toEqual({
        ...controlledItem(changed),
        revision: 2,
      });
      expect(productEdited.variantValues.get(firstVariant)?.[0]?.value).toEqual({
        ...controlledItem(changed),
        revision: 2,
      });
      expect(productEdited.variantValues.get(secondVariant)?.[0]?.value).toEqual({
        ...controlledItem(overrideId),
        revision: 1,
      });

      // Revising the Attribute Definition to PRODUCT level removes the inherited Variant facts and
      // moves the definition revision Search records.
      const definitionRule = {
        ...controlledRule,
        definitionRevision: 2,
        levels: ['PRODUCT'],
        verifiedDefinitionRevision: 2,
      };
      const definitionRevised = yield* read({
        ...rows,
        rules: [definitionRule],
        sets: [controlledSet(changed, { definitionRevision: 2, revision: 2 })],
      });
      expect(definitionRevised.productValues.get(productId)).toMatchObject([
        { definitionRevision: 2, value: controlledItem(changed) },
      ]);
      expect(definitionRevised.variantValues.size).toBe(0);

      // Renaming a controlled value keeps its owner identity, advances its revision and updates the published label.
      const labelGrants = [
        grant,
        variantGrant(firstVariant),
        variantGrant(secondVariant),
        controlledLabelGrant(changed, 2),
      ];
      const beforeRename = yield* readDiscoveryPublicProfile(
        { grants: labelGrants, labels: [controlledLabel(changed, 'Modrá', 1)], tenantId },
        pin,
        asOf,
      );
      const afterRename = yield* readDiscoveryPublicProfile(
        { grants: labelGrants, labels: [controlledLabel(changed, 'Tmavě modrá', 2)], tenantId },
        pin,
        asOf,
      );
      const renamedSet = controlledSet(changed, { definitionRevision: 2, revision: 2 });
      const labeledBefore = yield* assembleCatalogSearchValues(
        page,
        { ...rows, rules: [controlledRule], sets: [renamedSet] },
        beforeRename,
      );
      expect(labeledBefore.productValues.get(productId)?.[0]?.value).toEqual({
        ...controlledItem(changed),
        label: { locale: page.locale, revision: 1, text: 'Modrá', uses: ['FACET'] },
        revision: 2,
      });
      const labeledAfter = yield* assembleCatalogSearchValues(
        page,
        { ...rows, rules: [controlledRule], sets: [renamedSet] },
        afterRename,
      );
      expect(labeledAfter.productValues.get(productId)?.[0]?.value).toEqual({
        ...controlledItem(changed),
        label: { locale: page.locale, revision: 2, text: 'Tmavě modrá', uses: ['FACET'] },
        revision: 2,
      });

      // Retiring a controlled value keeps its retained Current Product use, identity and label; only the owner revision moves.
      const retired = yield* assembleCatalogSearchValues(
        page,
        { ...rows, rules: [controlledRule], sets: [controlledSet(changed, { definitionRevision: 2, revision: 3 })] },
        afterRename,
      );
      expect(retired.productValues.get(productId)?.[0]?.value).toEqual({
        ...controlledItem(changed),
        label: { locale: page.locale, revision: 2, text: 'Tmavě modrá', uses: ['FACET'] },
        revision: 3,
      });
    }),
);

it.effect('follows a measurement Unit revision and a withdrawn Unit binding in published facts', () =>
  Effect.gen(function* measurementUnitEdits() {
    const authority = yield* profile;
    const [measured] = measurementRows(1);
    if (measured === undefined) {
      yield* Effect.die('Missing measurement fixture');
      return;
    }
    const factsFor = (unitRow: typeof unit, unitSymbols: CatalogSearchValueRows['unitSymbols'] = []) =>
      assembleCatalogSearchValues(
        page,
        { ...rows, rules: [rule], sets: [measured], units: [unitRow], unitSymbols },
        authority,
      );
    const initial = yield* factsFor(unit);
    expect(initial.productValues.get(productId)).toMatchObject([
      { value: { amount: '1.00', kind: 'MEASUREMENT', unit: { revision: 2 } } },
    ]);
    // The same binding moved to a revised Unit revision publishes the revised Unit identity.
    const revised = yield* factsFor({ ...unit, revision: 2, unitRevision: 3, verifiedBindingRevision: 2 });
    expect(revised.productValues.get(productId)).toMatchObject([
      { value: { amount: '1.00', kind: 'MEASUREMENT', unit: { revision: 3 } } },
    ]);
    // A binding that no longer publishes withholds the measured value entirely, never the old Unit.
    const withdrawn = yield* factsFor({ ...unit, eligible: false });
    expect(withdrawn.productValues.size).toBe(0);
    expect(withdrawn.variantValues.size).toBe(0);
  }),
);

it.effect('withholds untagged text even with exact grants', () =>
  Effect.gen(function* untagged() {
    const authority = yield* profile;
    const value = { kind: 'TEXT', text: 'Owner-authored text without language evidence' };
    const result = yield* assembleCatalogSearchValues(
      page,
      {
        ...rows,
        rules: [{ ...rule, valueKind: value.kind }],
        sets: [
          {
            ...productSet,
            kind: value.kind,
            snapshot: { ...snapshot, values: [value] },
            special: null,
            text: value.text,
          },
        ],
      },
      authority,
    );
    expect(result.productValues.size).toBe(0);
    expect(result.variantValues.size).toBe(0);
  }),
);

it.effect('rejects decimals that agree only after floating-point rounding', () =>
  Effect.gen(function* exactAmounts() {
    const authority = yield* profile;
    const value = { amount: 80_000_000_000_000.06, kind: 'MEASUREMENT', unit: unit.unitSymbol };
    const measured = {
      ...productSet,
      amount: '80000000000000.07',
      kind: value.kind,
      snapshot: { ...snapshot, values: [value] },
      snapshotAmount: '80000000000000.06',
      special: null,
      unit: value.unit,
    };
    expect(Number(measured.amount)).toBe(value.amount);
    yield* expectIncomplete(
      { ...rows, rules: [{ ...rule, maximumValue: null }], sets: [measured], units: [unit] },
      authority,
    );
  }),
);

it.effect('uses only needed unit bindings and distinguishes a broken revision from ineligibility', () =>
  Effect.gen(function* unitDependencies() {
    const authority = yield* profile;
    const input = { ...rows, sets: measurementRows(1) };
    const unused = Array.from({ length: 4097 }, (_, index) => ({ ...unit, unitSymbol: `unused-${index}` }));
    const complete = yield* assembleCatalogSearchValues(page, { ...input, units: [...unused, unit] }, authority);
    expect(complete.productValues.get(productId)).toHaveLength(1);
    yield* expectIncomplete({ ...input, units: [{ ...unit, revision: 2, verifiedBindingRevision: null }] }, authority);
    const ineligible = yield* assembleCatalogSearchValues(
      page,
      { ...input, units: [{ ...unit, eligible: false }] },
      authority,
    );
    expect(ineligible.productValues.size).toBe(0);
  }),
);

const unitRef = (resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: 'commerce.catalog.unit',
  tenantId,
});

it.effect("hands over Catalog's exact equivalents only in Units the merchant converts to", () =>
  Effect.gen(function* equivalents() {
    const authority = yield* profile;
    const metre = 'c0a80101-0000-4000-8000-00000000000c';
    const millimetre = 'c0a80101-0000-4000-8000-00000000000d';
    const bay = 'c0a80101-0000-4000-8000-00000000000e';
    const noBase = { baseDenominator: null, baseNumerator: null, baseUnitId: null, baseUnitRevision: null };
    const conversions = [
      { ...noBase, current: true, dimension: 'length', revision: 1, unitId: metre },
      {
        baseDenominator: '100',
        baseNumerator: '1',
        baseUnitId: metre,
        baseUnitRevision: 1,
        current: true,
        dimension: 'length',
        revision: unit.unitRevision,
        unitId: unit.unitId,
      },
      {
        baseDenominator: '10',
        baseNumerator: '1',
        baseUnitId: unit.unitId,
        baseUnitRevision: unit.unitRevision,
        current: true,
        dimension: 'length',
        revision: 1,
        unitId: millimetre,
      },
      // A merchant's own unit without a recorded conversion stays distinct.
      { ...noBase, current: true, dimension: 'length', revision: 1, unitId: bay },
    ];
    const input = { ...rows, conversions, sets: measurementRows(1), units: [unit] };
    const facts = yield* assembleCatalogSearchValues(page, input, authority);
    expect(facts.productValues.get(productId)?.map(({ value }) => value)).toEqual([
      {
        amount: '1.00',
        dimension: 'length',
        equivalents: [
          { amount: '0.01', dimension: 'length', unit: { revision: 1, unitRef: unitRef(metre) } },
          { amount: '10', dimension: 'length', unit: { revision: 1, unitRef: unitRef(millimetre) } },
        ],
        kind: 'MEASUREMENT',
        unit: { revision: unit.unitRevision, unitRef: unitRef(unit.unitId) },
      },
    ]);
    const bound = conversions.find((row) => row.unitId === unit.unitId);
    if (bound === undefined) {
      return yield* Effect.die('Missing bound Unit fixture');
    }
    const others = conversions.filter((row) => row !== bound);
    // A later revision that keeps its base keeps the conversion, even for values bound to the earlier one.
    const carried = [...others, { ...bound, current: false }, { ...bound, revision: unit.unitRevision + 1 }];
    const kept = yield* assembleCatalogSearchValues(page, { ...input, conversions: carried }, authority);
    expect(kept.productValues.get(productId)?.map(({ value }) => value)).toEqual(
      facts.productValues.get(productId)?.map(({ value }) => value),
    );
    // Only an explicit removal of the base withdraws it.
    const removed = [...others, { ...bound, current: false }, { ...bound, ...noBase, revision: unit.unitRevision + 1 }];
    const withdrawn = yield* assembleCatalogSearchValues(page, { ...input, conversions: removed }, authority);
    expect(withdrawn.productValues.get(productId)?.map(({ value }) => value)).toEqual([
      {
        amount: '1.00',
        dimension: 'length',
        kind: 'MEASUREMENT',
        unit: { revision: unit.unitRevision, unitRef: unitRef(unit.unitId) },
      },
    ]);
    return yield* Effect.void;
  }),
);

it.effect('keeps a bound measurement until the exclusive unit end', () =>
  Effect.gen(function* unitEnd() {
    const authority = yield* withGrants([grant], asOf, {
      ...pin,
      nextBoundary: '2026-12-02T00:00:00.000500Z',
    });
    const boundary = '2026-12-02T00:00:00.001Z';
    // SQL projects a stored .000500Z end to .001Z but evaluates eligibility against the original timestamp.
    const input = { ...rows, sets: measurementRows(1), units: [{ ...unit, effectiveTo: boundary }] };
    const before = yield* assembleCatalogSearchValues(page, input, authority);
    expect(before.productValues.get(productId)).toHaveLength(1);
    const end = DateTime.makeUnsafe(boundary);
    const atEnd = yield* assembleCatalogSearchValues(
      { ...page, asOf: end },
      { ...input, units: [{ ...unit, effectiveTo: boundary, eligible: false }] },
      yield* withGrants([grant], end),
    );
    expect(atEnd.productValues.size).toBe(0);
  }),
);

it.effect('allows a cleared type with a removed declaration but rejects a missing assigned revision', () =>
  Effect.gen(function* clearedAssignment() {
    const authority = yield* profile;
    const untyped = {
      ...rule,
      applicabilityRemoved: true,
      effectiveFrom: null,
      productId: typeId,
      productRule: null,
      typeEligible: null,
      typeId: null,
      typeRevision: null,
      typeRevisionId: null,
      variantRule: null,
    };
    const both = { ...page, productIds: [productId, typeId] };
    const variantTombstone = { ...removal, productId: typeId };
    const productTombstone = { ...variantTombstone, setId: productSet.setId, variantId: null };
    const input = {
      conversions: [],
      rules: [rule, untyped],
      sets: [productSet, productTombstone, variantTombstone],
      standardConversions: [],
      units: [],
      unitSymbols: [],
      variants: [{ productId: typeId, tenantId, variantId: firstVariant }],
    };
    const complete = yield* assembleCatalogSearchValues(both, input, authority);
    expect(complete.productValues.get(productId)).toMatchObject([{ value: specialValue }]);
    expect(complete.productValues.has(typeId)).toBe(false);
    expect(complete.variantValues.has(firstVariant)).toBe(false);
    const broken = (tombstone: typeof variantTombstone | typeof productTombstone) => [
      { ...productSet, productId: tombstone.productId, setId: tombstone.setId, variantId: tombstone.variantId },
      { ...tombstone, revisionState: null, snapshot: null },
      { ...tombstone, revisionState: 'SET' },
      { ...tombstone, snapshot },
      { ...tombstone, snapshot: { ...tombstone.snapshot, productTypeId: 'not-a-uuid' } },
      { ...tombstone, snapshot: { ...tombstone.snapshot, productTypeRevision: 'invalid' } },
      { ...tombstone, kind: specialValue.kind, ordinal: 0, special: specialValue.state },
    ];
    yield* Effect.forEach(
      [...broken(productTombstone), ...broken(variantTombstone)],
      (bad) =>
        assembleCatalogSearchValues(
          both,
          {
            ...input,
            sets: input.sets.map((item) =>
              item.variantId === bad.variantId && item.productId === bad.productId ? bad : item,
            ),
          },
          authority,
        ).pipe(
          Effect.flip,
          Effect.tap((failure) =>
            Effect.sync(() => {
              expect(failure).toBeInstanceOf(CatalogSearchValueFactsUnavailable);
              expect(failure.reason).toBe('INCOMPLETE');
            }),
          ),
        ),
      { concurrency: 1, discard: true },
    );
    const failure = yield* assembleCatalogSearchValues(
      both,
      { ...input, rules: [rule, { ...untyped, typeId }] },
      authority,
    ).pipe(Effect.flip);
    expect(failure.reason).toBe('INCOMPLETE');
  }),
);

it.effect('withholds a type revision that is future at SQL precision', () =>
  Effect.gen(function* futureType() {
    const authority = yield* profile;
    const facts = yield* assembleCatalogSearchValues(
      page,
      { ...rows, rules: [{ ...rule, effectiveFrom: DateTime.formatIso(asOf), typeEligible: false }] },
      authority,
    );
    expect(facts.productValues.size).toBe(0);
  }),
);

type UnitSymbolRow = CatalogSearchValueRows['unitSymbols'][number];
const standardMillimetre = 'c0a80101-0000-4000-8000-0000000000d1';
const standardMetre = 'c0a80101-0000-4000-8000-0000000000d2';
const noBase = { baseDenominator: null, baseNumerator: null, baseUnitId: null, baseUnitRevision: null };
const revisionOf = (unitId: string, revision: number, dimension = 'length') => ({
  ...noBase,
  current: true,
  dimension,
  revision,
  unitId,
});
const symbolOf = (
  unitSymbol: string,
  unitId: string,
  unitRevision: number,
  decision: Partial<Pick<UnitSymbolRow, 'dimension' | 'eligible'>> = {},
): UnitSymbolRow => ({
  attributeDefinitionId,
  dimension: decision.dimension ?? 'length',
  eligible: decision.eligible ?? true,
  measuredQuantity: 'length',
  revision: 1,
  unitId,
  unitRevision,
  unitSymbol,
});
const publishedValues = (input: CatalogSearchValueRows) =>
  Effect.gen(function* published() {
    const facts = yield* assembleCatalogSearchValues(page, input, yield* profile);
    return facts.productValues.get(productId)?.map(({ value }) => value);
  });
const measuredInCentimetres = { amount: '1.00', dimension: 'length', kind: 'MEASUREMENT' };
const measuredUnit = { revision: unit.unitRevision, unitRef: unitRef(unit.unitId) };

describe("Catalog's standard symbol equivalents", () => {
  const standardConversions = [
    { denominator: '1', fromSymbol: 'cm', measuredQuantity: 'length', numerator: '10', toSymbol: 'mm' },
    { denominator: '10', fromSymbol: 'mm', measuredQuantity: 'length', numerator: '1', toSymbol: 'cm' },
  ];
  const centimetreBinding = symbolOf('cm', unit.unitId, unit.unitRevision);
  const base: CatalogSearchValueRows = {
    ...rows,
    conversions: [revisionOf(unit.unitId, unit.unitRevision), revisionOf(standardMillimetre, 1)],
    sets: measurementRows(1),
    standardConversions,
    units: [unit],
    unitSymbols: [centimetreBinding, symbolOf('mm', standardMillimetre, 1)],
  };
  const inMillimetres = {
    amount: '10',
    dimension: 'length',
    unit: { revision: 1, unitRef: unitRef(standardMillimetre) },
  };
  const bare = { ...measuredInCentimetres, unit: measuredUnit };
  const measured = (equivalents: readonly object[]) => ({ ...bare, equivalents });

  it.effect("hands over cm = 10 mm through the attribute's own eligible mm binding", () =>
    Effect.gen(function* standardEquivalent() {
      expect(yield* publishedValues(base)).toEqual([measured([inMillimetres])]);
      // A withheld (ineligible) binding or a Unit that measures something else carries nothing.
      const withheld = [centimetreBinding, symbolOf('mm', standardMillimetre, 1, { eligible: false })];
      expect(yield* publishedValues({ ...base, unitSymbols: withheld })).toEqual([bare]);
      const minutes = [centimetreBinding, symbolOf('mm', standardMillimetre, 1, { dimension: 'time' })];
      const timed = { ...base, conversions: [revisionOf(unit.unitId, 2), revisionOf(standardMillimetre, 1, 'time')] };
      expect(yield* publishedValues({ ...timed, unitSymbols: minutes })).toEqual([bare]);
      // Without Catalog's recorded fact there is no symbol authority at all.
      expect(yield* publishedValues({ ...base, standardConversions: [] })).toEqual([bare]);
    }),
  );

  it.effect('collapses a merchant chain and a standard fact that name the same Unit into one entry', () =>
    Effect.gen(function* collapsed() {
      const chained = {
        ...revisionOf(standardMillimetre, 1),
        baseDenominator: '10',
        baseNumerator: '1',
        baseUnitId: unit.unitId,
        baseUnitRevision: unit.unitRevision,
      };
      const input = { ...base, conversions: [revisionOf(unit.unitId, unit.unitRevision), chained] };
      expect(yield* publishedValues(input)).toEqual([measured([inMillimetres])]);
    }),
  );

  it.effect('still publishes a value in a dropped canonical Unit, with no equivalents', () =>
    Effect.gen(function* dropped() {
      const centimetre = {
        ...revisionOf(unit.unitId, unit.unitRevision),
        baseDenominator: '100',
        baseNumerator: '1',
        baseUnitId: standardMetre,
        baseUnitRevision: 1,
      };
      const input = {
        ...base,
        conversions: [revisionOf(standardMetre, 1), centimetre, revisionOf(standardMillimetre, 1)],
      };
      expect(yield* publishedValues(input)).toEqual([
        measured([
          inMillimetres,
          { amount: '0.01', dimension: 'length', unit: { revision: 1, unitRef: unitRef(standardMetre) } },
        ]),
      ]);
      // The same Unit bound to both cm and mm means two things: it converts nothing, it still publishes.
      const twoSymbols = [centimetreBinding, symbolOf('mm', unit.unitId, unit.unitRevision)];
      expect(yield* publishedValues({ ...input, unitSymbols: twoSymbols })).toEqual([bare]);
    }),
  );
});

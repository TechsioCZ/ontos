import { CATALOG_SEARCH_MAX_CHILD_FACTS } from '@app/catalog-selection-contracts/catalog-search-member';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DateTime, Effect, Option } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  assembleCatalogSearchMembers,
  catalogSearchMemberStatements,
  resolveCatalogSearchMemberGrants,
} from '../../src/persistence/catalog-search-member-facts.ts';
import type { CatalogSearchMemberRows } from '../../src/persistence/catalog-search-member-facts.ts';
import { allowedValueKeyHash, recordedVariantCombinationKey } from '../../src/persistence/variant-axis-persistence.ts';

const tenantId = 'a0000000-0000-4000-8000-000000000001';
const productId = 'a0000000-0000-4000-8000-000000000002';
const otherProductId = 'a0000000-0000-4000-8000-000000000003';
const attributeDefinitionId = 'a0000000-0000-4000-8000-000000000004';
const definitionId = 'a0000000-0000-4000-8000-000000000005';
const page = { asOf: DateTime.makeUnsafe('2026-12-04T12:00:00Z'), locale: 'cs-CZ', productIds: [productId], tenantId };
const productKey = { productId, tenantId };
const active = 'ACTIVE';
const set = 'SET';
const values = ['červená', 'modrá'].map((text) => ({ kind: 'TEXT', text }) as const);
const items = values.map(({ kind, text }, index) => ({
  attributeDefinitionId,
  attributeValueSetId: `a0000000-0000-4000-8000-00000000001${index}`,
  controlledAttributeValueId: null,
  numericValue: null,
  ordinal: 0,
  specialState: null,
  tenantId,
  textValue: text,
  unit: null,
  valueKind: kind,
}));
const variantId = (index: number) => `a0000000-0000-4000-8000-00000000002${index}`;
const axisDefinition = {
  label: 'Barva',
  levels: ['VARIANT'],
  meaning: 'Barva výrobku',
  multiplicity: 'SINGLE',
  ref: {
    moduleId: 'commerce.catalog',
    resourceId: attributeDefinitionId,
    resourceType: 'commerce.catalog.attribute-definition',
    tenantId,
  },
  specialStates: [],
  valueKind: 'TEXT',
};

const fixture: CatalogSearchMemberRows = {
  allowances: values.map((value) => ({
    ...productKey,
    allowanceRevision: 3,
    attributeDefinitionId,
    axisRevision: 2,
    definitionRevision: 1,
    valueCount: values.length,
    valueKey: allowedValueKeyHash(value),
    valueSnapshot: value,
  })),
  axes: [
    {
      ...productKey,
      attributeDefinitionId,
      axisRevision: 2,
      complete: true,
      currentDefinition: axisDefinition,
      definitionHeadRevision: 1,
      definitionRevision: 1,
      inheritable: false,
      multiplicity: 'SINGLE',
      ordinal: 0,
      valueKind: 'TEXT',
    },
  ],
  axisHeads: [{ ...productKey, axisRevision: 2, definitionIds: [attributeDefinitionId], definitionRevisions: [1] }],
  localized: [
    {
      ...productKey,
      complete: true,
      description: null,
      locale: page.locale,
      name: 'Červená varianta',
      revision: 1,
      state: set,
      variantId: variantId(0),
    },
  ],
  packages: [
    {
      ...productKey,
      contentLifecycle: active,
      currentRevision: 1,
      definitionId,
      historyComplete: true,
      independentlyRequested: true,
      lifecycle: active,
      looseUnitsSubstitutable: false,
      nextContentMillis: null,
      optionState: active,
      revision: 1,
      roleContentRevision: 1,
      roleEffectiveAtMillis: DateTime.toEpochMillis(page.asOf) - 1000,
      roleRevision: 2,
      roleState: active,
      unitLifecycle: active,
      unitResourceType: 'commerce.catalog.product-unit',
      variantId: variantId(0),
    },
  ],
  values: items.map((item, index) => ({
    ...productKey,
    ...item,
    complete: true,
    controlledRevision: null,
    revision: 1,
    snapshotElement: values[index],
    snapshotLength: 1,
    state: set,
    variantId: variantId(index),
  })),
  variants: items.map((item, index) => ({
    ...productKey,
    axisRevision: 2,
    combinationKey: recordedVariantCombinationKey(
      [
        {
          attributeDefinitionId,
          definitionRevision: 1,
          items: [item],
          source: 'VARIANT',
          sourceRevision: 1,
          sourceValueSetRef: { attributeValueSetId: item.attributeValueSetId, tenantId },
        },
      ],
      tenantId,
    ),
    complete: true,
    lifecycle: active,
    productLifecycle: active,
    revision: 2,
    variantId: variantId(index),
  })),
};

it('bounds all statements by the same composite Tenant and Product page, regardless of its size', () => {
  const dialect = new PgDialect();
  const productIds = [productId, otherProductId];
  const statements = Object.values(catalogSearchMemberStatements({ ...page, productIds }));
  expect(statements).toHaveLength(Object.keys(catalogSearchMemberStatements(page)).length);
  expect(statements).toHaveLength(7);
  for (const statement of statements) {
    const query = dialect.sqlToQuery(statement);
    expect(query.sql).toMatch(
      /\(r\.tenant_id, r\.product_id\) = ANY\(\s*select \$\d+::uuid, unnest\(\$\d+::uuid\[\]\)/u,
    );
    expect(query.params).toContain(tenantId);
    expect(query.params).toContainEqual(productIds);
    expect(query.sql).toContain('partition by "tenantId", "productId"');
    const limitParameter = /where bounded\.family_row <= \$(?<limit>\d+)$/u.exec(query.sql)?.groups?.['limit'];
    expect(query.params[Number(limitParameter) - 1]).toBe(CATALOG_SEARCH_MAX_CHILD_FACTS + 1);
  }
});

it('retains the two recorded Variants with their incompatible values, without joining either to its sibling', () => {
  expect(assembleCatalogSearchMembers(page, fixture)).toMatchObject({
    products: [
      {
        members: [
          {
            axes: [{ allowanceRevision: 3, values: [{ value: values[0] }] }],
            localized: { locale: page.locale, name: 'Červená varianta' },
            variantId: variantId(0),
          },
          {
            axes: [{ allowanceRevision: 3, values: [{ value: values[1] }] }],
            localized: null,
            variantId: variantId(1),
          },
        ],
        productId,
        status: 'VERIFIED',
      },
    ],
    status: 'VERIFIED',
  });
});

it('does not turn a missing allowance or a missing declared axis into an empty verified axis list', () => {
  for (const rows of [
    { ...fixture, allowances: [] },
    { ...fixture, axes: [] },
  ]) {
    expect(assembleCatalogSearchMembers(page, rows)).toMatchObject({ products: [{ productId, status: 'UNVERIFIED' }] });
  }
});

it('rejects rows from another Tenant even when the Product ID matches the page', () => {
  const allowances = fixture.allowances.map((row) => ({ ...row, tenantId: otherProductId }));
  expect(assembleCatalogSearchMembers(page, { ...fixture, allowances })).toEqual({ status: 'UNVERIFIED' });
});

it('retains the packaging level without a positive Option assessment and exposes a role only for a positive one', () => {
  const packages = fixture.packages.map((row) => ({ ...row, looseUnitsSubstitutable: true }));
  expect(assembleCatalogSearchMembers(page, { ...fixture, packages })).toMatchObject({
    products: [{ members: [{ packages: [{ contentRevision: 1, role: 'PACKAGE_LEVEL' }] }, { packages: [] }] }],
  });
  expect(assembleCatalogSearchMembers(page, fixture)).toMatchObject({
    products: [
      {
        members: [{ packages: [{ contentRevision: 1, role: 'SELECTABLE_OPTION', roleRevision: 2 }] }, { packages: [] }],
      },
    ],
  });
});

it.effect('does not use a package display grant to disclose the Variant identity', () =>
  Effect.gen(function* checkIndependentGrants() {
    const assembled = assembleCatalogSearchMembers(page, fixture);
    expect(assembled).toHaveProperty('products');
    if (assembled.status !== 'VERIFIED') {
      return;
    }
    const [assembledProduct] = assembled.products;
    expect(assembledProduct).toMatchObject({ status: 'VERIFIED' });
    if (assembledProduct?.status !== 'VERIFIED') {
      return;
    }
    const [member] = assembledProduct.members;
    expect(member).toBeDefined();
    if (member === undefined) {
      return;
    }
    const grants = yield* resolveCatalogSearchMemberGrants(
      ({ target, use }) =>
        Effect.succeed({
          _tag:
            target.field === 'PACKAGE_ROLE' &&
            target.resourceId === definitionId &&
            target.memberVariantId === variantId(0) &&
            target.tenantId === tenantId &&
            use === 'DISPLAY'
              ? 'GRANTED'
              : 'DENIED',
        }),
      member,
    );
    expect(grants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          decision: { _tag: 'DENIED' },
          target: expect.objectContaining({ field: 'VARIANT_IDENTITY', resourceId: variantId(0) }),
          use: 'DISPLAY',
        }),
        expect.objectContaining({
          decision: expect.objectContaining({ _tag: 'GRANTED' }),
          target: expect.objectContaining({ field: 'PACKAGE_ROLE', resourceId: definitionId }),
          use: 'DISPLAY',
        }),
      ]),
    );
  }),
);

const render = (family: keyof CatalogSearchMemberRows) =>
  new PgDialect().sqlToQuery(catalogSearchMemberStatements(page)[family]);
const unverifiedProduct = { productId, status: 'UNVERIFIED' };
const required = <T>(value: T | undefined): T => Option.getOrThrow(Option.fromNullishOr(value));
const firstVariant = required(fixture.variants[0]);
const firstSet = required(fixture.values[0]);
const firstPackage = required(fixture.packages[0]);
const firstItem = required(items[0]);
const firstMemberRows = { ...fixture, values: [firstSet], variants: [firstVariant] };

it('separates lifecycle history from the live combination advanced by axis governance', () => {
  const { sql } = render('variants');
  expect(sql).toMatch(/h\.revision is not null and h\.lifecycle_state = r\.lifecycle_state/u);
  expect(sql).toMatch(
    /\(h\.tenant_id, h\.product_id, h\.variant_id, h\.revision\) =\s+\(r\.tenant_id, r\.product_id, r\.variant_id, r\.current_revision\)/u,
  );
  expect(sql).not.toContain('h.combination_');
  const newKey = required(fixture.variants[1]).combinationKey;
  const advanced = { ...firstVariant, axisRevision: 3, combinationKey: newKey };
  const rows = {
    ...firstMemberRows,
    axes: fixture.axes.map((axis) => ({ ...axis, axisRevision: 3 })),
    axisHeads: fixture.axisHeads.map((head) => ({ ...head, axisRevision: 3 })),
    values: [{ ...required(fixture.values[1]), variantId: firstVariant.variantId }],
    variants: [advanced],
  };
  expect(assembleCatalogSearchMembers(page, rows)).toMatchObject({
    products: [{ members: [{ revision: firstVariant.revision }], status: 'VERIFIED' }],
  });
  for (const live of [
    { ...advanced, axisRevision: firstVariant.axisRevision },
    { ...advanced, combinationKey: firstVariant.combinationKey },
  ]) {
    expect(assembleCatalogSearchMembers(page, { ...rows, variants: [live] })).toMatchObject({
      products: [unverifiedProduct],
    });
  }
});

it('requires a current ACTIVE Unit of the exact tenant and content reference for an Option', () => {
  const query = render('packages');
  expect(query.sql).toMatch(
    /\(u\.tenant_id, u\.unit_id\) = \(c\.tenant_id, c\.unit_resource_id\)\s+and c\.unit_resource_type = \$\d+/u,
  );
  expect(query.params).toContain(firstPackage.unitResourceType);
  expect(assembleCatalogSearchMembers(page, firstMemberRows)).toMatchObject({
    products: [{ members: [{ packages: [{ role: 'SELECTABLE_OPTION' }] }] }],
  });
  expect(
    assembleCatalogSearchMembers(page, {
      ...firstMemberRows,
      packages: [{ ...firstPackage, unitLifecycle: 'RETIRED' }],
    }),
  ).toMatchObject({ products: [{ members: [{ packages: [{ role: 'PACKAGE_LEVEL' }] }] }] });
  // The left join produces no Unit proof both when absent and when only another tenant owns that ID.
  for (const unit of [null, { tenantId: otherProductId }]) {
    const unitLifecycle = unit?.tenantId === tenantId ? active : null;
    expect(
      assembleCatalogSearchMembers(page, { ...firstMemberRows, packages: [{ ...firstPackage, unitLifecycle }] }),
    ).toMatchObject({ products: [unverifiedProduct] });
  }
});

it('casts the axis definition reference strings so PostgreSQL can infer their parameter types', () => {
  const query = render('axes');
  const bindings =
    /'ref', jsonb_build_object\('moduleId', \$(?<module>\d+)::text, 'resourceId', r\.attribute_definition_id,\s+'resourceType', \$(?<resource>\d+)::text, 'tenantId', r\.tenant_id\)/u.exec(
      query.sql,
    );
  expect(query.params[Number(bindings?.groups?.['module']) - 1]).toBe('commerce.catalog');
  expect(query.params[Number(bindings?.groups?.['resource']) - 1]).toBe('commerce.catalog.attribute-definition');
});

it('reads an older exact axis pin independently of the newer head and fails closed on invalid pins', () => {
  const query = render('axes');
  const { sql } = query;
  const atBindings =
    /d\.revision is not null and d\.effective_at <= \$(?<definitionAt>\d+)::timestamptz[\s\S]+pt\.revision is not null and pt\.effective_at <= \$(?<typeAt>\d+)::timestamptz/u.exec(
      sql,
    );
  expect(atBindings?.slice(1).map((index) => query.params[Number(index) - 1])).toEqual([
    DateTime.formatIso(page.asOf),
    DateTime.formatIso(page.asOf),
  ]);
  expect(sql).toMatch(
    /r\.definition_revision > 0 and r\.definition_revision <= dh\.current_revision\s+and \(r\.definition_revision < dh\.current_revision\s+or \(d\.revision = dh\.current_revision\s+and \(dh\.allows_none/u,
  );
  expect(sql).toContain('(r.tenant_id, r.attribute_definition_id, r.definition_revision)');
  const headRevision = 4;
  const assemblePin = (pin: number, pinnedRowExists: boolean, typeEffective = true, pinEffective = true) =>
    assembleCatalogSearchMembers(page, {
      ...firstMemberRows,
      allowances: fixture.allowances.map((row) => ({ ...row, definitionRevision: pin })),
      axes: fixture.axes.map((row) => ({
        ...row,
        complete: pinnedRowExists && pin <= headRevision && typeEffective && pinEffective,
        currentDefinition: null,
        definitionHeadRevision: headRevision,
        definitionRevision: pin,
      })),
      axisHeads: fixture.axisHeads.map((row) => ({ ...row, definitionRevisions: [pin] })),
    });
  expect(assemblePin(3, true)).toMatchObject({
    products: [{ members: [{ axes: [{ selection: { definitionRevision: 3 } }] }], status: 'VERIFIED' }],
  });
  expect(assemblePin(3, false)).toMatchObject({ products: [unverifiedProduct] });
  expect(assemblePin(3, true, false)).toMatchObject({ products: [unverifiedProduct] });
  expect(assemblePin(3, true, true, false)).toMatchObject({ products: [unverifiedProduct] });
  expect(assemblePin(5, true)).toMatchObject({ products: [unverifiedProduct] });
  expect(assemblePin(headRevision, true)).toMatchObject({ products: [unverifiedProduct] });
});

it('uses content revision 4 until the exclusive transition to 5, not the stored head before it is effective', () => {
  const boundary = DateTime.makeUnsafe('2026-12-05T00:00:00Z');
  const before = {
    ...firstPackage,
    currentRevision: 5,
    nextContentMillis: DateTime.toEpochMillis(boundary),
    revision: 4,
    roleContentRevision: 4,
  };
  expect(assembleCatalogSearchMembers(page, { ...firstMemberRows, packages: [before] })).toMatchObject({
    products: [
      { members: [{ packages: [{ contentRevision: 4, role: 'SELECTABLE_OPTION' }] }], nextPackageBoundary: boundary },
    ],
  });
  const after = { ...before, nextContentMillis: null, revision: 5 };
  expect(
    assembleCatalogSearchMembers({ ...page, asOf: boundary }, { ...firstMemberRows, packages: [after] }),
  ).toMatchObject({
    products: [{ members: [{ packages: [{ contentRevision: 5, role: 'PACKAGE_LEVEL' }] }], nextPackageBoundary: null }],
  });
});

it('retains the Variant before scheduled package activation and establishes the packaging level at activation', () => {
  const boundary = DateTime.makeUnsafe('2026-12-05T00:00:00Z');
  const before = {
    ...firstPackage,
    contentLifecycle: 'DRAFT',
    currentRevision: 2,
    independentlyRequested: null,
    looseUnitsSubstitutable: null,
    nextContentMillis: DateTime.toEpochMillis(boundary),
    roleContentRevision: null,
    roleEffectiveAtMillis: null,
    roleRevision: null,
    roleState: null,
  };
  const justBefore = DateTime.makeUnsafe(DateTime.toEpochMillis(boundary) - 1);
  expect(
    assembleCatalogSearchMembers({ ...page, asOf: justBefore }, { ...firstMemberRows, packages: [before] }),
  ).toMatchObject({
    products: [{ members: [{ packages: [] }], nextPackageBoundary: boundary, status: 'VERIFIED' }],
  });
  const after = { ...before, contentLifecycle: active, nextContentMillis: null, revision: 2 };
  expect(
    assembleCatalogSearchMembers({ ...page, asOf: boundary }, { ...firstMemberRows, packages: [after] }),
  ).toMatchObject({
    products: [
      {
        members: [{ packages: [{ contentRevision: 2, role: 'PACKAGE_LEVEL' }] }],
        nextPackageBoundary: null,
        status: 'VERIFIED',
      },
    ],
  });
});

it('reduces package history to one checked summary before the Product family bound', () => {
  const { sql } = render('packages');
  expect(sql).toContain('row_number() over definition_order as history_position');
  expect(sql).toContain('lag(h.effective_at) over definition_order as previous_at');
  expect(sql).toMatch(
    /window definition_order as \(\s*partition by h\.tenant_id, h\.product_id, h\.variant_id, h\.package_definition_id order by h\.revision(?: asc)?\s*\)/u,
  );
  expect(sql).toMatch(
    /history as \(\s*select tenant_id, product_id, variant_id, package_definition_id, \(\s*bool_and\(revision = history_position and isfinite\(effective_at\)\s+and \(previous_at is null or previous_at < effective_at\)\)/u,
  );
  expect(sql).toContain('bool_or(revision = current_revision)');
  expect(sql).toContain('count(*) filter (where revision > current_revision) <= 1');
  expect(sql).toMatch(
    /max\(revision\) filter \(where effective_at <= \$\d+::timestamptz\)[\s\S]+min\(effective_at\) filter \(where effective_at > \$\d+::timestamptz\)[\s\S]+bounded\.family_row/u,
  );
  expect(sql).toContain('from ordered_history group by tenant_id, product_id, variant_id, package_definition_id');
  expect(sql).toMatch(
    /left join [^\n]+ c\s+on \(c\.tenant_id, c\.product_id, c\.variant_id, c\.package_definition_id, c\.revision\) =\s+\(r\.tenant_id, r\.product_id, r\.variant_id, r\.package_definition_id, history\.effective_revision\)/u,
  );
  expect(sql).not.toMatch(/(?:jsonb?_agg|array_agg)\(/u);
  const revision = CATALOG_SEARCH_MAX_CHILD_FACTS + 1;
  const summary = { ...firstPackage, currentRevision: revision, revision, roleContentRevision: revision };
  expect(assembleCatalogSearchMembers(page, { ...firstMemberRows, packages: [summary] })).toMatchObject({
    products: [
      { members: [{ packages: [{ contentRevision: revision, role: 'SELECTABLE_OPTION' }] }], status: 'VERIFIED' },
    ],
  });
  // Either a sequence gap or non-increasing time sets the SQL proof to false.
  expect(
    assembleCatalogSearchMembers(page, { ...firstMemberRows, packages: [{ ...summary, historyComplete: false }] }),
  ).toMatchObject({ products: [unverifiedProduct] });
});

it('checks per-ordinal snapshots and emits exactly the ten persisted item columns', () => {
  const { sql } = render('values');
  expect(sql).toMatch(/\(snapshot\.value_snapshot -> 'values'\) -> i\.ordinal as "snapshotElement"/u);
  expect(sql).toMatch(
    /case when jsonb_typeof\(snapshot\.value_snapshot -> 'values'\) = 'array'\s+then jsonb_array_length/u,
  );
  expect(sql).not.toMatch(/-> 'values' as/u);
  const secondItem = { ...required(items[1]), attributeValueSetId: firstItem.attributeValueSetId, ordinal: 1 };
  const selectionItems = [firstItem, secondItem];
  const combinationKey = recordedVariantCombinationKey(
    [
      {
        attributeDefinitionId,
        definitionRevision: 1,
        items: selectionItems,
        source: 'VARIANT',
        sourceRevision: 1,
        sourceValueSetRef: { attributeValueSetId: firstItem.attributeValueSetId, tenantId },
      },
    ],
    tenantId,
  );
  const first = { ...firstSet, snapshotLength: 2 };
  const second = { ...first, ...secondItem, snapshotElement: values[1] };
  const multiRows = {
    ...firstMemberRows,
    axes: fixture.axes.map((axis) => ({ ...axis, definitionHeadRevision: 2, multiplicity: 'MULTIPLE' })),
    values: [first, second],
    variants: [{ ...firstVariant, combinationKey }],
  };
  const result = assembleCatalogSearchMembers(page, multiRows);
  const product = result.status === 'VERIFIED' ? result.products[0] : undefined;
  expect(product?.status === 'VERIFIED' ? product.members[0]?.axes[0]?.selection.items : null).toEqual(selectionItems);
  for (const invalid of [
    [first, { ...second, snapshotElement: values[0] }],
    [first, { ...second, ordinal: 2 }],
    [
      { ...first, snapshotLength: 3 },
      { ...second, snapshotLength: 3 },
    ],
  ]) {
    expect(assembleCatalogSearchMembers(page, { ...multiRows, values: invalid })).toMatchObject({
      products: [unverifiedProduct],
    });
  }
});

it('inherits the Product SET through the pinned levels and Product Type rule despite a Variant-only local declaration', () => {
  const query = render('axes');
  const levelBinding =
    /\(d\.applicable_levels @> array\[\$(?<level>\d+)\]::text\[\]\s+and pr\.attribute_definition_id is not null\) is true as inheritable/u.exec(
      query.sql,
    );
  const ruleBinding =
    /on \(pr\.tenant_id, pr\.product_type_id, pr\.revision, pr\.attribute_definition_id, pr\.level\) =\s+\(r\.tenant_id, a\.product_type_id, pt\.revision, r\.attribute_definition_id, \$(?<rule>\d+)\)/u.exec(
      query.sql,
    );
  expect(query.params[Number(levelBinding?.groups?.['level']) - 1]).toBe('PRODUCT');
  expect(query.params[Number(ruleBinding?.groups?.['rule']) - 1]).toBe('PRODUCT');
  expect(query.sql).toContain('app_revision.variant_level is true');
  expect(query.sql).toContain('app.current_revision, app.variant_level, app.product_level');
  const pinnedLevels = ['PRODUCT', 'VARIANT'];
  const rowsWithTypeRules = (typeRules: ReadonlySet<string>) => ({
    ...firstMemberRows,
    axes: fixture.axes.map((axis) => ({
      ...axis,
      currentDefinition: { ...axisDefinition, levels: pinnedLevels },
      inheritable: pinnedLevels.includes('PRODUCT') && typeRules.has('PRODUCT'),
    })),
    values: [{ ...firstSet, variantId: null }],
  });
  const inheritedRows = rowsWithTypeRules(new Set(['PRODUCT', 'VARIANT']));
  expect(assembleCatalogSearchMembers(page, inheritedRows)).toMatchObject({
    products: [{ members: [{ axes: [{ selection: { source: 'PRODUCT' } }] }], status: 'VERIFIED' }],
  });
  expect(assembleCatalogSearchMembers(page, rowsWithTypeRules(new Set(['VARIANT'])))).toMatchObject({
    products: [unverifiedProduct],
  });
  const removed = {
    ...firstSet,
    ordinal: null,
    snapshotElement: null,
    snapshotLength: 0,
    state: 'REMOVED',
    valueKind: null,
  };
  expect(
    assembleCatalogSearchMembers(page, { ...inheritedRows, values: [...inheritedRows.values, removed] }),
  ).toMatchObject({ products: [{ members: [{ axes: [{ selection: { source: 'PRODUCT' } }] }] }] });
  for (const evidence of [
    { ...removed, snapshotLength: null },
    { ...removed, complete: false },
  ]) {
    expect(
      assembleCatalogSearchMembers(page, { ...inheritedRows, values: [...inheritedRows.values, evidence] }),
    ).toMatchObject({ products: [unverifiedProduct] });
  }
});

const populationPack = (id: string, count: number): CatalogSearchMemberRows => {
  const base = { productId: id, tenantId };
  const valuesForProduct = Array.from({ length: count }, (_, index) => {
    const text = `variant ${index}`;
    return {
      ...firstSet,
      ...base,
      attributeValueSetId: `d0000000-0000-4000-8000-${index.toString().padStart(12, '0')}`,
      snapshotElement: { kind: 'TEXT', text } as const,
      textValue: text,
      variantId: `e0000000-0000-4000-8000-${index.toString().padStart(12, '0')}`,
    };
  });
  return {
    allowances: valuesForProduct.map((row) => ({
      ...required(fixture.allowances[0]),
      ...base,
      valueCount: count,
      valueKey: allowedValueKeyHash(row.snapshotElement),
      valueSnapshot: row.snapshotElement,
    })),
    axes: fixture.axes.map((row) => ({ ...row, ...base })),
    axisHeads: fixture.axisHeads.map((row) => ({ ...row, ...base })),
    localized: [],
    packages: [],
    values: valuesForProduct,
    variants: valuesForProduct.map(({ attributeValueSetId, textValue, variantId: idOfVariant }) => ({
      ...firstVariant,
      ...base,
      combinationKey: recordedVariantCombinationKey(
        [
          {
            attributeDefinitionId,
            definitionRevision: 1,
            items: [{ ...firstItem, attributeValueSetId, textValue }],
            source: 'VARIANT',
            sourceRevision: 1,
            sourceValueSetRef: { attributeValueSetId, tenantId },
          },
        ],
        tenantId,
      ),
      variantId: idOfVariant,
    })),
  };
};

it('bounds each Product independently without certifying a partial overflow or counting retired Variant sets', () => {
  const { params, sql } = render('values');
  expect(sql).toContain('r.variant_id is null or exists (');
  expect(sql).toContain('(v.tenant_id, v.product_id, v.variant_id) = (r.tenant_id, r.product_id, r.variant_id)');
  const lineage =
    /and v\.lifecycle_state = \$(?<variantState>\d+) and p\.lifecycle_state = \$(?<productState>\d+)/u.exec(sql);
  expect(lineage?.slice(1).map((index) => params[Number(index) - 1])).toEqual([active, active]);
  const productIds = Array.from(
    { length: 30 },
    (_, index) => `f0000000-0000-4000-8000-${index.toString().padStart(12, '0')}`,
  );
  const packs = productIds.map((id) => populationPack(id, 150));
  const rows = {
    allowances: packs.flatMap((pack) => pack.allowances),
    axes: packs.flatMap((pack) => pack.axes),
    axisHeads: packs.flatMap((pack) => pack.axisHeads),
    localized: [],
    packages: [],
    values: packs.flatMap((pack) => pack.values),
    variants: packs.flatMap((pack) => pack.variants),
  };
  const result = assembleCatalogSearchMembers({ ...page, productIds }, rows);
  expect(
    result.status === 'VERIFIED'
      ? result.products.map((entry) => (entry.status === 'VERIFIED' ? entry.members.length : entry.status))
      : result.status,
  ).toEqual(productIds.map(() => 150));
  const large = populationPack(productId, CATALOG_SEARCH_MAX_CHILD_FACTS + 1);
  const neighbor = populationPack(otherProductId, 1);
  const overflow = assembleCatalogSearchMembers(
    { ...page, productIds: [productId, otherProductId] },
    { ...neighbor, variants: [...large.variants, ...neighbor.variants] },
  );
  expect(overflow.status).toBe('VERIFIED');
  expect(overflow.status === 'VERIFIED' && overflow.products[0]).toStrictEqual({ productId, status: 'OVERSIZE' });
  expect(overflow.status === 'VERIFIED' && overflow.products[1]).toMatchObject({
    members: [{ variantId: required(neighbor.variants[0]).variantId }],
    productId: otherProductId,
    status: 'VERIFIED',
  });
});

it('filters retained rows before bounding Variant-owned families but keeps live rows with broken proofs', () => {
  const lineage =
    /exists \(\s*select 1 from [^\n]+ v\s+join [^\n]+ p using \(tenant_id, product_id\)\s+where \(v\.tenant_id, v\.product_id, v\.variant_id\) = \(r\.tenant_id, r\.product_id, r\.variant_id\)\s+and v\.lifecycle_state = \$(?<variantState>\d+) and p\.lifecycle_state = \$(?<productState>\d+)\s*\)/u;
  for (const family of ['localized', 'packages', 'variants'] as const) {
    const { params, sql } = render(family);
    const match =
      family === 'variants'
        ? /where [\s\S]+and r\.lifecycle_state = \$(?<variantState>\d+) and p\.lifecycle_state = \$(?<productState>\d+)\s*\) family/u.exec(
            sql,
          )
        : lineage.exec(family === 'packages' ? (sql.split('), ordered_history')[0] ?? '') : sql);
    expect(
      match?.slice(1).map((index) => params[Number(index) - 1]),
      family,
    ).toEqual([active, active]);
  }
  const sibling = required(fixture.variants[1]);
  const kept = Array.from({ length: CATALOG_SEARCH_MAX_CHILD_FACTS }, () => sibling.variantId);
  const rows = {
    ...firstMemberRows,
    localized: [...fixture.localized, ...kept.map((id) => ({ ...required(fixture.localized[0]), variantId: id }))],
    packages: [...fixture.packages, ...kept.map((id) => ({ ...firstPackage, variantId: id }))],
    values: [firstSet, ...kept.map(() => required(fixture.values[1]))],
  };
  expect(
    assembleCatalogSearchMembers(page, { ...rows, variants: [firstVariant, { ...sibling, lifecycle: 'RETIRED' }] }),
  ).toEqual(assembleCatalogSearchMembers(page, firstMemberRows));
  expect(
    assembleCatalogSearchMembers(page, { ...rows, variants: [firstVariant, { ...sibling, complete: false }] }),
  ).toStrictEqual({
    products: [{ productId, status: 'OVERSIZE' }],
    status: 'VERIFIED',
  });
});

const rowsForSelection = (
  row: CatalogSearchMemberRows['values'][number],
  value: Parameters<typeof allowedValueKeyHash>[0],
  source: 'PRODUCT' | 'VARIANT',
) => {
  const definition = { ...axisDefinition, levels: ['PRODUCT', 'VARIANT'], valueKind: value.kind };
  return {
    ...firstMemberRows,
    allowances: fixture.allowances.slice(0, 1).map((allowance) => ({
      ...allowance,
      valueCount: 1,
      valueKey: allowedValueKeyHash(value),
      valueSnapshot: value,
    })),
    axes: fixture.axes.map((axis) => ({
      ...axis,
      currentDefinition:
        value.kind === 'MEASUREMENT'
          ? { ...definition, measurement: { canonicalUnit: value.unit, decimalPlaces: 2, quantity: 'LENGTH' } }
          : definition,
      inheritable: source === 'PRODUCT',
      valueKind: value.kind,
    })),
    values: [row],
    variants: [
      {
        ...firstVariant,
        combinationKey: recordedVariantCombinationKey(
          [
            {
              attributeDefinitionId,
              definitionRevision: 1,
              items: [
                {
                  ...firstItem,
                  controlledAttributeValueId: row.controlledAttributeValueId,
                  numericValue: row.numericValue,
                  textValue: row.textValue,
                  unit: row.unit,
                  valueKind: value.kind,
                },
              ],
              source,
              sourceRevision: 1,
              sourceValueSetRef: { attributeValueSetId: firstItem.attributeValueSetId, tenantId },
            },
          ],
          tenantId,
        ),
      },
    ],
  };
};

it('proves retained controlled dependencies against the pinned definition and preserves recorded combinations', () => {
  const query = render('values');
  expect(query.sql).toMatch(/,\s*cvh\.revision as "controlledRevision"\s+from/u);
  expect(query.sql).toMatch(
    /left join [^\n]+ d\s+on \(d\.tenant_id, d\.attribute_definition_id, d\.revision\) = \(a\.tenant_id, a\.attribute_definition_id, a\.definition_revision\)/u,
  );
  expect(query.sql).toMatch(
    /left join [^\n]+ cv\s+on \(cv\.tenant_id, cv\.attribute_definition_id, cv\.controlled_attribute_value_id\) =\s+\(r\.tenant_id, r\.attribute_definition_id, i\.controlled_attribute_value_id\)/u,
  );
  expect(query.sql).toMatch(
    /left join [^\n]+ cvh\s+on \(cvh\.tenant_id, cvh\.attribute_definition_id, cvh\.controlled_attribute_value_id, cvh\.revision,\s+cvh\.lifecycle_state, cvh\.specialization, cvh\.name, cvh\.meaning\) =\s+\(cv\.tenant_id, cv\.attribute_definition_id, cv\.controlled_attribute_value_id, cv\.current_revision,\s+cv\.lifecycle_state, cv\.specialization, cv\.name, cv\.meaning\)/u,
  );
  const lifecycle =
    /cv\.lifecycle_state in \(\$(?<activeState>\d+), \$(?<retiredState>\d+)\) and cv\.specialization = d\.controlled_value_kind/u.exec(
      query.sql,
    );
  expect(lifecycle?.slice(1).map((index) => query.params[Number(index) - 1])).toEqual([active, 'RETIRED']);
  const effective = /and cvh\.effective_at <= \$(?<controlledAt>\d+)::timestamptz\s+where/u.exec(query.sql);
  expect(effective?.slice(1).map((index) => query.params[Number(index) - 1])).toEqual([DateTime.formatIso(page.asOf)]);
  const value = {
    kind: 'CONTROLLED',
    valueRef: {
      ...axisDefinition.ref,
      moduleId: 'commerce.catalog',
      resourceId: definitionId,
      resourceType: 'commerce.catalog.controlled-attribute-value',
    },
  } as const;
  for (const source of ['VARIANT', 'PRODUCT'] as const) {
    const row = {
      ...firstSet,
      controlledAttributeValueId: definitionId,
      controlledRevision: 1,
      snapshotElement: value,
      textValue: null,
      valueKind: value.kind,
      variantId: source === 'PRODUCT' ? null : firstVariant.variantId,
    };
    const rows = rowsForSelection(row, value, source);
    for (const controlledRevision of [1, 2]) {
      expect(assembleCatalogSearchMembers(page, { ...rows, values: [{ ...row, controlledRevision }] })).toMatchObject({
        products: [
          {
            members: [{ axes: [{ selection: { source }, values: [{ controlledRevision, value }] }] }],
            status: 'VERIFIED',
          },
        ],
      });
    }
    expect(
      assembleCatalogSearchMembers(page, { ...rows, values: [{ ...row, controlledRevision: null }] }),
    ).toMatchObject({
      products: [unverifiedProduct],
    });
  }
});

it('requires per-ordinal exact measurement amounts before JavaScript number conversion', () => {
  const query = render('values');
  const measurement =
    /snapshot\.change_kind = r\.current_state and case when i\.value_kind = \$(?<kind>\d+)\s+then jsonb_typeof\(\(snapshot\.value_snapshot -> 'values'\) -> i\.ordinal -> 'amount'\) = 'number' and \(\(snapshot\.value_snapshot -> 'values'\) -> i\.ordinal -> 'amount'\) = to_jsonb\(i\.numeric_value\)\s+else true end\) is true as complete/u.exec(
      query.sql,
    );
  expect(measurement?.slice(1).map((index) => query.params[Number(index) - 1])).toEqual(['MEASUREMENT']);
  const numericValue = '80000000000000.06';
  const differentAmount = '80000000000000.07';
  expect(Number(numericValue)).toBe(Number(differentAmount));
  const value = { amount: Number(numericValue), kind: 'MEASUREMENT', unit: 'm' } as const;
  const row = {
    ...firstSet,
    numericValue,
    snapshotElement: value,
    textValue: null,
    unit: value.unit,
    valueKind: value.kind,
  };
  const rows = rowsForSelection(row, value, 'VARIANT');
  expect(assembleCatalogSearchMembers(page, rows)).toMatchObject({
    products: [{ members: [{ axes: [{ values: [{ value }] }] }], status: 'VERIFIED' }],
  });
  expect(
    assembleCatalogSearchMembers(page, {
      ...rows,
      values: [{ ...row, complete: false, snapshotElement: { ...value, amount: Number(differentAmount) } }],
    }),
  ).toMatchObject({ products: [unverifiedProduct] });
});

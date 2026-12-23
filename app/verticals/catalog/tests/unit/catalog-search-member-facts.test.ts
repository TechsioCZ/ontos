import { CATALOG_SEARCH_MAX_MEMBERS } from '@app/catalog-selection-contracts/catalog-search-member';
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

it('binds each member query to the requested Tenant and Product page', () => {
  const dialect = new PgDialect();
  const productIds = [productId, otherProductId];
  const statements = Object.values(catalogSearchMemberStatements({ ...page, productIds }));
  for (const statement of statements) {
    const query = dialect.sqlToQuery(statement);
    expect(query.params).toContain(tenantId);
    expect(query.params).toContainEqual(productIds);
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

const unverifiedProduct = { productId, status: 'UNVERIFIED' };
const required = <T>(value: T | undefined): T => Option.getOrThrow(Option.fromNullishOr(value));
const firstVariant = required(fixture.variants[0]);
const firstSet = required(fixture.values[0]);
const firstPackage = required(fixture.packages[0]);
const firstItem = required(items[0]);
const firstMemberRows = { ...fixture, values: [firstSet], variants: [firstVariant] };

it('separates lifecycle history from the live combination advanced by axis governance', () => {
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

it('requires a verified Unit for an Option', () => {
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

it('reads an older exact axis pin independently of the newer head and fails closed on invalid pins', () => {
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

it('accepts long package histories only when their proof is complete', () => {
  const revision = 4097;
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

it('checks per-ordinal snapshots and returns the recorded items', () => {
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

it('assembles each Product independently without certifying partial families or counting retired Variant sets', () => {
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
  const large = populationPack(productId, CATALOG_SEARCH_MAX_MEMBERS + 1);
  const neighbor = populationPack(otherProductId, 1);
  const overflow = assembleCatalogSearchMembers(
    { ...page, productIds: [productId, otherProductId] },
    { ...neighbor, variants: [...large.variants, ...neighbor.variants] },
  );
  expect(overflow.status).toBe('VERIFIED');
  expect(overflow.status === 'VERIFIED' && overflow.products[0]).toStrictEqual({ productId, status: 'UNVERIFIED' });
  expect(overflow.status === 'VERIFIED' && overflow.products[1]).toMatchObject({
    members: [{ variantId: required(neighbor.variants[0]).variantId }],
    productId: otherProductId,
    status: 'VERIFIED',
  });
});

it('filters retained rows of retired Variants but keeps live rows with broken proofs', () => {
  const sibling = required(fixture.variants[1]);
  const kept = Array.from({ length: CATALOG_SEARCH_MAX_MEMBERS }, () => sibling.variantId);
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
    products: [{ productId, status: 'UNVERIFIED' }],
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
  const numericValue = '80000000000000.06';
  const differentAmount = '80000000000000.07';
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

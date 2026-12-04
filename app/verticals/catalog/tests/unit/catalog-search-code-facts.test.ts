import { CatalogRevisionNumberSchema } from '@app/catalog-selection-contracts/catalog-resource-reference';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { normalizeSku } from '../../shared/domain/commercial-code.ts';
import {
  assembleCatalogSearchCodes,
  catalogSearchCodeStatements,
} from '../../src/persistence/catalog-search-code-facts.ts';

const tenantId = 'a1111111-1111-4111-8111-111111111111';
const productId = '33333333-3333-4333-8333-333333333333';
const otherTenantId = 'b1111111-1111-4111-8111-111111111111';
const otherProductId = '33333333-3333-4333-8333-333333333334';
const variantId = '44444444-4444-4444-8444-444444444444';
const otherVariantId = '44444444-4444-4444-8444-444444444445';
const packageDefinitionId = '55555555-5555-4555-8555-555555555555';
const moduleId = 'commerce.catalog';
const productRef = { moduleId, resourceId: productId, resourceType: 'commerce.catalog.product', tenantId } as const;
const variantRef = { moduleId, resourceId: variantId, resourceType: 'commerce.catalog.variant', tenantId } as const;
const definitionRef = {
  moduleId,
  resourceId: packageDefinitionId,
  resourceType: 'commerce.catalog.package-definition',
  tenantId,
} as const;
const contentRevision = Schema.decodeUnknownSync(CatalogRevisionNumberSchema)(3);
const uses = ['LOOKUP'] as const;
const input = {
  grant: () => uses,
  gtins: [],
  members: [
    { packages: [{ contentRevision, definitionRef, role: 'PACKAGE_LEVEL', uses }] as const, productRef, variantRef },
    { packages: [], productRef, variantRef: { ...variantRef, resourceId: otherVariantId } },
  ],
  productIds: [productId],
  skus: [],
  tenantId,
};
const attribution = { complete: true, eligible: true, productId, revision: 3, tenantId, variantId };
const displayCode = '00-ab/12';
const reservedSku = { ...attribution, ambiguous: false, code: '00-AB/12', displayCode, packageDefinitionId: null };
const digits = '4006381333931';
const cartonGtin = { ...attribution, code: digits, packageDefinitionId };

it('normalizes only surrounding whitespace and case, not punctuation or leading zeros', () => {
  expect(normalizeSku(`  ${displayCode}  `)).toBe(reservedSku.code);
  expect(normalizeSku('ab12')).not.toBe(reservedSku.code);
});

const otherMember = {
  packages: [],
  productRef: { ...productRef, resourceId: otherProductId },
  variantRef: { ...variantRef, resourceId: otherVariantId },
};
const twoProducts = {
  ...input,
  members: [...input.members, otherMember],
  productIds: [productId, otherProductId],
};

it('bounds each family inside the tenant-scoped Product probe and uses only consistent current heads', () => {
  const statements = catalogSearchCodeStatements(twoProducts);
  const dialect = new PgDialect();
  const gtins = dialect.sqlToQuery(statements.gtins);
  const skus = dialect.sqlToQuery(statements.skus);
  for (const { params, sql } of [gtins, skus]) {
    const text = sql.replaceAll(/\s+/gu, ' ');
    expect(text).toMatch(/from unnest\(\$1::uuid\[\]\) as page\(product_id\) cross join lateral \( select/u);
    expect(text).toMatch(/where r\.tenant_id = \$5::uuid and r\.product_id = page\.product_id/u);
    expect(text).toMatch(/limit \$\d+ \) facts$/u);
    expect(text).toContain(
      'h.state = r.state and (h.product_id, h.variant_id) = (r.product_id, r.variant_id) and h.package_definition_id is not distinct from r.package_definition_id',
    );
    expect(params.slice(0, 5)).toEqual([twoProducts.productIds, 'ACTIVE', 'ACTIVE', 'ACTIVE', tenantId]);
  }
  expect(gtins.sql).toContain('(h.tenant_id, h.gtin, h.revision) = (r.tenant_id, r.gtin, r.current_revision)');
  expect(gtins.sql).toContain("and h.attribution_evidence_ref ~ '[^[:space:]]') is true as complete");
  expect(gtins.sql).toMatch(/and r\.state = \$6\s+limit \$7/u);
  expect(gtins.params.slice(5)).toEqual(['CONFIRMED', 4097]);
  expect(skus.sql).toMatch(/left join [^ ]*"commercial_sku_assignment_revisions" h\s+on/u);
  expect(skus.sql).toContain(
    '(h.tenant_id, h.normalized_code, h.revision) = (r.tenant_id, r.normalized_code, r.current_revision)',
  );
  expect(skus.sql).toContain('and h.display_code = r.display_code) is true as complete');
  expect(skus.sql).toMatch(/and r\.state in \(\$6, \$7\)\s+limit \$8/u);
  expect(skus.params.slice(5)).toEqual(['CURRENT', 'HISTORICAL', 4097]);
  // The only Product comparison in history is part of the target difference, never a filter.
  const history = skus.sql.replaceAll(/\s+/gu, ' ');
  expect(history).toMatch(
    /exists \( select 1 from [^ ]*"commercial_sku_assignment_revisions" prior where prior\.tenant_id = r\.tenant_id and prior\.normalized_code = r\.normalized_code and prior\.revision < r\.current_revision and \(prior\.product_id, prior\.variant_id, prior\.package_definition_id\) is distinct from \(r\.product_id, r\.variant_id, r\.package_definition_id\) \) as ambiguous/u,
  );
});

it.effect('withholds X assigned to A then corrected to B, even after a rename retains it', () =>
  Effect.gen(function* ambiguousHistory() {
    const correctedSku = {
      ...reservedSku,
      ambiguous: true,
      productId: otherProductId,
      revision: 2,
      variantId: otherVariantId,
    };
    const currentCodes = yield* assembleCatalogSearchCodes({
      ...twoProducts,
      skus: [{ ...correctedSku, state: 'CURRENT' }],
    });
    const retainedCodes = yield* assembleCatalogSearchCodes({
      ...twoProducts,
      skus: [{ ...correctedSku, revision: 3, state: 'HISTORICAL' }],
    });
    expect(currentCodes).toEqual([]);
    expect(retainedCodes).toEqual([]);
  }),
);

it.effect('keeps the original attribution after a display-only correction or rename', () =>
  Effect.gen(function* sameTargetHistory() {
    const currentCodes = yield* assembleCatalogSearchCodes({
      ...input,
      skus: [{ ...reservedSku, displayCode: reservedSku.code, revision: 2, state: 'CURRENT' }],
    });
    const retainedCodes = yield* assembleCatalogSearchCodes({
      ...input,
      skus: [{ ...reservedSku, state: 'HISTORICAL' }],
    });
    const fact = { comparisonKey: reservedSku.code, target: { kind: 'VARIANT', variantRef }, uses };
    expect(currentCodes).toEqual([
      { codes: [{ ...fact, _tag: 'CURRENT_SKU', sourceRevision: 2 }], productId, variantId },
    ]);
    expect(retainedCodes).toEqual([
      { codes: [{ ...fact, _tag: 'HISTORICAL_SKU', sourceRevision: 3 }], productId, variantId },
    ]);
  }),
);

it.effect('drops unresolved and retired GTINs and preserves a confirmed packaging-level target', () =>
  Effect.gen(function* gtinEligibility() {
    const result = yield* assembleCatalogSearchCodes({
      ...input,
      gtins: [
        { ...cartonGtin, code: '96385074', state: 'UNRESOLVED' },
        { ...cartonGtin, code: '036000291452', state: 'RETIRED' },
        { ...cartonGtin, state: 'CONFIRMED' },
        { ...cartonGtin, code: '4006381333932', state: 'CONFIRMED' },
      ],
    });
    expect(result).toEqual([
      {
        codes: [
          {
            _tag: 'CONFIRMED_GTIN',
            digits,
            sourceRevision: 3,
            target: { contentRevision, definitionRef, kind: 'PACKAGE_LEVEL' },
            uses,
          },
        ],
        productId,
        variantId,
      },
    ]);
  }),
);

it.effect('does not resurrect a retained SKU on an ineligible target', () =>
  Effect.gen(function* inactiveSku() {
    const result = yield* assembleCatalogSearchCodes({
      ...input,
      skus: [{ ...reservedSku, eligible: false, state: 'HISTORICAL' }],
    });
    expect(result).toEqual([]);
  }),
);

const withPackageTenant = (packageTenantId: string) => ({
  ...input,
  members: [
    {
      packages: [
        {
          contentRevision,
          definitionRef: { ...definitionRef, tenantId: packageTenantId },
          role: 'SELECTABLE_OPTION',
          roleRevision: contentRevision,
          uses,
        },
      ] as const,
      productRef,
      variantRef,
    },
  ],
});

it.effect('rejects another tenant’s package reference for either family despite the same package UUID', () =>
  Effect.gen(function* packageLineage() {
    const skus = [{ ...reservedSku, packageDefinitionId, state: 'CURRENT' }];
    const gtins = [{ ...cartonGtin, state: 'CONFIRMED' }];
    const wrongSku = yield* Effect.flip(assembleCatalogSearchCodes({ ...withPackageTenant(otherTenantId), skus }));
    const wrongGtin = yield* Effect.flip(assembleCatalogSearchCodes({ ...withPackageTenant(otherTenantId), gtins }));
    expect(wrongSku.reason).toBe('INCOMPLETE');
    expect(wrongGtin.reason).toBe('INCOMPLETE');
    const result = yield* assembleCatalogSearchCodes({ ...withPackageTenant(tenantId), gtins, skus });
    expect(result[0]?.codes.map(({ target }) => target.kind)).toEqual(['PACKAGE_LEVEL', 'PACKAGE_OPTION']);
  }),
);

it.effect('fails inconsistent admissible SKU heads before ambiguity, grants, or package role can hide them', () =>
  Effect.gen(function* skuIntegrity() {
    const head = { ...reservedSku, state: 'CURRENT' };
    const badHead = yield* Effect.flip(
      assembleCatalogSearchCodes({
        ...input,
        skus: [{ ...head, ambiguous: true, complete: false }],
      }),
    );
    const badDisplay = yield* Effect.flip(
      assembleCatalogSearchCodes({
        ...input,
        skus: [{ ...head, displayCode: 'different' }],
      }),
    );
    const ungrantedBadDisplay = yield* Effect.flip(
      assembleCatalogSearchCodes({
        ...input,
        grant: () => {},
        skus: [{ ...head, displayCode: 'different', packageDefinitionId }],
      }),
    );
    expect(badHead.reason).toBe('INCOMPLETE');
    expect(badDisplay.reason).toBe('INCOMPLETE');
    expect(ungrantedBadDisplay.reason).toBe('INCOMPLETE');
    const packagingOnly = yield* assembleCatalogSearchCodes({ ...input, skus: [{ ...head, packageDefinitionId }] });
    expect(packagingOnly).toEqual([]);
  }),
);

it.effect('orders exact Unicode keys and Product/Variant pairs identically in either input order', () =>
  Effect.gen(function* exactOrdering() {
    const historicalSku = { ...reservedSku, state: 'HISTORICAL' };
    const composed = '\u00C9';
    const decomposed = 'E\u0301';
    const rows = [
      { ...historicalSku, code: composed, displayCode: composed },
      { ...historicalSku, code: decomposed, displayCode: decomposed },
      { ...historicalSku, code: 'SECOND', displayCode: 'Second', variantId: otherVariantId },
      { ...historicalSku, productId: otherProductId, variantId: otherVariantId },
    ];
    const forward = yield* assembleCatalogSearchCodes({ ...twoProducts, skus: rows });
    const reverse = yield* assembleCatalogSearchCodes({ ...twoProducts, skus: rows.toReversed() });
    expect(forward).toEqual(reverse);
    expect(forward.map((entry) => [entry.productId, entry.variantId])).toEqual([
      [productId, variantId],
      [productId, otherVariantId],
      [otherProductId, otherVariantId],
    ]);
    expect(forward[0]?.codes.map((code) => ('comparisonKey' in code ? code.comparisonKey : code.digits))).toEqual([
      decomposed,
      composed,
    ]);
  }),
);

it.effect('accepts a family at the per-Product limit plus a neighbor and identifies the overflowing Product', () =>
  Effect.gen(function* perProductLimit() {
    const skus = Array.from({ length: 4097 }, (_, index) => {
      const code = `X-${index}`;
      return { ...reservedSku, code, displayCode: code, state: 'HISTORICAL' };
    });
    const neighbor = { ...reservedSku, productId: otherProductId, state: 'CURRENT', variantId: otherVariantId };
    const fits = yield* assembleCatalogSearchCodes({ ...twoProducts, skus: [neighbor, ...skus.slice(0, 4096)] });
    expect(fits.map(({ codes }) => codes.length)).toEqual([4096, 1]);
    const oversized = yield* Effect.flip(assembleCatalogSearchCodes({ ...twoProducts, skus: [neighbor, ...skus] }));
    expect(oversized).toMatchObject({ productId, reason: 'OVERSIZE' });
  }),
);

it.effect('applies the same independent Product limit to confirmed GTINs', () =>
  Effect.gen(function* gtinLimit() {
    const gtins = Array.from({ length: 4097 }, (_, index) => {
      const body = `123${index.toString().padStart(4, '0')}`;
      const sum = body
        .split('')
        .reduce((total, digit, position) => total + Number(digit) * (position % 2 === 0 ? 3 : 1), 0);
      return { ...cartonGtin, code: `${body}${(10 - (sum % 10)) % 10}`, state: 'CONFIRMED' };
    });
    const neighbor = {
      ...cartonGtin,
      packageDefinitionId: null,
      productId: otherProductId,
      state: 'CONFIRMED',
      variantId: otherVariantId,
    };
    const fits = yield* assembleCatalogSearchCodes({ ...twoProducts, gtins: [neighbor, ...gtins.slice(0, 4096)] });
    expect(fits.map(({ codes }) => codes.length)).toEqual([4096, 1]);
    const oversized = yield* Effect.flip(assembleCatalogSearchCodes({ ...twoProducts, gtins: [neighbor, ...gtins] }));
    expect(oversized).toMatchObject({ productId, reason: 'OVERSIZE' });
  }),
);

import { TrustedPrincipalContextSchema, defineDatabaseIdentityEnrollment } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { NodeCrypto } from '@effect/platform-node';
import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';
import { catalogSourceProductPageForScope } from '../../src/persistence/catalog-source-correlation.ts';
import { Effect, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { ProductSchema } from '../../shared/domain/product.ts';
import { readCatalogSourceProductPage } from '../../src/api/catalog-source-product-page.read.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const productId = '22222222-2222-4222-8222-222222222222';
const variantId = '33333333-3333-4333-8333-333333333333';
const at = '2026-11-30T00:00:00.000Z';
const productRef = {
  moduleId: 'commerce.catalog',
  resourceId: productId,
  resourceType: 'commerce.catalog.product',
  tenantId,
};
const product = Schema.decodeUnknownSync(ProductSchema)({
  catalogReady: false,
  createdAt: at,
  lifecycle: 'DRAFT',
  name: 'Container',
  productRef,
  revision: 1,
  updatedAt: at,
  variants: [
    {
      lifecycle: 'WORK_IN_PROGRESS',
      productRef,
      variantId,
      variantRef: {
        moduleId: 'commerce.catalog',
        resourceId: variantId,
        resourceType: 'commerce.catalog.variant',
        tenantId,
      },
    },
  ],
});
const source = { issuerId: 'fixture', recordNamespace: 'fixture-namespace', routeScope: 'fixture-route' };
const request = { ...source, limit: 1, offset: 0 };
const row = {
  ...source,
  actingPrincipalId: '44444444-4444-4444-8444-444444444444',
  actionInvocationId: '55555555-5555-4555-8555-555555555555',
  entityKind: 'PRODUCT',
  intentFingerprint: 'a'.repeat(64),
  mappingRevision: 'v1',
  productId,
  recordedAt: new Date(at),
  recordId: 'product:erpId:source-container',
  tenantId,
  variantId,
};
const readPage = (
  skus: readonly { readonly code: string; readonly productId: string; readonly variantId: string }[],
  texts: readonly {
    readonly description: string | null;
    readonly locale: string;
    readonly name: string | null;
    readonly productId: string;
  }[] = [],
) =>
  readCatalogSourceProductPage(request, {
    count: () => Effect.succeed(1),
    currentProducts: () => Effect.succeed(new Map([[productId, product]])),
    productTexts: () => Effect.succeed([...texts]),
    rows: () => Effect.succeed([row]),
    variantNames: () => Effect.succeed([]),
    variants: () =>
      Effect.succeed([{ ...row, entityKind: 'VARIANT', recordId: 'variant:variantId:source-realization' }]),
    variantSkus: () => Effect.succeed([...skus]),
  });

const scopedProductNamesScenario = Effect.gen(function* scopedProductNames() {
  const scope = {
    ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authContextRef: 'job:fixture-source-product-names:run:1',
      authMethod: 'system',
      principalId: row.actingPrincipalId,
      tenantId,
    })),
    correlationId: 'fixture-source-product-names',
  };
  let queries = 0;
  const database = yield* makeTestDatabase((statement, params) => {
    if (/^(?:BEGIN|COMMIT|ROLLBACK)$/u.test(statement)) {
      return Effect.succeed([]);
    }
    if (statement.startsWith('select current_user')) {
      return Effect.succeed([{ legal_entity_id: '', role: 'ontos_runtime', tenant_id: tenantId }]);
    }
    expect(statement).toContain('from "catalog"."product_localized_facts"');
    expect(statement).not.toContain('product_localized_fact_revisions');
    expect(statement).toContain('"product_localized_facts"."state" =');
    expect(statement).toContain('order by "catalog"."product_localized_facts"."locale" asc');
    expect(params).toEqual([tenantId, productId, 'SET']);
    queries += 1;
    expect(statement).toMatch(/^select "description", "locale", "name"/u);
    return Effect.succeed([
      { description: 'Popis z ABRA', locale: 'cs-CZ', name: 'Změněný název ABRA', productId },
      { description: null, locale: 'cs-cz', name: 'Historický zápis jazyka', productId },
    ]);
  });
  const result = yield* database.transaction((transaction) =>
    installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(
      Effect.flatMap((scoped) => catalogSourceProductPageForScope(scoped, scope)),
      Effect.flatMap((services) =>
        Effect.gen(function* currentNames() {
          expect(yield* services.productTexts([])).toEqual([]);
          return yield* services.productTexts([productId]);
        }),
      ),
    ),
  );
  expect(result).toEqual([
    { description: 'Popis z ABRA', locale: 'cs-CZ', name: 'Změněný název ABRA', productId },
    { description: null, locale: 'cs-cz', name: 'Historický zápis jazyka', productId },
  ]);
  expect(queries).toBe(1);
});

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('queries only Current loose-Variant assignments under the exact tenant and qualified source owner', () =>
    Effect.gen(function* scopedSkuQuery() {
      const scope = {
        ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
          authBindingId: '66666666-6666-4666-8666-666666666666',
          authContextRef: 'api-key:fixture-source-sku',
          authMethod: 'api_key',
          principalId: row.actingPrincipalId,
          tenantId,
        })),
        correlationId: 'fixture-source-sku',
      };
      let queries = 0;
      const database = yield* makeTestDatabase((statement, params) => {
        if (/^(?:BEGIN|COMMIT|ROLLBACK)$/u.test(statement)) {
          return Effect.succeed([]);
        }
        if (statement.startsWith('select current_user')) {
          return Effect.succeed([{ legal_entity_id: '', role: 'ontos_runtime', tenant_id: tenantId }]);
        }
        expect(statement).toContain('group by');
        expect(statement).toContain('inner join "catalog"."catalog_source_correlations"');
        expect(statement).toContain('"package_definition_id" is null');
        expect(statement).toContain(
          '"catalog_source_correlations"."product_id" = "catalog"."commercial_sku_reservations"."product_id"',
        );
        expect(statement).toContain(
          '"catalog_source_correlations"."variant_id" = "catalog"."commercial_sku_reservations"."variant_id"',
        );
        expect(params).toEqual([
          tenantId,
          'CURRENT',
          productId,
          'VARIANT',
          source.issuerId,
          source.routeScope,
          source.recordNamespace,
        ]);
        queries += 1;
        return Effect.succeed([
          {
            code: 'EXACT-SKU',
            previousProductId: null,
            previousSku: null,
            previousVariantId: null,
            productId,
            rootProductId: null,
            variantId,
          },
        ]);
      });
      const result = yield* database.transaction((transaction) =>
        installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(
          Effect.flatMap((scoped) => catalogSourceProductPageForScope(scoped, scope)),
          Effect.flatMap((services) => services.variantSkus(request, [productId])),
        ),
      );
      expect(result).toEqual([{ code: 'EXACT-SKU', productId, variantId }]);
      expect(queries).toBe(1);
    }),
  );

  suite.effect(
    'reads current Product texts only for the tenant and qualified page, without relabeling stored locales',
    () => scopedProductNamesScenario,
  );

  suite.effect('projects Product localized names separately from immutable creation text and Variant names', () =>
    Effect.gen(function* productLocalizedNames() {
      const result = yield* readPage(
        [],
        [
          { description: 'Nový popis', locale: 'cs-CZ', name: 'Změněný název ABRA', productId },
          { description: null, locale: 'cs-cz', name: 'Historický zápis jazyka', productId },
          { description: 'Description only', locale: 'en', name: null, productId },
          { description: 'Cizí popis', locale: 'de', name: 'Cizí produkt', productId: 'another-product' },
        ],
      );
      expect(result.items[0]?.localizedNames).toEqual([
        { locale: 'cs-CZ', name: 'Změněný název ABRA' },
        { locale: 'cs-cz', name: 'Historický zápis jazyka' },
      ]);
      // Every current locale with its description (null: a name only), a description-only locale included.
      expect(result.items[0]?.localizedDescriptions).toEqual([
        { description: 'Nový popis', locale: 'cs-CZ' },
        { locale: 'cs-cz' },
        { description: 'Description only', locale: 'en' },
      ]);
      expect(result.items[0]?.product.name).toBe('Container');
      expect(result.items[0]?.variantSources[0]?.localizedNames).toEqual([]);
      expect((yield* readPage([])).items[0]?.localizedNames).toEqual([]);
      expect((yield* readPage([])).items[0]?.localizedDescriptions).toEqual([]);
    }),
  );

  suite.effect('projects the assigned Current SKU separately from the literal qualified variant source key', () =>
    Effect.gen(function* currentSku() {
      const result = yield* readPage([{ code: '10799700040025', productId, variantId }]);
      expect(result.items[0]?.variantSources[0]).toMatchObject({
        sku: '10799700040025',
        source: { ...source, recordId: 'variant:variantId:source-realization' },
        variantId,
      });
    }),
  );

  suite.effect('does not fabricate a SKU from a source record and ignores another native owner', () =>
    Effect.gen(function* absentSku() {
      const absent = yield* readPage([]);
      expect(absent.items[0]?.variantSources[0]).not.toHaveProperty('sku');
      const otherProduct = yield* readPage([{ code: 'WRONG', productId: 'another-product', variantId }]);
      expect(otherProduct.items[0]?.variantSources[0]).not.toHaveProperty('sku');
      const otherVariant = yield* readPage([{ code: 'WRONG', productId, variantId: 'another-variant' }]);
      expect(otherVariant.items[0]?.variantSources[0]).not.toHaveProperty('sku');
    }),
  );

  suite.effect('fails unavailable rather than selecting the first of contradictory Current SKU assignments', () =>
    Effect.gen(function* ambiguousSku() {
      const result = yield* readPage([
        { code: 'SKU-A', productId, variantId },
        { code: 'SKU-B', productId, variantId },
      ]).pipe(Effect.result);
      expect(Result.isFailure(result)).toBe(true);
    }),
  );
});

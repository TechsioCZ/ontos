import type { OperationalScope, ReadServiceFactory, ScopedTransactionExecutor } from '@app/core-runtime';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import {
  and,
  asc,
  count,
  eq,
  getTableColumns,
  gt,
  ilike,
  inArray,
  isNotNull,
  isNull,
  notExists,
  or,
  sql,
} from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { Effect, Schema, Struct } from 'effect';
import { encode as encodeHex } from 'effect/encoding/Hex';

import { CreateProductResultSchema } from '../../shared/actions/create-product.ts';
import type { CreateProductPayload, CreateProductResult } from '../../shared/actions/create-product.ts';
import { CreateVariantPayloadSchema, CreateVariantResultSchema } from '../../shared/actions/create-variant.ts';
import type { CreateVariantPayload, CreateVariantResult } from '../../shared/actions/create-variant.ts';
import type { CatalogSourceCorrelation } from '../../shared/domain/catalog-source-correlation.ts';
import type { BindInitialVariantSourcePayload } from '../../shared/actions/bind-initial-variant-source.ts';
import { BindInitialVariantSourceResultSchema } from '../../shared/actions/bind-initial-variant-source.ts';
import { recoverCatalogActionResult } from '../api/catalog-action-result-recovery.ts';
import { ProductPersistenceConflict } from '../../shared/domain/product-errors.ts';
import {
  catalogResultSnapshots,
  catalogSourceCorrelations,
  commercialSkuAssignmentRevisions as handover,
  commercialSkuReservations,
  productLocalizedFacts,
  products,
  variantLocalizedFacts,
} from '../database/schema.ts';
import { CatalogPersistenceUnavailable } from './errors.ts';
import type { CatalogSourceProductPageRequest } from '../../shared/apis/catalog-source-product-page.ts';
import type { CatalogSourceProductsRequest } from '../../shared/apis/catalog-source-products.ts';
import { loadCurrentProducts, loadProductFacts } from './catalog-persistence.ts';
import { catalogSelectionEvidenceForScope } from './catalog-selection-evidence-service.ts';
import { catalogProductCreateFingerprint as fingerprint } from './catalog-source-product-intent.ts';
import { sourceRecordKey, sourceRecordsWhere } from './catalog-source-record-lookup.ts';
import { localizedFactsReadsForScope } from './localized-facts-reads.ts';

const sourceCorrelationConflict = () =>
  new ProductPersistenceConflict({
    code: 'product_persistence_conflict',
    conflict: 'ACTION_INVOCATION_ID',
    reason: 'Qualified source identity already has a different Catalog creation intent',
  });
const unavailable = (cause?: unknown) => {
  const failure = new CatalogPersistenceUnavailable({
    code: 'catalog_persistence_unavailable',
    reason: 'Catalog source correlation evidence is unavailable',
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { value: cause });
  }
  return failure;
};

/** Occurrence evidence changes the Core request identity, never the stable business create intent. */
const businessSourceCorrelation = <Source extends CatalogSourceCorrelation>(source: Source) =>
  Struct.omit(source, ['sourceOccurrenceId']);

const businessSourcePayload = <Payload extends { readonly sourceCorrelation?: CatalogSourceCorrelation }>(
  payload: Payload,
) =>
  payload.sourceCorrelation === undefined
    ? payload
    : { ...payload, sourceCorrelation: businessSourceCorrelation(payload.sourceCorrelation) };

/**
 * The create intent with the Product text the original create stated. The legacy name and description are not part
 * of a source record's identity: a source that re-sends an imported record with another text asks for the same
 * Product, and changes its text through the localized facts.
 */
const withOriginalText = (payload: CreateProductPayload, original: CreateProductResult['product']) => {
  const { description: _description, name: _name, ...intent } = payload;
  const restated: CreateProductPayload = { ...intent };
  if (original.name !== undefined) {
    Object.assign(restated, { name: original.name });
  }
  if (original.description !== undefined) {
    Object.assign(restated, { description: original.description });
  }
  return restated;
};

const variantFingerprint = (payload: CreateVariantPayload) =>
  Schema.encodeEffect(Schema.fromJsonString(CreateVariantPayloadSchema))(businessSourcePayload(payload)).pipe(
    Effect.map((encoded) => encodeHex(sha256(utf8ToBytes(encoded)))),
    Effect.mapError(unavailable),
  );
export const catalogSourceCorrelationForScope = (transaction: ScopedTransactionExecutor, scope: OperationalScope) => {
  const find = (source: CatalogSourceCorrelation, entityKind: 'PRODUCT' | 'VARIANT') =>
    transaction
      .select()
      .from(catalogSourceCorrelations)
      .where(
        and(
          eq(catalogSourceCorrelations.tenantId, scope.tenantId),
          eq(catalogSourceCorrelations.issuerId, source.issuerId),
          eq(catalogSourceCorrelations.routeScope, source.routeScope),
          eq(catalogSourceCorrelations.recordNamespace, source.recordNamespace),
          eq(catalogSourceCorrelations.entityKind, entityKind),
          eq(catalogSourceCorrelations.recordId, source.recordId),
        ),
      )
      .pipe(Effect.mapError(unavailable));
  /** What `readProductsAhead` found of each source record, or that it found none. */
  const productsAhead = new Map<string, typeof catalogSourceCorrelations.$inferSelect | undefined>();
  const createResults = (actionInvocationIds: readonly string[]) =>
    transaction
      .select()
      .from(catalogResultSnapshots)
      .where(
        and(
          eq(catalogResultSnapshots.tenantId, scope.tenantId),
          inArray(catalogResultSnapshots.actionInvocationId, [...actionInvocationIds]),
          eq(catalogResultSnapshots.actionKey, 'commerce.catalog.create-product'),
        ),
      )
      .pipe(Effect.mapError(unavailable));
  /** The kept results of the creations `readProductsAhead` found, by their invocation. PostgreSQL changes none. */
  const resultsAhead = new Map<string, typeof catalogResultSnapshots.$inferSelect>();
  /**
   * Reads the Product records of several creations in one statement, and the results of those made before in another.
   * Each record serves the first creation that asks for it; a second one of the same record asks PostgreSQL, because the
   * first may have written it since. No other call writes one meanwhile: every governed write holds the Tenant row until
   * it commits.
   */
  const readProducts = Effect.fn('CatalogSourceCorrelation.readProductsAhead')(function* readProducts(
    sources: readonly CatalogSourceCorrelation[],
  ) {
    const rows = yield* transaction
      .select()
      .from(catalogSourceCorrelations)
      .where(sourceRecordsWhere(scope.tenantId, 'PRODUCT', sources))
      .pipe(Effect.mapError(unavailable));
    const found = new Map(rows.map((row) => [sourceRecordKey(row), row]));
    // The record of another principal is a conflict, whatever its creation answered.
    const made = new Set(
      [...found.values()].flatMap((row) =>
        row.actingPrincipalId === scope.principalId ? [row.actionInvocationId] : [],
      ),
    );
    const results = made.size === 0 ? [] : yield* createResults([...made]);
    for (const key of sources.map(sourceRecordKey)) {
      productsAhead.set(key, found.get(key));
    }
    for (const result of results) {
      resultsAhead.set(result.actionInvocationId, result);
    }
  });
  const readProductsAhead = (payloads: readonly Pick<CreateProductPayload, 'sourceCorrelation'>[]) => {
    const sources = payloads.flatMap(({ sourceCorrelation }) =>
      sourceCorrelation === undefined ? [] : [sourceCorrelation],
    );
    // A new record needs the first statement alone; the second one replaces as many again as it finds.
    return { read: readProducts(sources), reads: 1, replaces: new Set(sources.map(sourceRecordKey)).size };
  };
  const findProduct = Effect.fnUntraced(function* findProduct(source: CatalogSourceCorrelation) {
    const key = sourceRecordKey(source);
    const ahead = productsAhead.get(key);
    if (productsAhead.delete(key)) {
      return ahead;
    }
    const [row] = yield* find(source, 'PRODUCT');
    return row;
  });
  const recoverProduct = Effect.fn('CatalogSourceCorrelation.recoverProduct')(function* recoverProduct(
    payload: CreateProductPayload,
  ) {
    if (payload.sourceCorrelation === undefined) {
      return null;
    }
    const row = yield* findProduct(payload.sourceCorrelation);
    if (row === undefined) {
      return null;
    }
    if (row.actingPrincipalId !== scope.principalId) {
      return yield* sourceCorrelationConflict();
    }
    const ahead = resultsAhead.get(row.actionInvocationId);
    const [snapshot] = ahead === undefined ? yield* createResults([row.actionInvocationId]) : [ahead];
    if (snapshot === undefined) {
      return yield* unavailable();
    }
    const result = yield* Schema.decodeUnknownEffect(CreateProductResultSchema)(snapshot.encodedResult).pipe(
      Effect.mapError(unavailable),
    );
    if (
      row.intentFingerprint !== (yield* fingerprint(payload)) &&
      row.intentFingerprint !== (yield* fingerprint(withOriginalText(payload, result.product)))
    ) {
      return yield* sourceCorrelationConflict();
    }
    if (
      result.businessOriginalCreateInvocationId !== undefined &&
      result.businessOriginalCreateInvocationId !== row.actionInvocationId
    ) {
      return yield* unavailable();
    }
    return { ...result, businessOriginalCreateInvocationId: row.actionInvocationId };
  });
  const captureProduct = Effect.fn('CatalogSourceCorrelation.captureProduct')(function* captureProduct(
    payload: CreateProductPayload,
    result: CreateProductResult,
    actionInvocationId: string,
  ) {
    const source = payload.sourceCorrelation;
    if (source === undefined) {
      return yield* Effect.void;
    }
    const common = {
      actingPrincipalId: scope.principalId,
      actionInvocationId,
      intentFingerprint: yield* fingerprint(payload),
      issuerId: source.issuerId,
      mappingRevision: source.mappingRevision,
      productId: result.product.productRef.resourceId,
      recordNamespace: source.recordNamespace,
      routeScope: source.routeScope,
      tenantId: scope.tenantId,
      variantId: result.variantId,
    };
    const rows = [
      { ...common, entityKind: 'PRODUCT', recordId: source.recordId },
      ...(source.initialVariantRecordId === undefined
        ? []
        : [{ ...common, entityKind: 'VARIANT', recordId: source.initialVariantRecordId }]),
    ];
    const inserted = yield* transaction
      .insert(catalogSourceCorrelations)
      .values(rows)
      .onConflictDoNothing()
      .returning()
      .pipe(Effect.mapError(unavailable));
    if (inserted.length !== rows.length) {
      return yield* sourceCorrelationConflict();
    }
    return yield* Effect.void;
  });
  const recoverVariant = Effect.fn('CatalogSourceCorrelation.recoverVariant')(function* recoverVariant(
    payload: CreateVariantPayload,
  ) {
    if (payload.sourceCorrelation === undefined) {
      return null;
    }
    const [row] = yield* find(payload.sourceCorrelation, 'VARIANT');
    if (row === undefined) {
      return null;
    }
    if (row.actingPrincipalId !== scope.principalId || row.intentFingerprint !== (yield* variantFingerprint(payload))) {
      return yield* sourceCorrelationConflict();
    }
    const [snapshot] = yield* transaction
      .select()
      .from(catalogResultSnapshots)
      .where(
        and(
          eq(catalogResultSnapshots.tenantId, scope.tenantId),
          eq(catalogResultSnapshots.actionInvocationId, row.actionInvocationId),
          eq(catalogResultSnapshots.actionKey, 'commerce.catalog.create-variant'),
        ),
      )
      .pipe(Effect.mapError(unavailable));
    if (snapshot === undefined) {
      return yield* unavailable();
    }
    const result = yield* Schema.decodeUnknownEffect(CreateVariantResultSchema)(snapshot.encodedResult).pipe(
      Effect.mapError(unavailable),
    );
    if (
      result.businessOriginalCreateInvocationId !== undefined &&
      result.businessOriginalCreateInvocationId !== row.actionInvocationId
    ) {
      return yield* unavailable();
    }
    return { ...result, businessOriginalCreateInvocationId: row.actionInvocationId };
  });
  const captureVariant = Effect.fn('CatalogSourceCorrelation.captureVariant')(function* captureVariant(
    payload: CreateVariantPayload,
    result: CreateVariantResult,
    actionInvocationId: string,
  ) {
    const source = payload.sourceCorrelation;
    if (source === undefined) {
      return yield* Effect.void;
    }
    const inserted = yield* transaction
      .insert(catalogSourceCorrelations)
      .values({
        ...businessSourceCorrelation(source),
        actingPrincipalId: scope.principalId,
        actionInvocationId,
        entityKind: 'VARIANT',
        intentFingerprint: yield* variantFingerprint(payload),
        productId: result.variant.productRef.resourceId,
        tenantId: scope.tenantId,
        variantId: result.variant.variantId,
      })
      .onConflictDoNothing()
      .returning()
      .pipe(Effect.mapError(unavailable));
    if (inserted.length !== 1) {
      return yield* sourceCorrelationConflict();
    }
    return yield* Effect.void;
  });
  const bindInitialVariant = Effect.fn('CatalogSourceCorrelation.bindInitialVariant')(function* bindInitialVariant(
    payload: BindInitialVariantSourcePayload,
  ) {
    const [product] = yield* find(payload.productSource, 'PRODUCT');
    if (
      product === undefined ||
      product.actionInvocationId !== payload.expectedCreateInvocationId ||
      product.mappingRevision !== payload.productSource.mappingRevision
    ) {
      return yield* sourceCorrelationConflict();
    }
    const result = {
      originalCreateInvocationId: product.actionInvocationId,
      productId: product.productId,
      variantId: product.variantId,
    };
    const inserted = yield* transaction
      .insert(catalogSourceCorrelations)
      .values({ ...product, entityKind: 'VARIANT', recordId: payload.initialVariantRecordId })
      .onConflictDoNothing()
      .returning()
      .pipe(Effect.mapError(unavailable));
    if (inserted.length === 1) {
      return { ...result, changed: true };
    }
    const source = { ...payload.productSource, recordId: payload.initialVariantRecordId };
    const [existing] = yield* find(source, 'VARIANT');
    if (
      existing === undefined ||
      existing.productId !== product.productId ||
      existing.variantId !== product.variantId ||
      existing.actionInvocationId !== product.actionInvocationId
    ) {
      return yield* sourceCorrelationConflict();
    }
    return { ...result, changed: false };
  });
  return {
    bindInitialVariant,
    captureProduct,
    captureVariant,
    find,
    readProductsAhead,
    recoverProduct,
    recoverVariant,
  };
};

const sourceRecordPredicate = (input: CatalogSourceProductsRequest) => {
  if (input.operation === 'LOOKUP') {
    return eq(catalogSourceCorrelations.recordId, input.recordId);
  }
  return input.afterRecordId === undefined ? undefined : gt(catalogSourceCorrelations.recordId, input.afterRecordId);
};

type SourceQualifier = Pick<CatalogSourceProductsRequest, 'issuerId' | 'recordNamespace' | 'routeScope'>;

/** The Variant correlations of these Products within one qualified source scope. */
const sourceVariantsForScope =
  (transaction: Parameters<ReadServiceFactory<void>>[0], tenantId: string) =>
  (input: SourceQualifier, productIds: readonly string[]) =>
    productIds.length === 0
      ? Effect.succeed([])
      : transaction
          .select()
          .from(catalogSourceCorrelations)
          .where(
            and(
              eq(catalogSourceCorrelations.tenantId, tenantId),
              eq(catalogSourceCorrelations.issuerId, input.issuerId),
              eq(catalogSourceCorrelations.routeScope, input.routeScope),
              eq(catalogSourceCorrelations.recordNamespace, input.recordNamespace),
              eq(catalogSourceCorrelations.entityKind, 'VARIANT'),
              inArray(catalogSourceCorrelations.productId, [...productIds]),
            ),
          )
          .orderBy(asc(catalogSourceCorrelations.recordId))
          .pipe(Effect.mapError(unavailable));

export const catalogSourceProductsForScope = (
  transaction: Parameters<ReadServiceFactory<void>>[0],
  scope: Parameters<ReadServiceFactory<void>>[1],
) => {
  const { currentProduct, currentVariant } = localizedFactsReadsForScope(transaction, scope);
  return Effect.succeed({
    currentProduct,
    currentVariant,
    /** The Products themselves: this read states no readiness, so it assesses no selection and takes no lock. */
    products: (productIds: readonly string[]) => loadProductFacts(transaction, scope.tenantId, productIds),
    rows: (input: CatalogSourceProductsRequest) =>
      transaction
        .select()
        .from(catalogSourceCorrelations)
        .where(
          and(
            eq(catalogSourceCorrelations.tenantId, scope.tenantId),
            eq(catalogSourceCorrelations.issuerId, input.issuerId),
            eq(catalogSourceCorrelations.routeScope, input.routeScope),
            eq(catalogSourceCorrelations.recordNamespace, input.recordNamespace),
            eq(catalogSourceCorrelations.entityKind, input.operation === 'LIST' ? 'PRODUCT' : input.entityKind),
            sourceRecordPredicate(input),
          ),
        )
        .orderBy(asc(catalogSourceCorrelations.recordId))
        .limit(input.operation === 'LIST' ? input.limit + 1 : 1)
        .pipe(Effect.mapError(unavailable)),
    variants: sourceVariantsForScope(transaction, scope.tenantId),
  });
};

/** `%`, `_` and the escape character itself match literally inside a LIKE pattern. */
export const containsPattern = (text: string) => {
  const literal = text.replaceAll(/[\\%_]/gu, String.raw`\$&`);
  return `%${literal}%`;
};

// Search and projection must agree on which codes the source owns. Neither a package barcode nor a
// previous assignment identifies the variant to update after an ERP restore.
const skuVariant = and(
  eq(catalogSourceCorrelations.tenantId, commercialSkuReservations.tenantId),
  eq(catalogSourceCorrelations.productId, commercialSkuReservations.productId),
  eq(catalogSourceCorrelations.variantId, commercialSkuReservations.variantId),
);
const predecessor = alias(catalogSourceCorrelations, 'previous_source');
const sameSourcePredecessor = and(
  eq(predecessor.tenantId, handover.tenantId),
  eq(predecessor.productId, handover.previousSourceProductId),
  eq(predecessor.variantId, handover.previousSourceVariantId),
  eq(predecessor.entityKind, catalogSourceCorrelations.entityKind),
  eq(predecessor.issuerId, catalogSourceCorrelations.issuerId),
  eq(predecessor.recordNamespace, catalogSourceCorrelations.recordNamespace),
  eq(predecessor.routeScope, catalogSourceCorrelations.routeScope),
  eq(predecessor.actingPrincipalId, catalogSourceCorrelations.actingPrincipalId),
);
const currentSourceSku = (tenantId: string, input: CatalogSourceProductPageRequest, selection: SQL) =>
  and(
    eq(commercialSkuReservations.tenantId, tenantId),
    eq(commercialSkuReservations.state, 'CURRENT'),
    isNull(commercialSkuReservations.packageDefinitionId),
    selection,
    eq(catalogSourceCorrelations.entityKind, 'VARIANT'),
    eq(catalogSourceCorrelations.issuerId, input.issuerId),
    eq(catalogSourceCorrelations.routeScope, input.routeScope),
    eq(catalogSourceCorrelations.recordNamespace, input.recordNamespace),
  );

const sourceProductsMatching = (
  transaction: Parameters<ReadServiceFactory<void>>[0],
  tenantId: string,
  input: CatalogSourceProductPageRequest,
) =>
  and(
    // Keep the original creation receipts for audit and exact lookup, not as a second item in the current feed.
    notExists(
      transaction
        .select({ previous: handover.previousSourceVariantId })
        .from(handover)
        .where(
          and(
            // Only continued records count: their partial index holds a few rows, the table every SKU assignment.
            isNotNull(handover.previousSourceVariantId),
            eq(handover.tenantId, catalogSourceCorrelations.tenantId),
            eq(handover.previousSourceProductId, catalogSourceCorrelations.productId),
            eq(handover.previousSourceVariantId, catalogSourceCorrelations.variantId),
          ),
        ),
    ),
    eq(catalogSourceCorrelations.tenantId, tenantId),
    eq(catalogSourceCorrelations.issuerId, input.issuerId),
    eq(catalogSourceCorrelations.routeScope, input.routeScope),
    eq(catalogSourceCorrelations.recordNamespace, input.recordNamespace),
    eq(catalogSourceCorrelations.entityKind, 'PRODUCT'),
    input.productIds === undefined ? undefined : inArray(catalogSourceCorrelations.productId, [...input.productIds]),
    // Use the source correlation primary key for both kinds. The outer query pages complete parents, even if
    // several of their variants matched. Both sides are qualified: another issuer's key must not select a parent.
    input.sourceRecordIds === undefined
      ? undefined
      : inArray(
          catalogSourceCorrelations.productId,
          transaction
            .select({ productId: catalogSourceCorrelations.productId })
            .from(catalogSourceCorrelations)
            .where(
              and(
                eq(catalogSourceCorrelations.tenantId, tenantId),
                eq(catalogSourceCorrelations.issuerId, input.issuerId),
                eq(catalogSourceCorrelations.routeScope, input.routeScope),
                eq(catalogSourceCorrelations.recordNamespace, input.recordNamespace),
                inArray(catalogSourceCorrelations.entityKind, ['PRODUCT', 'VARIANT']),
                inArray(catalogSourceCorrelations.recordId, [...input.sourceRecordIds]),
              ),
            ),
        ),
    input.search === undefined
      ? undefined
      : or(
          inArray(
            catalogSourceCorrelations.productId,
            transaction
              .select({ productId: products.productId })
              .from(products)
              .where(
                and(
                  eq(products.tenantId, tenantId),
                  or(
                    ilike(products.name, containsPattern(input.search)),
                    ilike(products.description, containsPattern(input.search)),
                  ),
                ),
              ),
          ),
          inArray(
            catalogSourceCorrelations.productId,
            transaction
              .select({ productId: commercialSkuReservations.productId })
              .from(commercialSkuReservations)
              .innerJoin(catalogSourceCorrelations, skuVariant)
              .where(
                currentSourceSku(
                  tenantId,
                  input,
                  ilike(commercialSkuReservations.displayCode, containsPattern(input.search)),
                ),
              ),
          ),
        ),
  );
const onlyTotal = (rows: readonly { readonly total: number }[]) =>
  rows.length === 1 && rows[0] !== undefined ? Effect.succeed(rows[0].total) : Effect.fail(unavailable());

/** The total of the feed alone, for a page past its end: such a page has no row to carry the total. */
const sourceProductTotal = (
  transaction: Parameters<ReadServiceFactory<void>>[0],
  tenantId: string,
  input: CatalogSourceProductPageRequest,
) =>
  transaction
    .select({ total: count() })
    .from(catalogSourceCorrelations)
    .where(sourceProductsMatching(transaction, tenantId, input))
    .pipe(Effect.mapError(unavailable), Effect.flatMap(onlyTotal));

/** One page and the total from one pass over the feed. Only the keys are counted and paged, not the whole rows. */
const sourceProductPage = Effect.fn('CatalogSourceCorrelation.sourceProductPage')(function* sourceProductPage(
  transaction: Parameters<ReadServiceFactory<void>>[0],
  tenantId: string,
  input: CatalogSourceProductPageRequest,
) {
  const paged = transaction
    .select({
      recordId: catalogSourceCorrelations.recordId,
      total: sql<number>`(count(*) over ())::int`.as('total'),
    })
    .from(catalogSourceCorrelations)
    .where(sourceProductsMatching(transaction, tenantId, input))
    .orderBy(asc(catalogSourceCorrelations.recordId))
    .limit(input.limit)
    .offset(input.offset)
    .as('paged');
  const found = yield* transaction
    .select({ row: getTableColumns(catalogSourceCorrelations), total: paged.total })
    .from(catalogSourceCorrelations)
    .innerJoin(paged, eq(paged.recordId, catalogSourceCorrelations.recordId))
    .where(
      and(
        eq(catalogSourceCorrelations.tenantId, tenantId),
        eq(catalogSourceCorrelations.issuerId, input.issuerId),
        eq(catalogSourceCorrelations.routeScope, input.routeScope),
        eq(catalogSourceCorrelations.recordNamespace, input.recordNamespace),
        eq(catalogSourceCorrelations.entityKind, 'PRODUCT'),
      ),
    )
    .orderBy(asc(catalogSourceCorrelations.recordId))
    .pipe(Effect.mapError(unavailable));
  const [first] = found;
  if (first !== undefined) {
    return { rows: found.map(({ row }) => row), total: first.total };
  }
  return { rows: [], total: input.offset === 0 ? 0 : yield* sourceProductTotal(transaction, tenantId, input) };
});

/**
 * A page of the source products of one qualified scope, ordered by source record id, with the total of the
 * same predicate. Matching several current variant SKUs still selects the parent only once.
 */
export const catalogSourceProductPageForScope = (
  transaction: Parameters<ReadServiceFactory<void>>[0],
  scope: Parameters<ReadServiceFactory<void>>[1],
) =>
  Effect.succeed({
    /** The page states each Product's readiness, assessed and its Variants locked for the whole page together. */
    currentProducts: (productIds: readonly string[]) =>
      loadCurrentProducts(
        transaction,
        scope,
        productIds,
        catalogSelectionEvidenceForScope(transaction, scope, undefined, 'TOGETHER'),
      ),
    page: (input: CatalogSourceProductPageRequest) => sourceProductPage(transaction, scope.tenantId, input),
    // Only current SET facts of the already-qualified page products (a removed locale has no texts); a locale may hold a
    // name, a description or both.
    productTexts: (productIds: readonly string[]) =>
      productIds.length === 0
        ? Effect.succeed([])
        : transaction
            .select({
              description: productLocalizedFacts.description,
              locale: productLocalizedFacts.locale,
              name: productLocalizedFacts.name,
              productId: productLocalizedFacts.productId,
            })
            .from(productLocalizedFacts)
            .where(
              and(
                eq(productLocalizedFacts.tenantId, scope.tenantId),
                inArray(productLocalizedFacts.productId, [...productIds]),
                eq(productLocalizedFacts.state, 'SET'),
              ),
            )
            .orderBy(asc(productLocalizedFacts.locale))
            .pipe(Effect.mapError(unavailable)),
    // Only Current loose-Variant codes of the already-qualified source, never package or historical codes.
    variantSkus: (input: CatalogSourceProductPageRequest, productIds: readonly string[]) =>
      productIds.length === 0
        ? Effect.succeed([])
        : transaction
            .select({
              code: commercialSkuReservations.displayCode,
              previousProductId: predecessor.productId,
              previousSku: handover.displayCode,
              previousVariantId: predecessor.variantId,
              productId: commercialSkuReservations.productId,
              rootProductId: handover.sourceRootProductId,
              variantId: commercialSkuReservations.variantId,
            })
            .from(commercialSkuReservations)
            .innerJoin(catalogSourceCorrelations, skuVariant)
            // The approved link is to the Variant, not to its mutable SKU. Recheck the old record's source scope.
            .leftJoin(
              handover,
              and(
                eq(handover.tenantId, commercialSkuReservations.tenantId),
                eq(handover.productId, commercialSkuReservations.productId),
                eq(handover.variantId, commercialSkuReservations.variantId),
                isNotNull(handover.previousSourceVariantId),
              ),
            )
            .leftJoin(predecessor, sameSourcePredecessor)
            .where(
              currentSourceSku(scope.tenantId, input, inArray(commercialSkuReservations.productId, [...productIds])),
            )
            .groupBy(
              commercialSkuReservations.displayCode,
              commercialSkuReservations.productId,
              commercialSkuReservations.variantId,
              predecessor.productId,
              predecessor.variantId,
              handover.displayCode,
              handover.sourceRootProductId,
            )
            .pipe(
              Effect.mapError(unavailable),
              Effect.map((rows) =>
                rows.map(({ previousProductId, previousSku, previousVariantId, rootProductId, ...sku }) =>
                  previousProductId !== null &&
                  previousSku !== null &&
                  previousVariantId !== null &&
                  rootProductId !== null
                    ? {
                        ...sku,
                        sourceContinuation: { previousProductId, previousSku, previousVariantId, rootProductId },
                      }
                    : sku,
                ),
              ),
            ),
    // The current names of every Variant of the page's products in one read (the primary key leads with them).
    variantNames: (productIds: readonly string[]) =>
      productIds.length === 0
        ? Effect.succeed([])
        : transaction
            .select({
              locale: variantLocalizedFacts.locale,
              name: variantLocalizedFacts.name,
              variantId: variantLocalizedFacts.variantId,
            })
            .from(variantLocalizedFacts)
            .where(
              and(
                eq(variantLocalizedFacts.tenantId, scope.tenantId),
                inArray(variantLocalizedFacts.productId, [...productIds]),
                eq(variantLocalizedFacts.state, 'SET'),
              ),
            )
            .pipe(Effect.mapError(unavailable)),
    variants: sourceVariantsForScope(transaction, scope.tenantId),
  });

export const catalogInitialVariantSourceRecoveryForScope = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
) => ({
  recover: (actionInvocationId: string) =>
    recoverCatalogActionResult(
      transaction,
      scope,
      { actionInvocationId, actionKey: 'commerce.catalog.bind-initial-variant-source', schemaVersion: 1 },
      {
        decode: Schema.decodeUnknownEffect(BindInitialVariantSourceResultSchema),
      },
    ),
});

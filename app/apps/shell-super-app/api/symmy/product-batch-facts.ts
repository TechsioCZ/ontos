import { CatalogCategorySourceRequestSchema } from '@app/catalog/api/catalog-category-source';
import { executeCatalogCategorySourceWithAuthorization } from '@app/catalog/api/catalog-category-source-client';
import { CatalogSourceProductsRequestSchema } from '@app/catalog/api/catalog-source-products';
import type { CatalogSourceProductsResponse } from '@app/catalog/api/catalog-source-products';
import type { ProductVariantLifecycle as VariantLifecycle } from '@app/catalog/domain/product';
import { executeCatalogSourceProductsWithAuthorization } from '@app/catalog/api/catalog-source-products-client';
import { executeProductImportStateWithAuthorization } from '@app/catalog/api/product-import-state-client';
import { ProductUnitsByCodeRequestSchema } from '@app/catalog/api/product-units-by-code';
import { executeProductUnitsByCodeWithAuthorization } from '@app/catalog/api/product-units-by-code-client';
import { ValidGtinCodeSchema } from '@app/catalog/api/confirm-gtin-action';
import { VariantGtinAssignmentsRequestSchema } from '@app/catalog/api/variant-gtin-assignments';
import { executeVariantGtinAssignmentsWithAuthorization } from '@app/catalog/api/variant-gtin-assignments-client';
import { executePriceGroupSourceAssociationsWithAuthorization } from '@app/price-group-catalog/api/client';
import { symmyCategorySourceRecordId, symmyNamedSourceRecordId } from '@app/shared-contracts/symmy';
import { decodeSymmyGtinCandidate } from '@app/symmy-integration/symmy-internal-contracts';
import type {
  SymmyProductCatalogFacts,
  SymmyProductPriceGroupFacts,
  SymmyProductRows,
} from '@app/symmy-integration/symmy-internal-contracts';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { Array as EffectArray, Effect, Option, Redacted, Schema } from 'effect';
import type { Types } from 'effect';

import { forEachOwnerRead } from './bounded-owner-reads.ts';
import { symmyUnavailableProblem } from './contract.ts';
import type { SymmyIngressProblem } from './contract.ts';
import {
  acquireSymmyReadAssertion,
  mapSymmyOwnerReadProblem,
  priceGroupCatalogAudience,
  requireRouteRead,
  routeAllows,
} from './source-read-projections.ts';
import type { SymmySourceReadScope } from './source-read-projections.ts';
import type { SymmyIngressAdmission } from './transport.ts';

type RequestIdentifier = Effect.Effect<string, typeof symmyUnavailableProblem>;

const priceGroupModule = 'pricing.price-group-catalog';

/** The distinct price group codes the products name, in the order they first appear. */
const namedPriceGroupCodes = (products: SymmyProductRows): readonly string[] => [
  ...new Set(
    products.flatMap(({ variants }) =>
      variants.flatMap(({ prices }) => prices.flatMap(({ priceGroupCode }) => priceGroupCode ?? [])),
    ),
  ),
];

export interface ProductBatchFactsInput {
  readonly admission: SymmyIngressAdmission;
  readonly products: SymmyProductRows;
  /** The scope of the products route: the issuer, namespace and source route of the price lists it may name. */
  readonly routeScope: SymmySourceReadScope;
}

export interface ProductCatalogFactsInput extends ProductBatchFactsInput {
  /**
   * The scope of the categories route of the same principal, whose source the ERP category ids name; none when it is
   * not enrolled. It is read only for products that name categories, and after every company read of this route.
   */
  readonly categoriesScope: Effect.Effect<Option.Option<SymmySourceReadScope>, SymmyIngressProblem>;
}

/**
 * Resolves each price group code of the products to the price list this route's own source created under that
 * code (its source association with the route's issuer, namespace and source route). A code no such list answers
 * to has no fact, and the price that names it ends unsupported instead of reaching an owner. Naming a code needs
 * the route to enroll the association read (403 without it).
 */
export const readSymmyProductPriceGroupFacts = Effect.fn('SymmyProductBatch.priceGroupFacts')(function* groupFacts(
  input: ProductBatchFactsInput,
  newRequestIdentifier: RequestIdentifier,
): Effect.fn.Return<SymmyProductPriceGroupFacts, SymmyIngressProblem> {
  const { admission, products, routeScope } = input;
  const codes = namedPriceGroupCodes(products);
  if (codes.length === 0) {
    return [];
  }
  yield* requireRouteRead(
    routeScope,
    priceGroupModule,
    'pricing.price-group-catalog.api.price-group-source-associations',
  );
  const routeId = routeScope.sourceRouteId ?? routeScope.routeId;
  const facts = yield* forEachOwnerRead(
    codes.filter((code) => code === code.trim()),
    Effect.fn('SymmyProductBatch.priceGroupFact')(function* readCode(code: string) {
      const assertion = yield* acquireSymmyReadAssertion(admission, priceGroupCatalogAudience);
      const page = yield* executePriceGroupSourceAssociationsWithAuthorization(
        {
          issuer: routeScope.issuerId,
          limit: 2,
          namespace: routeScope.sourceNamespace,
          offset: 0,
          recordKey: code,
          routeId,
        },
        `Bearer ${Redacted.value(assertion.assertion)}`,
        yield* newRequestIdentifier,
        { baseUrl: assertion.apiBaseUrl, compositionRevision: assertion.compositionRevision },
      ).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
      const [association] = page.associations;
      return page.count === 1 &&
        page.associations.length === 1 &&
        association !== undefined &&
        association.sourceCorrelation.recordKey === code &&
        association.sourceCorrelation.issuer === routeScope.issuerId &&
        association.sourceCorrelation.namespace === routeScope.sourceNamespace &&
        association.sourceCorrelation.routeId === routeId &&
        association.priceGroupRef.tenantId === routeScope.tenantId
        ? Option.some({ code, priceGroupRef: association.priceGroupRef })
        : Option.none();
    }),
  );
  return facts.flatMap((fact) => (Option.isSome(fact) ? [fact.value] : []));
});

const catalogModule = 'commerce.catalog';
const sourceProductsRead = 'commerce.catalog.api.catalog-source-products';

type CatalogSource = Pick<SymmyProductCatalogFacts, 'issuerId' | 'recordNamespace' | 'routeScope'>;

const digest = (value: string) => Effect.succeed(bytesToHex(sha256(utf8ToBytes(value))));

const sameSource = (left: CatalogSource, right: CatalogSource) =>
  left.issuerId === right.issuerId &&
  left.recordNamespace === right.recordNamespace &&
  left.routeScope === right.routeScope;

type HeldItem = CatalogSourceProductsResponse['items'][number];

const heldFacts = (
  {
    lifecycles,
    product,
  }: { readonly lifecycles: ReadonlyMap<string, VariantLifecycle>; readonly product: HeldItem['product'] },
  item: HeldItem,
): SymmyProductCatalogFacts['products'][number] => {
  const facts: Types.Mutable<SymmyProductCatalogFacts['products'][number]> = {
    createInvocationId: item.originalActionInvocationId,
    initialVariantId: item.variantId,
    lifecycle: product.lifecycle,
    productRef: product.productRef,
    recordId: item.source.recordId,
    revision: product.revision,
    variants: item.variantSources.flatMap(({ source, variantId }) => {
      const lifecycle = lifecycles.get(variantId);
      return lifecycle === undefined ? [] : [{ lifecycle, recordId: source.recordId, variantId }];
    }),
  };
  if (product.description !== undefined) {
    facts.description = product.description;
  }
  if (product.name !== undefined) {
    facts.name = product.name;
  }
  return facts;
};

/** What Catalog answered for one source product record, or the refusal of an answer about anything else. */
const heldProduct = (
  answer: CatalogSourceProductsResponse,
  asked: CatalogSource & { readonly recordId: string; readonly tenantId: string },
) => {
  const [item] = answer.items;
  if (answer.outcome === 'NOT_FOUND' && item === undefined) {
    return Effect.succeed(Option.none<SymmyProductCatalogFacts['products'][number]>());
  }
  const current =
    item === undefined
      ? undefined
      : {
          lifecycles: new Map<string, VariantLifecycle>(
            item.product.variants.map(({ lifecycle, variantId }) => [variantId, lifecycle]),
          ),
          product: item.product,
        };
  return answer.outcome === 'FOUND' &&
    answer.items.length === 1 &&
    item !== undefined &&
    current !== undefined &&
    item.entityKind === 'PRODUCT' &&
    item.source.recordId === asked.recordId &&
    item.product.productRef.tenantId === asked.tenantId &&
    sameSource(item.source, asked) &&
    item.variantSources.every(
      ({ source, variantId }) => sameSource(source, asked) && current.lifecycles.has(variantId),
    ) &&
    item.variantSources.some(({ variantId }) => variantId === item.variantId)
    ? Effect.succeed(Option.some(heldFacts(current, item)))
    : Effect.fail(symmyUnavailableProblem);
};

type HeldFacts = SymmyProductCatalogFacts['products'][number];

const productImportStateRead = 'commerce.catalog.api.product-import-state';
const categorySourceRead = 'commerce.catalog.api.catalog-category-source';
const unitsByCodeRead = 'commerce.catalog.api.product-units-by-code';
const gtinAssignmentsRead = 'commerce.catalog.api.variant-gtin-assignments';
const assignmentProductsPerRead = 100;
const unitCodesPerRead = 100;
const gtinsPerRead = 500;

const readRequestOptions = Effect.fn('SymmyProductBatch.readOptions')(function* readOptions(
  admission: SymmyIngressAdmission,
  newRequestIdentifier: RequestIdentifier,
  legalEntityId?: string,
) {
  const assertion = yield* acquireSymmyReadAssertion(admission, 'catalog', legalEntityId);
  return {
    authorization: `Bearer ${Redacted.value(assertion.assertion)}`,
    options: { baseUrl: assertion.apiBaseUrl, compositionRevision: assertion.compositionRevision },
    requestId: yield* newRequestIdentifier,
  };
});

/** Everything a re-import of a held product compares with and fences its writes on. */
const withImportState = Effect.fn('SymmyProductBatch.importState')(function* importState(
  admission: SymmyIngressAdmission,
  held: HeldFacts,
  newRequestIdentifier: RequestIdentifier,
) {
  const request = yield* readRequestOptions(admission, newRequestIdentifier);
  const state = yield* executeProductImportStateWithAuthorization(
    { productRef: held.productRef },
    request.authorization,
    request.requestId,
    request.options,
  ).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
  if (!('variants' in state) || state.productRef.resourceId !== held.productRef.resourceId) {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  return { ...held, importState: state };
});

/** The direct categories of the held products, whoever assigned them. */
const withAssignments = Effect.fn('SymmyProductBatch.categoryAssignments')(function* assignments(
  admission: SymmyIngressAdmission,
  held: readonly HeldFacts[],
  newRequestIdentifier: RequestIdentifier,
) {
  const answers = yield* Effect.forEach(
    EffectArray.chunksOf(held, assignmentProductsPerRead),
    Effect.fn('SymmyProductBatch.assignmentPage')(function* readPage(page: readonly HeldFacts[]) {
      const request = yield* Schema.decodeUnknownEffect(CatalogCategorySourceRequestSchema)({
        operation: 'ASSIGNMENTS',
        productRefs: page.map(({ productRef }) => productRef),
      }).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyUnavailableProblem)));
      const read = yield* readRequestOptions(admission, newRequestIdentifier);
      const answer = yield* executeCatalogCategorySourceWithAuthorization(
        request,
        read.authorization,
        read.requestId,
        read.options,
      ).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
      return answer.operation === 'ASSIGNMENTS' ? answer.products : yield* Effect.fail(symmyUnavailableProblem);
    }),
    { concurrency: 1 },
  );
  const byProduct = new Map(
    answers.flat().map(({ categoryRefs, productRef }) => [productRef.resourceId, categoryRefs]),
  );
  return held.map((product) => {
    const categoryRefs = byProduct.get(product.productRef.resourceId);
    const facts: Types.Mutable<HeldFacts> = { ...product };
    if (categoryRefs !== undefined) {
      facts.categoryRefs = categoryRefs;
    }
    return facts;
  });
});

type GtinAssignments = NonNullable<HeldFacts['gtins']>;

/** The GTINs the rows state that Catalog can hold at all; any other candidate is refused by its own effect. */
const statedGtins = Effect.fn('SymmyProductBatch.statedGtins')(function* stated(products: SymmyProductRows) {
  const candidates = products.flatMap(({ variants }) =>
    variants.flatMap(({ gtin }) => (gtin === undefined ? [] : [gtin.candidateJson])),
  );
  const decoded = yield* Effect.forEach(
    candidates,
    (candidate) =>
      decodeSymmyGtinCandidate(candidate).pipe(
        Effect.map(Schema.decodeUnknownOption(ValidGtinCodeSchema)),
        Effect.catchTag('SchemaError', () => Effect.fail(symmyUnavailableProblem)),
      ),
    { concurrency: 1 },
  );
  return [...new Set(decoded.flatMap((code) => Option.toArray(code)))];
});

/**
 * The GTINs attributed to the Variants of the held products, retired ones included, and the assignments of the codes
 * the rows state, whichever Variant holds them.
 */
const withGtins = Effect.fn('SymmyProductBatch.gtins')(function* gtins(
  admission: SymmyIngressAdmission,
  held: readonly HeldFacts[],
  input: { readonly codes: readonly string[]; readonly legalEntityId: string; readonly tenantId: string },
  newRequestIdentifier: RequestIdentifier,
): Effect.fn.Return<
  { readonly gtinCodes: GtinAssignments; readonly products: readonly HeldFacts[] },
  SymmyIngressProblem
> {
  const variantRefs = held.flatMap(({ variants }) =>
    variants.map(({ variantId }) => ({
      moduleId: 'commerce.catalog' as const,
      resourceId: variantId,
      resourceType: 'commerce.catalog.variant' as const,
      tenantId: input.tenantId,
    })),
  );
  const variantPages = EffectArray.chunksOf(variantRefs, gtinsPerRead);
  const codePages = EffectArray.chunksOf(input.codes, gtinsPerRead);
  const answers = yield* Effect.forEach(
    Array.from({ length: Math.max(variantPages.length, codePages.length) }, (_, page) => ({
      codes: codePages[page] ?? [],
      variantRefs: variantPages[page] ?? [],
    })),
    Effect.fn('SymmyProductBatch.gtinPage')(function* readPage(page) {
      const request = yield* Schema.decodeUnknownEffect(VariantGtinAssignmentsRequestSchema)(page).pipe(
        Effect.catchTag('SchemaError', () => Effect.fail(symmyUnavailableProblem)),
      );
      const read = yield* readRequestOptions(admission, newRequestIdentifier, input.legalEntityId);
      const answer = yield* executeVariantGtinAssignmentsWithAuthorization(
        request,
        read.authorization,
        read.requestId,
        read.options,
      ).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
      return 'assignments' in answer ? answer.assignments : yield* Effect.fail(symmyUnavailableProblem);
    }),
    { concurrency: 1 },
  );
  const assignments = answers.flat();
  const stated = new Set(input.codes);
  return {
    gtinCodes: [
      ...new Map(
        assignments.flatMap((assignment) => (stated.has(assignment.code) ? [[assignment.code, assignment]] : [])),
      ).values(),
    ],
    products: held.map((product) => {
      const own = new Set(product.variants.map(({ variantId }) => variantId));
      return { ...product, gtins: assignments.filter(({ variantRef }) => own.has(variantRef.resourceId)) };
    }),
  };
});

/** The Units the measure unit codes of the rows name; a code Catalog does not know is absent. */
const readUnits = Effect.fn('SymmyProductBatch.units')(function* units(
  admission: SymmyIngressAdmission,
  codes: readonly string[],
  newRequestIdentifier: RequestIdentifier,
) {
  const answers = yield* Effect.forEach(
    EffectArray.chunksOf(codes, unitCodesPerRead),
    Effect.fn('SymmyProductBatch.unitPage')(function* readPage(page: readonly string[]) {
      const request = yield* Schema.decodeUnknownEffect(ProductUnitsByCodeRequestSchema)({ codes: page }).pipe(
        Effect.catchTag('SchemaError', () => Effect.fail(symmyUnavailableProblem)),
      );
      const read = yield* readRequestOptions(admission, newRequestIdentifier);
      const answer = yield* executeProductUnitsByCodeWithAuthorization(
        request,
        read.authorization,
        read.requestId,
        read.options,
      ).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
      return 'units' in answer ? answer.units : yield* Effect.fail(symmyUnavailableProblem);
    }),
    { concurrency: 1 },
  );
  return answers.flat();
});

type FoundCategory = NonNullable<SymmyProductCatalogFacts['categories']>[number];

/**
 * The Catalog category of each ERP category id the rows name, among those the categories route's source created, a
 * page at a time until all are found or the source has no more.
 */
const readCategories = Effect.fn('SymmyProductBatch.categories')(function* categories(
  admission: SymmyIngressAdmission,
  scope: SymmySourceReadScope,
  categoryIds: readonly FoundCategory['categoryId'][],
  newRequestIdentifier: RequestIdentifier,
) {
  yield* requireRouteRead(scope, catalogModule, categorySourceRead);
  const wanted = new Map(categoryIds.map((id) => [symmyCategorySourceRecordId(id), id]));
  const readFrom = Effect.fn('SymmyProductBatch.categoryPage')(function* readPage(
    afterRecordId: string | undefined,
    found: readonly FoundCategory[],
  ): Effect.fn.Return<readonly FoundCategory[], SymmyIngressProblem> {
    const listed = {
      issuerId: scope.issuerId,
      operation: 'LIST',
      recordNamespace: scope.sourceNamespace,
      routeScope: scope.sourceRouteId ?? scope.routeId,
    };
    if (afterRecordId !== undefined) {
      Object.assign(listed, { afterRecordId });
    }
    const request = yield* Schema.decodeUnknownEffect(CatalogCategorySourceRequestSchema)(listed).pipe(
      Effect.catchTag('SchemaError', () => Effect.fail(symmyUnavailableProblem)),
    );
    const read = yield* readRequestOptions(admission, newRequestIdentifier);
    const page = yield* executeCatalogCategorySourceWithAuthorization(
      request,
      read.authorization,
      read.requestId,
      read.options,
    ).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
    if (page.operation !== 'LIST') {
      return yield* Effect.fail(symmyUnavailableProblem);
    }
    const all = [
      ...found,
      ...page.categories.flatMap(({ categoryRef, recordId }) => {
        const categoryId = wanted.get(recordId);
        return categoryId === undefined ? [] : [{ categoryId, categoryRef }];
      }),
    ];
    return page.nextAfterRecordId === undefined || all.length >= wanted.size
      ? all
      : yield* readFrom(page.nextAfterRecordId, all);
  });
  return yield* readFrom(undefined, []);
});

/** What the held products are compared with, for every read the route enrolls. */
const completeHeldFacts = Effect.fn('SymmyProductBatch.heldFacts')(function* completed(
  input: ProductBatchFactsInput,
  held: readonly HeldFacts[],
  newRequestIdentifier: RequestIdentifier,
): Effect.fn.Return<Pick<SymmyProductCatalogFacts, 'gtinCodes' | 'products'>, SymmyIngressProblem> {
  const { admission, routeScope } = input;
  const compared = routeAllows(routeScope, catalogModule, productImportStateRead)
    ? yield* forEachOwnerRead(held, (product) => withImportState(admission, product, newRequestIdentifier))
    : held;
  const assigned =
    compared.length > 0 && routeAllows(routeScope, catalogModule, categorySourceRead)
      ? yield* withAssignments(admission, compared, newRequestIdentifier)
      : compared;
  const { legalEntityId } = routeScope;
  if (legalEntityId === undefined || !routeAllows(routeScope, catalogModule, gtinAssignmentsRead)) {
    return { products: assigned };
  }
  const codes = yield* statedGtins(input.products);
  return assigned.length === 0 && codes.length === 0
    ? { products: assigned }
    : yield* withGtins(
        admission,
        assigned,
        { codes, legalEntityId, tenantId: routeScope.tenantId },
        newRequestIdentifier,
      );
});

/**
 * Reads what Catalog holds for each product of the body under the issuer, namespace and source route of the products
 * route, so the admission writes only what differs and keeps the ids Catalog already has. A route that enrolls no
 * Catalog source read gives no facts: the owner admission still answers a key it already admitted and admits nothing new.
 */
export const readSymmyProductCatalogFacts = Effect.fn('SymmyProductBatch.catalogFacts')(function* catalogFacts(
  input: ProductCatalogFactsInput,
  newRequestIdentifier: RequestIdentifier,
): Effect.fn.Return<Option.Option<SymmyProductCatalogFacts>, SymmyIngressProblem> {
  const { admission, products, routeScope } = input;
  const source = {
    issuerId: routeScope.issuerId,
    recordNamespace: routeScope.sourceNamespace,
    routeScope: routeScope.sourceRouteId ?? routeScope.routeId,
  };
  const named = yield* Effect.forEach(
    products,
    ({ identifier }) => symmyNamedSourceRecordId('product', identifier, digest),
    { concurrency: 1 },
  );
  const recordIds = [...new Set(named)];
  if (!routeAllows(routeScope, catalogModule, sourceProductsRead)) {
    return Option.none();
  }
  const held = yield* forEachOwnerRead(
    recordIds,
    Effect.fn('SymmyProductBatch.catalogFact')(function* readProduct(recordId: string) {
      const request = yield* Schema.decodeUnknownEffect(CatalogSourceProductsRequestSchema)({
        ...source,
        entityKind: 'PRODUCT',
        operation: 'LOOKUP',
        recordId,
      }).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyUnavailableProblem)));
      const assertion = yield* acquireSymmyReadAssertion(admission, 'catalog');
      const answer = yield* executeCatalogSourceProductsWithAuthorization(
        request,
        `Bearer ${Redacted.value(assertion.assertion)}`,
        yield* newRequestIdentifier,
        { baseUrl: assertion.apiBaseUrl, compositionRevision: assertion.compositionRevision },
      ).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
      return yield* heldProduct(answer, { ...source, recordId, tenantId: routeScope.tenantId });
    }),
  );
  const found = held.flatMap(Option.toArray);
  const facts: Types.Mutable<SymmyProductCatalogFacts> = {
    ...source,
    ...(yield* completeHeldFacts(input, found, newRequestIdentifier)),
  };
  const codes = [...new Set(products.flatMap(({ unit }) => unit ?? []))];
  if (codes.length > 0 && routeAllows(routeScope, catalogModule, unitsByCodeRead)) {
    facts.units = yield* readUnits(admission, codes, newRequestIdentifier);
  }
  const categoryIds = [...new Set(products.flatMap(({ categories }) => categories ?? []))];
  if (products.some(({ categories }) => categories !== undefined)) {
    // Last: borrowing another route's scope changes which route the company reads of this request are proven for.
    const scope = yield* input.categoriesScope;
    if (Option.isSome(scope)) {
      facts.categories = yield* readCategories(admission, scope.value, categoryIds, newRequestIdentifier);
    }
  }
  return Option.some(facts);
});

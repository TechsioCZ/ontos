import type { ActionRuntime, OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { findPostgresFailure, trustedNow } from '@app/core-runtime';
import { DateTime, Effect, Match, Option, Predicate, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import type { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';

/* oxlint-disable anti-slop/no-conditional-empty-object-spread, effect-native/no-sequential-independent-yields, eslint/no-negated-condition, eslint/prefer-destructuring, perfectionist/sort-object-types, perfectionist/sort-objects, typescript/consistent-type-specifier-style -- Drizzle rows and optional SQL columns are decoded at this tenant-scoped persistence boundary; generated insert key order and transactional read ordering are intentional. expires: 2027-03-31. */
import {
  catalogReadiness,
  productActivationBlockers,
  ProductSchema,
  ProductRevisionRecordSchema,
  ProductVariantSchema,
  type Product,
  type ProductFacts,
  type ProductChangeKind,
  type ProductHistory,
  type ProductLifecycle,
  type ProductRevisionRecord,
  type ProductVariant,
} from '../../shared/domain/product.ts';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import { CreateProductResultSchema } from '../../shared/actions/create-product.ts';
import type { CreateProductPayload, CreateProductResult } from '../../shared/actions/create-product.ts';
import { isCatalogSourceRevision } from '../../shared/domain/catalog-source-correlation.ts';
import type { CatalogSourceRevision } from '../../shared/domain/catalog-source-correlation.ts';
import { UpdateProductResultSchema } from '../../shared/actions/update-product.ts';
import type { UpdateProductResult } from '../../shared/actions/update-product.ts';
import { ProductRevisionReferenceSchema } from '@app/catalog-selection-contracts/catalog-revision-reference';
import type { CatalogSelectionOwnerAssessmentResult } from '../../shared/domain/catalog-selection-owner-contract.ts';
import {
  recoverCatalogActionResult,
  recoverCatalogActionResultVersions,
} from '../api/catalog-action-result-recovery.ts';
import type { CatalogActionRecovery } from '../api/catalog-action-result-recovery.ts';
import { CatalogPersistenceConflict, CatalogPersistenceUnavailable } from './errors.ts';
import { catalogSelectionEvidenceForScope } from './catalog-selection-evidence-service.ts';
import type { CatalogSelectionEvidenceRequest } from './catalog-selection-evidence-service.ts';
import { decideSourceFact } from './catalog-source-fact-heads.ts';
import { catalogSourceProductIntentMatches } from './catalog-source-product-intent.ts';
import { writeProductStaffEntry, writeStoredProductStaffEntry } from '../services/catalog-staff-index.service.ts';
import {
  productLifecycleEvents,
  productLocalizedFacts,
  productRevisions,
  productVariantRevisions,
  productVariants,
  products,
} from '../database/schema.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

/** Assesses every named selection from one read of the Catalog source, in the order of the requests. */
export interface ProductSelectionEvidenceReader {
  readonly assessMany: (
    requests: readonly CatalogSelectionEvidenceRequest[],
  ) => Effect.Effect<
    readonly { readonly evidence: CatalogSelectionOwnerAssessmentResult }[],
    never,
    SecureRandom.SecureRandom
  >;
}

const ProductIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('CatalogProductId'));

export interface CreateProductPersistenceInput {
  readonly actionInvocationId: string;
  readonly description: string | undefined;
  readonly name: string | undefined;
  readonly principalId: string;
  readonly reason: string | undefined;
  readonly tenantId: string;
  readonly variantId: string | undefined;
}

export interface UpdateProductPersistenceInput {
  readonly actionInvocationId: string;
  readonly activateVariantId: string | undefined;
  readonly description?: string;
  /** The revision the caller read, or a source's claim that the lifecycle is as its own record left it. */
  readonly expectedRevision: CatalogSourceRevision | number;
  readonly name?: string;
  readonly principalId: string;
  readonly productId: string;
  readonly reason: string;
  readonly sourceProduct?: CreateProductPayload | undefined;
  readonly targetLifecycle: ProductLifecycle | undefined;
  readonly tenantId: string;
}

export interface RetireProductPersistenceInput {
  readonly actionInvocationId: string;
  readonly effectiveAt: Date;
  readonly expectedRevision: number;
  readonly principalId: string;
  readonly productId: string;
  readonly reason: string;
  readonly tenantId: string;
}

export interface ReactivateProductPersistenceInput {
  readonly actionInvocationId: string;
  readonly expectedRevision: number;
  readonly principalId: string;
  readonly productId: string;
  readonly reason: string;
  /** Runs on the reactivated revision before readiness is assessed. */
  readonly restateReadiness?: Effect.Effect<void, CatalogPersistenceUnavailable> | undefined;
  readonly tenantId: string;
}

export interface CorrectProductPersistenceInput {
  readonly actionInvocationId: string;
  readonly clearDescription?: true | undefined;
  readonly description: string | undefined;
  readonly evidenceRefs: readonly string[];
  readonly expectedRevision: number;
  readonly name: string | undefined;
  readonly principalId: string;
  readonly productId: string;
  readonly reason: string;
  readonly tenantId: string;
  readonly variantId?: string;
}

const CreateProductCreatedSchema = Schema.TaggedStruct('created', {
  product: ProductSchema,
  variantId: ProductVariantSchema.fields.variantId,
});
const CreateProductConflictSchema = Schema.TaggedStruct('conflict', {});
const CreateProductPersistenceOutcomeSchema = Schema.Union([CreateProductCreatedSchema, CreateProductConflictSchema]);
type CreateProductPersistenceOutcome = typeof CreateProductPersistenceOutcomeSchema.Type;

const UpdateProductPersistenceOutcomeSchema = Schema.Union([
  Schema.TaggedStruct('updated', {
    changed: Schema.Boolean,
    product: ProductSchema,
  }),
  Schema.TaggedStruct('not_found', {}),
  Schema.TaggedStruct('revision_conflict', {
    actualRevision: Schema.Finite,
    /** The revision at which the source that claimed the lifecycle as its own last stated it. */
    statedRevision: Schema.optionalKey(Schema.Finite),
  }),
  Schema.TaggedStruct('lifecycle_conflict', { product: ProductSchema }),
  Schema.TaggedStruct('variant_conflict', { product: ProductSchema }),
  Schema.TaggedStruct('not_catalog_ready', {
    product: ProductSchema,
    reasons: Schema.Array(Schema.String),
  }),
]);
type UpdateProductPersistenceOutcome = typeof UpdateProductPersistenceOutcomeSchema.Type;

const RetireProductPersistenceOutcomeSchema = Schema.Union([
  Schema.TaggedStruct('retired', { product: ProductSchema }),
  Schema.TaggedStruct('not_found', {}),
  Schema.TaggedStruct('revision_conflict', { actualRevision: Schema.Finite }),
  Schema.TaggedStruct('already_retired', { product: ProductSchema }),
]);
type RetireProductPersistenceOutcome = typeof RetireProductPersistenceOutcomeSchema.Type;

const ReactivateProductPersistenceOutcomeSchema = Schema.Union([
  Schema.TaggedStruct('reactivated', { product: ProductSchema }),
  Schema.TaggedStruct('not_found', {}),
  Schema.TaggedStruct('revision_conflict', { actualRevision: Schema.Finite }),
  Schema.TaggedStruct('lifecycle_conflict', { product: ProductSchema }),
  Schema.TaggedStruct('not_catalog_ready', {
    product: ProductSchema,
    reasons: Schema.Array(Schema.String),
  }),
]);
type ReactivateProductPersistenceOutcome = typeof ReactivateProductPersistenceOutcomeSchema.Type;

const CorrectProductPersistenceOutcomeSchema = Schema.Union([
  Schema.TaggedStruct('corrected', {
    changed: Schema.Boolean,
    product: ProductSchema,
  }),
  Schema.TaggedStruct('not_found', {}),
  Schema.TaggedStruct('revision_conflict', { actualRevision: Schema.Finite }),
  Schema.TaggedStruct('retired', { product: ProductSchema }),
  Schema.TaggedStruct('variant_conflict', {}),
]);
type CorrectProductPersistenceOutcome = typeof CorrectProductPersistenceOutcomeSchema.Type;

/** A caller that read the Product states no source fact, so its write moves no head. */
const keepsNoHead = (_revision: number): Effect.Effect<void, CatalogPersistenceUnavailable> => Effect.void;
const unavailable = (cause?: unknown): CatalogPersistenceUnavailable => {
  const failure = new CatalogPersistenceUnavailable({
    code: 'catalog_persistence_unavailable',
    reason: 'Catalog persistence is temporarily unavailable',
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

const conflict = (conflictKind: CatalogPersistenceConflict['conflict'], reason: string): CatalogPersistenceConflict =>
  new CatalogPersistenceConflict({
    code: 'catalog_persistence_conflict',
    conflict: conflictKind,
    reason,
  });

const uniqueViolationSqlState = ['23', '505'].join('');

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Drizzle driver causes stay opaque and are attached only as non-serialized diagnostics. expires: 2027-03-31.
export const mapCatalogWriteError = (error: unknown): CatalogPersistenceConflict | CatalogPersistenceUnavailable =>
  Option.isSome(
    findPostgresFailure(
      error,
      ({ code, constraint }) =>
        code === uniqueViolationSqlState &&
        (constraint === 'catalog_product_revisions_invocation_uk' ||
          constraint === 'catalog_product_variant_revisions_invocation_uk' ||
          constraint === 'catalog_product_lifecycle_invocation_uk'),
    ),
  )
    ? conflict('ACTION_INVOCATION_ID', 'Action invocation already recorded')
    : unavailable(error);

const productIdentityConstraints = ['products_pkey', 'catalog_products_scope_id_uk'] as const;
const variantIdentityConstraints = [
  'product_variants_pkey',
  'catalog_product_variants_scope_id_uk',
  'catalog_product_variants_product_id_variant_id_uk',
] as const;

export const mapCatalogIdentityWriteError = (
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Driver causes are decoded by Core and retained only as non-serialized diagnostics. expires: 2027-03-31.
  error: unknown,
  identity: 'PRODUCT_ID' | 'VARIANT_ID',
): CatalogPersistenceConflict | CatalogPersistenceUnavailable => {
  const constraints = identity === 'PRODUCT_ID' ? productIdentityConstraints : variantIdentityConstraints;
  if (
    Option.isSome(
      findPostgresFailure(
        error,
        ({ code, constraint }) =>
          code === uniqueViolationSqlState && constraints.some((approved) => approved === constraint),
      ),
    )
  ) {
    const reason = identity === 'PRODUCT_ID' ? 'Product identity already exists' : 'Variant identity already exists';
    return conflict(identity, reason);
  }
  return unavailable(error);
};

const productRef = (tenantId: string, productId: string): ProductRef => ({
  moduleId: 'commerce.catalog',
  resourceId: productId,
  resourceType: 'commerce.catalog.product',
  tenantId,
});

const toLifecycle = (value: string): ProductLifecycle => {
  if (value === 'ACTIVE' || value === 'RETIRED') {
    return value;
  }
  return 'DRAFT';
};

export const toVariant = (row: typeof productVariants.$inferSelect): ProductVariant => ({
  lifecycle:
    row.lifecycleState === 'ACTIVE' || row.lifecycleState === 'RETIRED' ? row.lifecycleState : 'WORK_IN_PROGRESS',
  productRef: productRef(row.tenantId, row.productId),
  variantId: row.variantId,
  variantRef: {
    moduleId: 'commerce.catalog',
    resourceId: row.variantId,
    resourceType: 'commerce.catalog.variant',
    tenantId: row.tenantId,
  },
});

/** The stored rows one Product is made of. */
interface StoredProduct {
  readonly localizedNames: readonly string[];
  readonly row: typeof products.$inferSelect;
  readonly variants: readonly (typeof productVariants.$inferSelect)[];
}

const productFacts = ({ row, variants }: Pick<StoredProduct, 'row' | 'variants'>): ProductFacts => ({
  createdAt: row.createdAt.toISOString(),
  ...(row.description === null ? {} : { description: row.description }),
  lifecycle: toLifecycle(row.lifecycleState),
  ...(row.name === null ? {} : { name: row.name }),
  productRef: productRef(row.tenantId, row.productId),
  revision: row.currentRevision,
  updatedAt: row.updatedAt.toISOString(),
  variants: variants.map(toVariant),
});

/** One purchase of each ACTIVE Variant: what the readiness of a Product is assessed by. */
const purchaseRequests = (variants: readonly ProductVariant[]) =>
  variants.flatMap(({ lifecycle, productRef: productReference, variantRef }) =>
    lifecycle === 'ACTIVE'
      ? [{ purpose: 'PURCHASE_ACCEPTANCE' as const, selection: { productRef: productReference, variantRef } }]
      : [],
  );

/**
 * The Products of the stored rows with their readiness. The selections of all of them are assessed together. A Product
 * its own rows already refuse is not ready whatever its selections are, so nothing is assessed for it.
 */
const assessedProducts = Effect.fn('CatalogPersistence.assessedProducts')(function* assessedProducts(
  stored: readonly StoredProduct[],
  selectionEvidence: ProductSelectionEvidenceReader | undefined,
) {
  const candidates = stored.map((product) => ({ facts: productFacts(product), names: product.localizedNames }));
  const requests = candidates.flatMap(({ facts, names }) =>
    productActivationBlockers(facts, names).length > 0 ? [] : purchaseRequests(facts.variants),
  );
  const assessments =
    selectionEvidence === undefined || requests.length === 0 ? [] : yield* selectionEvidence.assessMany(requests);
  const evidenceByProduct = new Map<string, CatalogSelectionOwnerAssessmentResult[]>();
  for (const [index, { evidence }] of assessments.entries()) {
    const productId = requests[index]?.selection.productRef.resourceId;
    if (productId !== undefined) {
      evidenceByProduct.set(productId, [...(evidenceByProduct.get(productId) ?? []), evidence]);
    }
  }
  return candidates.map(({ facts, names }): Product => ({
    ...facts,
    catalogReady: catalogReadiness(facts, names, evidenceByProduct.get(facts.productRef.resourceId)).catalogReady,
  }));
});

const assessedProduct = Effect.fn('CatalogPersistence.assessedProduct')(function* assessedProduct(
  stored: StoredProduct,
  selectionEvidence: ProductSelectionEvidenceReader | undefined,
) {
  const [product] = yield* assessedProducts([stored], selectionEvidence);
  return product ?? (yield* unavailable());
});

export const getProductRow = (transaction: ScopedTransaction, tenantId: string, productId: string) =>
  transaction
    .select()
    .from(products)
    .where(and(eq(products.tenantId, tenantId), eq(products.productId, productId)))
    .limit(1)
    .pipe(Effect.mapError(unavailable));

export const getVariants = (transaction: ScopedTransaction, tenantId: string, productId: string) =>
  transaction
    .select()
    .from(productVariants)
    .where(and(eq(productVariants.tenantId, tenantId), eq(productVariants.productId, productId)))
    .orderBy(asc(productVariants.createdAt))
    .pipe(Effect.mapError(unavailable));

const currentNames = (rows: readonly { readonly name: string | null; readonly state: string }[]) =>
  rows.flatMap((row) => (row.state === 'SET' && row.name !== null ? [row.name] : []));

export const getLocalizedNames = (transaction: ScopedTransaction, tenantId: string, productId: string) =>
  transaction
    .select({ name: productLocalizedFacts.name, state: productLocalizedFacts.state })
    .from(productLocalizedFacts)
    .where(and(eq(productLocalizedFacts.tenantId, tenantId), eq(productLocalizedFacts.productId, productId)))
    .pipe(Effect.mapError(unavailable), Effect.map(currentNames));

const loadStoredProduct = Effect.fn('CatalogPersistence.loadStoredProduct')(function* loadStoredProduct(
  transaction: ScopedTransaction,
  tenantId: string,
  productId: string,
) {
  const [row] = yield* getProductRow(transaction, tenantId, productId);
  if (row === undefined) {
    return Option.none<StoredProduct>();
  }
  const variants = yield* getVariants(transaction, tenantId, productId);
  const localizedNames = yield* getLocalizedNames(transaction, tenantId, productId);
  return Option.some<StoredProduct>({ localizedNames, row, variants });
});

const loadProduct = Effect.fn('CatalogPersistence.loadProduct')(function* loadProduct(
  transaction: ScopedTransaction,
  tenantId: string,
  productId: string,
  selectionEvidence: ProductSelectionEvidenceReader | undefined,
) {
  const stored = yield* loadStoredProduct(transaction, tenantId, productId);
  return Option.isNone(stored)
    ? Option.none<Product>()
    : Option.some(yield* assessedProduct(stored.value, selectionEvidence));
});

const productRowsOf = Effect.fn('CatalogPersistence.productRowsOf')(function* productRowsOf(
  transaction: ScopedTransaction,
  tenantId: string,
  productIds: readonly string[],
) {
  if (productIds.length === 0) {
    return [];
  }
  const rows = yield* transaction
    .select()
    .from(products)
    .where(and(eq(products.tenantId, tenantId), inArray(products.productId, [...productIds])))
    .pipe(Effect.mapError(unavailable));
  const variants = yield* transaction
    .select()
    .from(productVariants)
    .where(and(eq(productVariants.tenantId, tenantId), inArray(productVariants.productId, [...productIds])))
    .orderBy(asc(productVariants.createdAt))
    .pipe(Effect.mapError(unavailable));
  const variantsByProduct = Map.groupBy(variants, (row) => row.productId);
  return rows.map((row) => ({ row, variants: variantsByProduct.get(row.productId) ?? [] }));
});

const byProductId = <Facts extends ProductFacts>(found: readonly Facts[]): ReadonlyMap<string, Facts> =>
  new Map(found.map((product) => [product.productRef.resourceId, product]));

/** The Products of these ids without their readiness, in two statements for any number of them and without a lock. */
export const loadProductFacts = (transaction: ScopedTransaction, tenantId: string, productIds: readonly string[]) =>
  productRowsOf(transaction, tenantId, productIds).pipe(Effect.map((rows) => byProductId(rows.map(productFacts))));

/** The Current Products of these ids with their readiness: their rows are read once and assessed together. */
export const loadCurrentProducts = Effect.fn('CatalogPersistence.loadCurrentProducts')(function* loadCurrentProducts(
  transaction: ScopedTransaction,
  scope: OperationalScope,
  productIds: readonly string[],
  selectionEvidence: ProductSelectionEvidenceReader = catalogSelectionEvidenceForScope(transaction, scope),
) {
  const { tenantId } = scope;
  const rows = yield* productRowsOf(transaction, tenantId, productIds);
  if (rows.length === 0) {
    return new Map<string, Product>();
  }
  const names = yield* transaction
    .select({
      name: productLocalizedFacts.name,
      productId: productLocalizedFacts.productId,
      state: productLocalizedFacts.state,
    })
    .from(productLocalizedFacts)
    .where(and(eq(productLocalizedFacts.tenantId, tenantId), inArray(productLocalizedFacts.productId, [...productIds])))
    .pipe(Effect.mapError(unavailable));
  const namesByProduct = Map.groupBy(names, (row) => row.productId);
  const found = yield* assessedProducts(
    rows.map((stored) => ({
      ...stored,
      localizedNames: currentNames(namesByProduct.get(stored.row.productId) ?? []),
    })),
    selectionEvidence,
  );
  return byProductId(found);
});

const insertRevision = (
  transaction: ScopedTransaction,
  input: {
    readonly actionInvocationId: string;
    readonly actingPrincipalId: string;
    readonly description: string | undefined;
    readonly evidenceRefs: readonly string[];
    readonly lifecycle: ProductLifecycle;
    readonly name: string | undefined;
    readonly productId: string;
    readonly revision: number;
    readonly tenantId: string;
  } & (
    | { readonly changeKind: 'CREATED'; readonly reason: string | undefined }
    | { readonly changeKind: Exclude<ProductChangeKind, 'CREATED'>; readonly reason: string }
  ),
) =>
  transaction
    .insert(productRevisions)
    .values({
      actionInvocationId: input.actionInvocationId,
      actingPrincipalId: input.actingPrincipalId,
      changeKind: input.changeKind,
      description: input.description ?? null,
      evidenceRefs: [...input.evidenceRefs],
      lifecycleState: input.lifecycle,
      name: input.name ?? null,
      productId: input.productId,
      reason: input.reason ?? null,
      revision: input.revision,
      tenantId: input.tenantId,
    })
    .pipe(Effect.mapError(mapCatalogWriteError));

const insertLifecycleEvent = (
  transaction: ScopedTransaction,
  input: {
    readonly actionInvocationId: string;
    readonly actingPrincipalId: string;
    readonly effectiveAt: Date;
    readonly event: 'ACTIVATED' | 'RETIRED';
    readonly productId: string;
    readonly reason: string;
    readonly tenantId: string;
  },
) =>
  transaction
    .insert(productLifecycleEvents)
    .values({
      actionInvocationId: input.actionInvocationId,
      actingPrincipalId: input.actingPrincipalId,
      effectiveAt: input.effectiveAt,
      event: input.event,
      productId: input.productId,
      reason: input.reason,
      tenantId: input.tenantId,
    })
    .pipe(Effect.mapError(mapCatalogWriteError));

export interface CatalogPersistence {
  readonly correct: (
    input: CorrectProductPersistenceInput,
  ) => Effect.Effect<
    CorrectProductPersistenceOutcome,
    CatalogPersistenceConflict | CatalogPersistenceUnavailable,
    SecureRandom.SecureRandom | CoreSearchStaffWriters
  >;
  readonly create: (
    input: CreateProductPersistenceInput,
  ) => Effect.Effect<
    CreateProductPersistenceOutcome,
    CatalogPersistenceConflict | CatalogPersistenceUnavailable,
    SecureRandom.SecureRandom | CoreSearchStaffWriters
  >;
  readonly getCreatedByInvocation: (
    invocationId: string,
    principalId: string,
  ) => Effect.Effect<Option.Option<CreateProductResult>, CatalogPersistenceUnavailable>;
  readonly getCurrent: (
    productId: string,
  ) => Effect.Effect<Option.Option<Product>, CatalogPersistenceUnavailable, SecureRandom.SecureRandom>;
  readonly getHistory: (
    productId: string,
  ) => Effect.Effect<Option.Option<ProductHistory>, CatalogPersistenceUnavailable, SecureRandom.SecureRandom>;
  readonly reactivate: (
    input: ReactivateProductPersistenceInput,
  ) => Effect.Effect<
    ReactivateProductPersistenceOutcome,
    CatalogPersistenceConflict | CatalogPersistenceUnavailable,
    SecureRandom.SecureRandom | CoreSearchStaffWriters
  >;
  readonly recoverCreateProduct: (
    invocationId: string,
  ) => Effect.Effect<CatalogActionRecovery<CreateProductResult>, never, ActionRuntime>;
  readonly recoverUpdateProduct: (
    invocationId: string,
  ) => Effect.Effect<CatalogActionRecovery<UpdateProductResult>, never, ActionRuntime>;
  readonly retire: (
    input: RetireProductPersistenceInput,
  ) => Effect.Effect<
    RetireProductPersistenceOutcome,
    CatalogPersistenceConflict | CatalogPersistenceUnavailable,
    SecureRandom.SecureRandom | CoreSearchStaffWriters
  >;
  readonly update: (
    input: UpdateProductPersistenceInput,
  ) => Effect.Effect<
    UpdateProductPersistenceOutcome,
    CatalogPersistenceConflict | CatalogPersistenceUnavailable,
    SecureRandom.SecureRandom | CoreSearchStaffWriters
  >;
}

export const catalogPersistenceForScope = (
  transaction: ScopedTransaction,
  scope: OperationalScope,
  selectionEvidence?: ProductSelectionEvidenceReader,
): Effect.Effect<CatalogPersistence> => {
  const tenantId = scope.tenantId;

  const getCreatedByInvocation: CatalogPersistence['getCreatedByInvocation'] = Effect.fn(
    'CatalogPersistence.getCreatedByInvocation',
  )(function* getCreatedByInvocation(invocationId, principalId) {
    const [created] = yield* transaction
      .select()
      .from(products)
      .where(
        and(
          eq(products.tenantId, tenantId),
          eq(products.createdByActionInvocationId, invocationId),
          eq(products.createdByPrincipalId, principalId),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    if (created === undefined) {
      return Option.none<CreateProductResult>();
    }
    const [revision] = yield* transaction
      .select()
      .from(productRevisions)
      .where(
        and(
          eq(productRevisions.tenantId, tenantId),
          eq(productRevisions.productId, created.productId),
          eq(productRevisions.actionInvocationId, invocationId),
          eq(productRevisions.revision, 1),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    const [variant] = yield* transaction
      .select()
      .from(productVariants)
      .where(
        and(
          eq(productVariants.tenantId, tenantId),
          eq(productVariants.productId, created.productId),
          eq(productVariants.createdByActionInvocationId, invocationId),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    if (revision?.changeKind !== 'CREATED' || variant === undefined) {
      return yield* unavailable();
    }
    const initialVariant = toVariant({ ...variant, lifecycleState: 'WORK_IN_PROGRESS' });
    const product = {
      catalogReady: false,
      createdAt: created.createdAt.toISOString(),
      ...(revision.description === null ? {} : { description: revision.description }),
      lifecycle: 'DRAFT' as const,
      ...(revision.name === null ? {} : { name: revision.name }),
      productRef: productRef(tenantId, created.productId),
      revision: 1,
      updatedAt: created.createdAt.toISOString(),
      variants: [initialVariant],
    };
    const result = yield* Schema.decodeEffect(CreateProductResultSchema)({
      initialVariantRevision: 1,
      product,
      variantId: variant.variantId,
    }).pipe(Effect.mapError(unavailable));
    return Option.some(result);
  });

  const recoverCreateProduct: CatalogPersistence['recoverCreateProduct'] = Effect.fn(
    'CatalogPersistence.recoverCreateProduct',
  )(function* recoverCreateProduct(invocationId) {
    return yield* recoverCatalogActionResultVersions([2, 1], (schemaVersion) =>
      recoverCatalogActionResult(
        transaction,
        scope,
        { actionInvocationId: invocationId, actionKey: 'commerce.catalog.create-product', schemaVersion },
        {
          decode: Schema.decodeUnknownEffect(CreateProductResultSchema),
        },
      ),
    );
  });

  const recoverUpdateProduct: CatalogPersistence['recoverUpdateProduct'] = (invocationId) =>
    recoverCatalogActionResult(
      transaction,
      scope,
      { actionInvocationId: invocationId, actionKey: 'commerce.catalog.update-product', schemaVersion: 1 },
      {
        decode: Schema.decodeUnknownEffect(UpdateProductResultSchema),
      },
    );

  const getCurrent: CatalogPersistence['getCurrent'] = Effect.fn('CatalogPersistence.getCurrent')(
    function* getCurrent(productId) {
      const parsedProductId = Schema.decodeOption(ProductIdSchema)(productId);
      if (Option.isNone(parsedProductId)) {
        return Option.none<Product>();
      }
      return yield* loadProduct(transaction, tenantId, parsedProductId.value, selectionEvidence);
    },
  );

  const create: CatalogPersistence['create'] = Effect.fn('CatalogPersistence.create')(function* create(input) {
    const crypto = yield* SecureRandom.SecureRandom;
    const newId = crypto.uuidV4();
    const productId = yield* newId;
    const variantId = input.variantId ?? (yield* newId);
    const [createdProduct] = yield* transaction
      .insert(products)
      .values({
        createdByActionInvocationId: input.actionInvocationId,
        createdByPrincipalId: input.principalId,
        description: input.description ?? null,
        lifecycleState: 'DRAFT',
        name: input.name ?? null,
        productId,
        tenantId,
      })
      .returning()
      .pipe(Effect.mapError((error) => mapCatalogIdentityWriteError(error, 'PRODUCT_ID')));
    const [createdVariant] = yield* transaction
      .insert(productVariants)
      .values({
        createdByActionInvocationId: input.actionInvocationId,
        createdByPrincipalId: input.principalId,
        lifecycleState: 'WORK_IN_PROGRESS',
        productId,
        tenantId,
        variantId,
      })
      .returning()
      .pipe(Effect.mapError((error) => mapCatalogIdentityWriteError(error, 'VARIANT_ID')));
    if (createdProduct === undefined || createdVariant === undefined) {
      return yield* unavailable();
    }
    yield* transaction
      .insert(productVariantRevisions)
      .values({
        actionInvocationId: input.actionInvocationId,
        actingPrincipalId: input.principalId,
        changeKind: 'CREATED',
        combinationAxisRevision: null,
        combinationKey: null,
        evidenceRefs: [],
        lifecycleState: 'WORK_IN_PROGRESS',
        productId,
        reason: input.reason ?? null,
        revision: 1,
        tenantId,
        variantId,
      })
      .pipe(Effect.mapError(mapCatalogWriteError));
    yield* insertRevision(transaction, {
      actionInvocationId: input.actionInvocationId,
      actingPrincipalId: input.principalId,
      changeKind: 'CREATED',
      description: input.description,
      evidenceRefs: [],
      lifecycle: 'DRAFT',
      name: input.name,
      productId,
      reason: input.reason,
      revision: 1,
      tenantId,
    });
    // A Product just stored is exactly its two returned rows: a DRAFT without a localized name.
    const product = yield* assessedProduct(
      { localizedNames: [], row: createdProduct, variants: [createdVariant] },
      selectionEvidence,
    );
    // The new Product's staff search entry is written in this same transaction.
    yield* writeStoredProductStaffEntry(
      transaction,
      scope,
      {
        description: input.description ?? null,
        lifecycleState: 'DRAFT',
        localized: [],
        localizedRevision: 0,
        name: input.name ?? null,
        productId,
        revision: 1,
      },
      unavailable,
    );
    return { _tag: 'created' as const, product, variantId };
  });

  const retire: CatalogPersistence['retire'] = Effect.fn('CatalogPersistence.retire')(function* retire(input) {
    const current = yield* loadStoredProduct(transaction, tenantId, input.productId);
    if (Option.isNone(current)) {
      return { _tag: 'not_found' as const };
    }
    const existing = productFacts(current.value);
    if (existing.revision !== input.expectedRevision) {
      return { _tag: 'revision_conflict' as const, actualRevision: existing.revision };
    }
    if (existing.lifecycle === 'RETIRED') {
      return { _tag: 'already_retired' as const, product: yield* assessedProduct(current.value, selectionEvidence) };
    }
    const revision = existing.revision + 1;
    const effectiveAt = input.effectiveAt;
    const now = DateTime.toDateUtc(yield* trustedNow.pipe(Effect.mapError(unavailable)));
    const [updated] = yield* transaction
      .update(products)
      .set({
        currentRevision: revision,
        lifecycleState: 'RETIRED',
        retiredEffectiveAt: effectiveAt,
        retiredReason: input.reason,
        updatedAt: now,
      })
      .where(
        and(
          eq(products.productId, input.productId),
          eq(products.tenantId, tenantId),
          eq(products.currentRevision, input.expectedRevision),
        ),
      )
      .returning()
      .pipe(Effect.mapError(unavailable));
    if (updated === undefined) {
      const [latest] = yield* getProductRow(transaction, tenantId, input.productId);
      return {
        _tag: 'revision_conflict' as const,
        actualRevision: latest?.currentRevision ?? input.expectedRevision,
      };
    }
    yield* insertRevision(transaction, {
      actionInvocationId: input.actionInvocationId,
      actingPrincipalId: input.principalId,
      changeKind: 'LIFECYCLE',
      description: existing.description,
      evidenceRefs: [],
      lifecycle: 'RETIRED',
      name: existing.name,
      productId: input.productId,
      reason: input.reason,
      revision,
      tenantId,
    });
    yield* insertLifecycleEvent(transaction, {
      actionInvocationId: input.actionInvocationId,
      actingPrincipalId: input.principalId,
      effectiveAt,
      event: 'RETIRED',
      productId: input.productId,
      reason: input.reason,
      tenantId,
    });
    const product = yield* assessedProduct({ ...current.value, row: updated }, selectionEvidence);
    // A retired Product leaves staff search in this same transaction.
    yield* writeProductStaffEntry(transaction, scope, input.productId, unavailable);
    return { _tag: 'retired' as const, product };
  });

  /**
   * The Product revision a lifecycle change is written against. A source that has not read the Product claims that its
   * own record last set the lifecycle; the claim is decided on the newest lifecycle revision, because staff may have
   * corrected other fields of the Product since.
   */
  const claimLifecycle = Effect.fn('CatalogPersistence.claimLifecycle')(function* claimLifecycle(
    input: UpdateProductPersistenceInput,
    existing: Pick<ProductFacts, 'lifecycle' | 'revision'>,
  ) {
    if (!isCatalogSourceRevision(input.expectedRevision)) {
      return {
        kind: 'WRITE' as const,
        boundSource: false,
        expectedRevision: input.expectedRevision,
        record: keepsNoHead,
      };
    }
    if (
      input.targetLifecycle === undefined ||
      input.activateVariantId !== undefined ||
      input.sourceProduct !== undefined ||
      input.name !== undefined ||
      input.description !== undefined
    ) {
      return { kind: 'CONFLICT' as const, statedRevision: 0 };
    }
    // No update restores a retired Product, whoever retired it: the state machine below refuses it.
    if (existing.lifecycle === 'RETIRED' && input.targetLifecycle !== 'RETIRED') {
      return {
        kind: 'WRITE' as const,
        boundSource: false,
        expectedRevision: existing.revision,
        record: keepsNoHead,
      };
    }
    const lifecycleRevisions = yield* transaction
      .select({
        actingPrincipalId: productRevisions.actingPrincipalId,
        lifecycle: productRevisions.lifecycleState,
        revision: productRevisions.revision,
      })
      .from(productRevisions)
      .where(
        and(
          eq(productRevisions.tenantId, tenantId),
          eq(productRevisions.productId, input.productId),
          inArray(productRevisions.changeKind, ['CREATED', 'LIFECYCLE']),
        ),
      )
      .orderBy(desc(productRevisions.revision))
      .pipe(Effect.mapError(unavailable));
    const decision = yield* decideSourceFact(
      transaction,
      scope,
      input.expectedRevision,
      { fact: 'LIFECYCLE', productId: input.productId },
      {
        revision: lifecycleRevisions[0]?.revision ?? 0,
        same: existing.lifecycle === input.targetLifecycle,
        stated: (principalId, confirmedRevision) => {
          const row = lifecycleRevisions.find(
            ({ actingPrincipalId, revision }) => actingPrincipalId === principalId || revision === confirmedRevision,
          );
          return Effect.succeed(
            Option.fromUndefinedOr(row).pipe(
              Option.map(({ lifecycle, revision }) => ({ restated: lifecycle === input.targetLifecycle, revision })),
            ),
          );
        },
      },
      unavailable,
    );
    if (decision.kind === 'APPLY') {
      return {
        kind: 'WRITE' as const,
        boundSource: true,
        expectedRevision: existing.revision,
        record: decision.record,
      };
    }
    return decision.kind === 'UNCHANGED'
      ? { kind: 'UNCHANGED' as const }
      : {
          kind: 'CONFLICT' as const,
          statedRevision: decision.kind === 'UNSEEN_CHANGE' ? decision.statedRevision : 0,
        };
  });

  // oxlint-disable-next-line complexity -- Lifecycle and optimistic-concurrency branches are the complete Product update state machine. expires: 2027-03-31.
  const update: CatalogPersistence['update'] = Effect.fn('CatalogPersistence.update')(function* update(input) {
    if (input.sourceProduct !== undefined || isCatalogSourceRevision(input.expectedRevision)) {
      yield* transaction
        .select({ productId: products.productId })
        .from(products)
        .where(and(eq(products.tenantId, tenantId), eq(products.productId, input.productId)))
        .for('update')
        .limit(1)
        .pipe(Effect.mapError(unavailable));
    }
    const current = yield* loadStoredProduct(transaction, tenantId, input.productId);
    if (Option.isNone(current)) {
      return { _tag: 'not_found' as const };
    }
    const existing = productFacts(current.value);
    // Assessed only for an answer that states the Product as it was found; a changed Product is assessed once, after.
    const found = assessedProduct(current.value, selectionEvidence);
    const [initialVariant] = existing.variants;
    const claim = yield* claimLifecycle(input, existing);
    if (claim.kind === 'UNCHANGED') {
      return { _tag: 'updated' as const, changed: false, product: yield* found };
    }
    if (claim.kind === 'CONFLICT') {
      return {
        _tag: 'revision_conflict' as const,
        actualRevision: existing.revision,
        statedRevision: claim.statedRevision,
      };
    }
    const { expectedRevision } = claim;
    const sourceMatches = yield* catalogSourceProductIntentMatches(transaction, scope, {
      productRef: existing.productRef,
      sourceProduct: input.sourceProduct,
      ...(initialVariant === undefined ? {} : { variantRef: initialVariant.variantRef }),
    });
    if (input.sourceProduct !== undefined && !sourceMatches) {
      return { _tag: 'revision_conflict' as const, actualRevision: existing.revision };
    }
    const adoptingSourceActivation =
      sourceMatches &&
      expectedRevision === 1 &&
      existing.revision === 2 &&
      input.targetLifecycle === 'ACTIVE' &&
      existing.lifecycle === 'ACTIVE' &&
      input.activateVariantId === undefined &&
      input.name === undefined &&
      input.description === undefined &&
      existing.name === input.sourceProduct?.name &&
      existing.description === input.sourceProduct?.description &&
      existing.variants.length === 1 &&
      initialVariant?.lifecycle === 'ACTIVE';
    if (existing.revision !== expectedRevision && !adoptingSourceActivation) {
      return { _tag: 'revision_conflict' as const, actualRevision: existing.revision };
    }
    // The source that imported a Product may retire it, exactly as a retirement does, and may say so again.
    // Everyone else retires a Product only through RetireProduct.
    const sourceRetirement =
      (sourceMatches || claim.boundSource) &&
      input.targetLifecycle === 'RETIRED' &&
      input.activateVariantId === undefined &&
      input.name === undefined &&
      input.description === undefined;
    if (existing.lifecycle === 'RETIRED') {
      return sourceRetirement
        ? { _tag: 'updated' as const, changed: false, product: yield* found }
        : { _tag: 'lifecycle_conflict' as const, product: yield* found };
    }
    const lifecycle = input.targetLifecycle ?? existing.lifecycle;
    if (lifecycle === 'RETIRED') {
      if (!sourceRetirement) {
        return { _tag: 'lifecycle_conflict' as const, product: yield* found };
      }
      const retired = yield* retire({
        actionInvocationId: input.actionInvocationId,
        effectiveAt: DateTime.toDateUtc(yield* trustedNow.pipe(Effect.mapError(unavailable))),
        expectedRevision,
        principalId: input.principalId,
        productId: input.productId,
        reason: input.reason,
        tenantId,
      });
      if (Predicate.isTagged(retired, 'retired')) {
        yield* claim.record(retired.product.revision);
      }
      return Match.value(retired).pipe(
        Match.tag('retired', ({ product }) => ({ _tag: 'updated' as const, changed: true, product })),
        Match.tag('already_retired', ({ product }) => ({ _tag: 'updated' as const, changed: false, product })),
        Match.orElse((result) => result),
      );
    }
    const activatingVariant =
      input.activateVariantId === undefined
        ? undefined
        : existing.variants.find((variant) => variant.variantId === input.activateVariantId);
    if (
      input.activateVariantId !== undefined &&
      (activatingVariant === undefined || activatingVariant.lifecycle === 'RETIRED')
    ) {
      return { _tag: 'variant_conflict' as const, product: yield* found };
    }
    if (activatingVariant?.lifecycle === 'WORK_IN_PROGRESS') {
      // Product updates have no authoritative effective-axis/value proof or canonical combination
      // signature. An ACTIVE row requires both fields; never promote a draft by lifecycle alone.
      return yield* unavailable();
    }
    const candidate = {
      lifecycle,
      variants: existing.variants,
    } as const;
    if (lifecycle === 'ACTIVE') {
      const blockers = productActivationBlockers(candidate, current.value.localizedNames);
      if (blockers.length > 0) {
        return { _tag: 'not_catalog_ready' as const, product: yield* found, reasons: blockers };
      }
    }
    const changed = input.name !== undefined || input.description !== undefined || lifecycle !== existing.lifecycle;
    if (!changed) {
      return { _tag: 'updated' as const, changed: false, product: yield* found };
    }
    const revision = existing.revision + 1;
    const now = DateTime.toDateUtc(yield* trustedNow.pipe(Effect.mapError(unavailable)));
    const [updated] = yield* transaction
      .update(products)
      .set({
        ...(input.description === undefined ? {} : { description: input.description }),
        lifecycleState: lifecycle,
        currentRevision: revision,
        ...(input.name === undefined ? {} : { name: input.name }),
        retiredEffectiveAt: null,
        retiredReason: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(products.productId, input.productId),
          eq(products.tenantId, tenantId),
          eq(products.currentRevision, expectedRevision),
        ),
      )
      .returning()
      .pipe(Effect.mapError(unavailable));
    if (updated === undefined) {
      const [latest] = yield* getProductRow(transaction, tenantId, input.productId);
      return {
        _tag: 'revision_conflict' as const,
        actualRevision: latest?.currentRevision ?? expectedRevision,
      };
    }
    yield* insertRevision(transaction, {
      actionInvocationId: input.actionInvocationId,
      actingPrincipalId: input.principalId,
      changeKind: lifecycle !== existing.lifecycle ? 'LIFECYCLE' : 'UPDATED',
      description: input.description ?? existing.description,
      evidenceRefs: [],
      lifecycle,
      name: input.name ?? existing.name,
      productId: input.productId,
      reason: input.reason,
      revision,
      tenantId,
    });
    yield* claim.record(revision);
    if (lifecycle === 'ACTIVE' && existing.lifecycle !== 'ACTIVE') {
      yield* insertLifecycleEvent(transaction, {
        actionInvocationId: input.actionInvocationId,
        actingPrincipalId: input.principalId,
        effectiveAt: now,
        event: 'ACTIVATED',
        productId: input.productId,
        reason: input.reason,
        tenantId,
      });
    }
    const product = yield* assessedProduct({ ...current.value, row: updated }, selectionEvidence);
    return { _tag: 'updated' as const, changed: true, product };
  });

  const reactivate: CatalogPersistence['reactivate'] = Effect.fn('CatalogPersistence.reactivate')(
    function* reactivate(input) {
      const current = yield* loadProduct(transaction, tenantId, input.productId, selectionEvidence);
      if (Option.isNone(current)) {
        return { _tag: 'not_found' as const };
      }
      const existing = current.value;
      if (existing.revision !== input.expectedRevision) {
        return { _tag: 'revision_conflict' as const, actualRevision: existing.revision };
      }
      if (existing.lifecycle !== 'RETIRED') {
        return { _tag: 'lifecycle_conflict' as const, product: existing };
      }
      const localizedNames = yield* getLocalizedNames(transaction, tenantId, input.productId);
      const candidate = { lifecycle: 'ACTIVE' as const, variants: existing.variants };
      const localBlockers = productActivationBlockers(candidate, localizedNames);
      if (localBlockers.length > 0) {
        return { _tag: 'not_catalog_ready' as const, product: existing, reasons: localBlockers };
      }
      const [retiredRow] = yield* getProductRow(transaction, tenantId, input.productId);
      if (retiredRow === undefined) {
        return { _tag: 'not_found' as const };
      }
      const revision = existing.revision + 1;
      const now = DateTime.toDateUtc(yield* trustedNow.pipe(Effect.mapError(unavailable)));
      const [updated] = yield* transaction
        .update(products)
        .set({
          currentRevision: revision,
          lifecycleState: 'ACTIVE',
          retiredEffectiveAt: null,
          retiredReason: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(products.productId, input.productId),
            eq(products.tenantId, tenantId),
            eq(products.currentRevision, input.expectedRevision),
          ),
        )
        .returning()
        .pipe(Effect.mapError(unavailable));
      if (updated === undefined) {
        const [latest] = yield* getProductRow(transaction, tenantId, input.productId);
        return {
          _tag: 'revision_conflict' as const,
          actualRevision: latest?.currentRevision ?? input.expectedRevision,
        };
      }
      yield* input.restateReadiness ?? Effect.void;
      const assessments =
        selectionEvidence === undefined
          ? []
          : yield* selectionEvidence.assessMany(purchaseRequests(candidate.variants));
      const readiness = catalogReadiness(
        candidate,
        localizedNames,
        assessments.map(({ evidence }) => evidence),
      );
      if (!readiness.catalogReady) {
        const [restored] = yield* transaction
          .update(products)
          .set({
            currentRevision: input.expectedRevision,
            lifecycleState: retiredRow.lifecycleState,
            retiredEffectiveAt: retiredRow.retiredEffectiveAt,
            retiredReason: retiredRow.retiredReason,
            updatedAt: retiredRow.updatedAt,
          })
          .where(
            and(
              eq(products.productId, input.productId),
              eq(products.tenantId, tenantId),
              eq(products.currentRevision, revision),
            ),
          )
          .returning()
          .pipe(Effect.mapError(unavailable));
        if (restored === undefined) {
          return yield* unavailable();
        }
        return { _tag: 'not_catalog_ready' as const, product: existing, reasons: readiness.reasons };
      }
      yield* insertRevision(transaction, {
        actionInvocationId: input.actionInvocationId,
        actingPrincipalId: input.principalId,
        changeKind: 'LIFECYCLE',
        description: existing.description,
        evidenceRefs: [],
        lifecycle: 'ACTIVE',
        name: existing.name,
        productId: input.productId,
        reason: input.reason,
        revision,
        tenantId,
      });
      yield* insertLifecycleEvent(transaction, {
        actionInvocationId: input.actionInvocationId,
        actingPrincipalId: input.principalId,
        effectiveAt: now,
        event: 'ACTIVATED',
        productId: input.productId,
        reason: input.reason,
        tenantId,
      });
      const resulting = yield* loadProduct(transaction, tenantId, input.productId, selectionEvidence);
      // A reactivated Product is searchable again in this same transaction.
      yield* writeProductStaffEntry(transaction, scope, input.productId, unavailable);
      return Option.isSome(resulting)
        ? { _tag: 'reactivated' as const, product: resulting.value }
        : { _tag: 'not_found' as const };
    },
  );

  const correct: CatalogPersistence['correct'] = Effect.fn('CatalogPersistence.correct')(function* correct(input) {
    const current = yield* loadStoredProduct(transaction, tenantId, input.productId);
    if (Option.isNone(current)) {
      return { _tag: 'not_found' as const };
    }
    const existing = productFacts(current.value);
    if (existing.revision !== input.expectedRevision) {
      return { _tag: 'revision_conflict' as const, actualRevision: existing.revision };
    }
    if (existing.lifecycle === 'RETIRED') {
      return { _tag: 'retired' as const, product: yield* assessedProduct(current.value, selectionEvidence) };
    }
    if (input.variantId !== undefined && !existing.variants.some((variant) => variant.variantId === input.variantId)) {
      return { _tag: 'variant_conflict' as const };
    }
    const cleared = input.clearDescription === true && existing.description !== undefined;
    const changed = input.name !== undefined || input.description !== undefined || cleared;
    if (!changed) {
      return {
        _tag: 'corrected' as const,
        changed: false,
        product: yield* assessedProduct(current.value, selectionEvidence),
      };
    }
    const revision = existing.revision + 1;
    const now = DateTime.toDateUtc(yield* trustedNow.pipe(Effect.mapError(unavailable)));
    const [updated] = yield* transaction
      .update(products)
      .set({
        ...(input.description === undefined ? {} : { description: input.description }),
        ...(cleared ? { description: null } : {}),
        currentRevision: revision,
        ...(input.name === undefined ? {} : { name: input.name }),
        updatedAt: now,
      })
      .where(
        and(
          eq(products.productId, input.productId),
          eq(products.tenantId, tenantId),
          eq(products.currentRevision, input.expectedRevision),
        ),
      )
      .returning()
      .pipe(Effect.mapError(unavailable));
    if (updated === undefined) {
      const [latest] = yield* getProductRow(transaction, tenantId, input.productId);
      return {
        _tag: 'revision_conflict' as const,
        actualRevision: latest?.currentRevision ?? input.expectedRevision,
      };
    }
    yield* insertRevision(transaction, {
      actionInvocationId: input.actionInvocationId,
      actingPrincipalId: input.principalId,
      changeKind: 'COSMETIC_CORRECTION',
      description: cleared ? undefined : (input.description ?? existing.description),
      evidenceRefs: input.evidenceRefs,
      lifecycle: existing.lifecycle,
      name: input.name ?? existing.name,
      productId: input.productId,
      reason: input.reason,
      revision,
      tenantId,
    });
    const product = yield* assessedProduct({ ...current.value, row: updated }, selectionEvidence);
    // The corrected name or description reaches the Product's staff search entry in this same transaction.
    yield* writeProductStaffEntry(transaction, scope, input.productId, unavailable);
    return { _tag: 'corrected' as const, changed: true, product };
  });

  const getHistory: CatalogPersistence['getHistory'] = Effect.fn('CatalogPersistence.getHistory')(
    function* getHistory(productId) {
      const parsedProductId = Schema.decodeOption(ProductIdSchema)(productId);
      if (Option.isNone(parsedProductId)) {
        return Option.none<ProductHistory>();
      }
      const current = yield* loadProduct(transaction, tenantId, parsedProductId.value, selectionEvidence);
      if (Option.isNone(current)) {
        return Option.none<ProductHistory>();
      }
      const revisions = yield* transaction
        .select()
        .from(productRevisions)
        .where(and(eq(productRevisions.tenantId, tenantId), eq(productRevisions.productId, parsedProductId.value)))
        .orderBy(asc(productRevisions.revision))
        .pipe(Effect.mapError(unavailable));
      const lifecycle = yield* transaction
        .select()
        .from(productLifecycleEvents)
        .where(
          and(
            eq(productLifecycleEvents.tenantId, tenantId),
            eq(productLifecycleEvents.productId, parsedProductId.value),
          ),
        )
        .orderBy(asc(productLifecycleEvents.effectiveAt))
        .pipe(Effect.mapError(unavailable));
      const revisionRecords: ProductRevisionRecord[] = yield* Effect.forEach(
        revisions,
        (row) =>
          Schema.decodeEffect(ProductRevisionReferenceSchema)({
            resourceRef: productRef(tenantId, row.productId),
            revision: row.revision,
            revisionId: row.productRevisionId,
          }).pipe(
            Effect.flatMap((revisionReference) =>
              Schema.decodeUnknownEffect(ProductRevisionRecordSchema)({
                actionInvocationId: row.actionInvocationId,
                changeKind:
                  row.changeKind === 'COSMETIC_CORRECTION' ||
                  row.changeKind === 'UPDATED' ||
                  row.changeKind === 'LIFECYCLE'
                    ? row.changeKind
                    : 'CREATED',
                ...(row.description === null ? {} : { description: row.description }),
                evidenceRefs: row.evidenceRefs,
                lifecycle: toLifecycle(row.lifecycleState),
                ...(row.name === null ? {} : { name: row.name }),
                productRef: productRef(tenantId, row.productId),
                ...(row.reason === null ? {} : { reason: row.reason }),
                recordedAt: row.recordedAt.toISOString(),
                revision: row.revision,
                revisionReference,
              }),
            ),
            Effect.mapError(unavailable),
          ),
        { concurrency: 1 },
      );
      return Option.some<ProductHistory>({
        historical: true,
        lifecycle: lifecycle.map((row) => ({
          actionInvocationId: row.actionInvocationId,
          effectiveAt: row.effectiveAt.toISOString(),
          event: row.event === 'RETIRED' ? 'RETIRED' : 'ACTIVATED',
          productRef: productRef(tenantId, row.productId),
          reason: row.reason,
          recordedAt: row.recordedAt.toISOString(),
        })),
        productRef: current.value.productRef,
        revisions: revisionRecords,
      });
    },
  );

  return Effect.succeed(
    Object.freeze({
      correct,
      create,
      getCurrent,
      getCreatedByInvocation,
      getHistory,
      reactivate,
      recoverCreateProduct,
      recoverUpdateProduct,
      retire,
      update,
    }),
  );
};

/** Production composition: Catalog Current evidence stays bound to the same owner transaction. */
export const catalogPersistenceWithCurrentSelectionEvidenceForScope = (
  transaction: ScopedTransaction,
  scope: OperationalScope,
  selectionEvidence: ProductSelectionEvidenceReader = catalogSelectionEvidenceForScope(transaction, scope),
): Effect.Effect<CatalogPersistence> => catalogPersistenceForScope(transaction, scope, selectionEvidence);

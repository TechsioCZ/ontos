import { randomUUID } from 'node:crypto';

import {
  executeAssignSkuWithAuthorization,
  executeConfirmVariantCombinationWithAuthorization,
  executeCreateProductCategoryWithAuthorization,
  executeCreateProductWithAuthorization,
  executeGovernDiscoveryAuthorityWithAuthorization,
  executeGovernVariantAxesWithAuthorization,
  executeSetProductLocalizedFactsWithAuthorization,
  executeUpdateProductWithAuthorization,
} from '@app/catalog/api/client';
import { CatalogSearchProductRefSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { VariantRefSchema } from '@app/catalog-selection-contracts/resources/variant';
import { DateTime, Effect, Redacted, Schema } from 'effect';

import { AssignSkuResultSchema } from '../../../verticals/catalog/shared/actions/assign-sku.ts';
import { ConfirmVariantCombinationResultSchema } from '../../../verticals/catalog/shared/actions/confirm-variant-combination.ts';
import { CreateProductResultSchema } from '../../../verticals/catalog/shared/actions/create-product.ts';
import { CreateProductCategoryResultSchema } from '../../../verticals/catalog/shared/actions/create-product-category.ts';
import { GovernDiscoveryAuthorityResultSchema } from '../../../verticals/catalog/shared/actions/govern-discovery-authority.ts';
import { GovernVariantAxesResultSchema } from '../../../verticals/catalog/shared/actions/govern-variant-axes.ts';
import { SetProductLocalizedFactsResultSchema } from '../../../verticals/catalog/shared/actions/set-product-localized-facts.ts';
import { UpdateProductResultSchema } from '../../../verticals/catalog/shared/actions/update-product.ts';
import { DiscoveryResourceIdSchema } from '../../../verticals/catalog/shared/domain/discovery-field-use.ts';
import { discoveryExpectedFacts } from './commerce-search-discovery-expected.mts';
import { runDiscoveryOwnerAction } from './commerce-search-discovery-owner-facts.mts';

interface DiscoveryCatalogAccess {
  readonly compositionRevision: string;
  readonly ownerBaseUrl: (appId: 'catalog') => string | URL;
  readonly signBuyer: (audience: 'catalog', legalEntity: false) => Effect.Effect<Redacted.Redacted, unknown>;
  readonly tenantId: string;
}

const {
  1: { intent },
} = discoveryExpectedFacts['guest-czech-mug'];
const reason = 'D24 Guest Czech Mug discovery';
const evidenceRefs = ['fixture:guest-czech-mug:1'] as const;
const isProductRef = Schema.is(CatalogSearchProductRefSchema);
const isResourceId = Schema.is(DiscoveryResourceIdSchema);
const sameProduct = Schema.toEquivalence(CatalogSearchProductRefSchema);
const sameVariant = Schema.toEquivalence(VariantRefSchema);
const unexpected = (action: string) => Effect.fail(new Error(`Discovery fixture ${action}: unexpected owner receipt`));

const catalogActions =
  (access: DiscoveryCatalogAccess) =>
  <A, I>(
    action: Parameters<typeof runDiscoveryOwnerAction>[0],
    schema: Schema.Codec<A, I>,
    invoke: (
      header: string,
      correlation: string,
      options: {
        readonly baseUrl: string | URL;
        readonly compositionRevision: string;
        readonly idempotencyKey: string;
      },
    ) => Effect.Effect<unknown, unknown>,
  ) =>
    Effect.gen(function* runCatalogAction() {
      const authorization = yield* access
        .signBuyer('catalog', false)
        .pipe(Effect.mapError(() => new Error(`Discovery fixture ${action}: buyer authorization unavailable`)));
      return yield* runDiscoveryOwnerAction(
        action,
        schema,
        invoke(Redacted.value(authorization), randomUUID(), {
          baseUrl: access.ownerBaseUrl('catalog'),
          compositionRevision: access.compositionRevision,
          idempotencyKey: randomUUID(),
        }),
      );
    });

const createMug = Effect.fn('Discovery.createMug')(function* createMug(access: DiscoveryCatalogAccess, name: string) {
  const act = catalogActions(access);
  const { classification, initialVariantRevision, product, variantId } = yield* act(
    'create-product',
    CreateProductResultSchema,
    (...args) =>
      executeCreateProductWithAuthorization({ classification: { kind: 'INDEPENDENT_PRODUCT' }, name, reason }, ...args),
  );
  const [variant] = product.variants;
  if (
    classification?.kind !== 'INDEPENDENT_PRODUCT' ||
    product.productRef.tenantId !== access.tenantId ||
    !isProductRef(product.productRef) ||
    product.name !== name ||
    product.lifecycle !== 'DRAFT' ||
    product.variants.length !== 1 ||
    variant?.lifecycle !== 'WORK_IN_PROGRESS' ||
    variant.variantId !== variantId ||
    !isResourceId(variantId) ||
    initialVariantRevision === undefined
  ) {
    return yield* unexpected('create-product');
  }
  return {
    initialVariantRevision,
    name,
    productRef: product.productRef,
    revision: product.revision,
    variantRef: variant.variantRef,
  };
});

type Mug = Effect.Success<ReturnType<typeof createMug>>;

const activateMug = Effect.fn('Discovery.activateMug')(function* activateMug(
  act: ReturnType<typeof catalogActions>,
  { initialVariantRevision, name, productRef, revision, variantRef }: Mug,
) {
  const axes = yield* act('govern-variant-axes', GovernVariantAxesResultSchema, (...args) =>
    executeGovernVariantAxesWithAuthorization(
      {
        axes: [],
        classification: { evidenceRefs, kind: 'AXIS_INITIALIZATION', reason },
        expectedAxisRevision: 0,
        productRef,
        reason,
      },
      ...args,
    ),
  );
  if (!axes.changed || !sameProduct(axes.productRef, productRef)) {
    return yield* unexpected('govern-variant-axes');
  }
  const confirmed = yield* act('confirm-variant-combination', ConfirmVariantCombinationResultSchema, (...args) =>
    executeConfirmVariantCombinationWithAuthorization(
      {
        evidenceRefs,
        expectedAxisRevision: axes.axisRevision,
        expectedVariantRevision: initialVariantRevision,
        productRef,
        reason,
        variantRef,
      },
      ...args,
    ),
  );
  const { variant } = confirmed;
  if (
    !confirmed.changed ||
    confirmed.combinationAxisRevision !== axes.axisRevision ||
    confirmed.variantRevision !== initialVariantRevision + 1 ||
    variant.lifecycle !== 'ACTIVE' ||
    !sameProduct(variant.productRef, productRef) ||
    !sameVariant(variant.variantRef, variantRef) ||
    variant.variantId !== variantRef.resourceId
  ) {
    return yield* unexpected('confirm-variant-combination');
  }
  const localized = yield* act('set-product-localized-facts', SetProductLocalizedFactsResultSchema, (...args) =>
    executeSetProductLocalizedFactsWithAuthorization(
      {
        evidenceRefs,
        expectedRevision: 0,
        facts: { name },
        locale: intent.languageTag,
        productRef,
        reason,
      },
      ...args,
    ),
  );
  if (!localized.changed || localized.revision !== 1) {
    return yield* unexpected('set-product-localized-facts');
  }
  const { changed, product } = yield* act('update-product', UpdateProductResultSchema, (...args) =>
    executeUpdateProductWithAuthorization(
      { expectedRevision: revision, productRef, reason, targetLifecycle: 'ACTIVE' },
      ...args,
    ),
  );
  const [active] = product.variants;
  if (
    !changed ||
    product.lifecycle !== 'ACTIVE' ||
    product.revision !== revision + 1 ||
    !sameProduct(product.productRef, productRef) ||
    product.variants.length !== 1 ||
    active?.lifecycle !== 'ACTIVE' ||
    active.variantId !== variantRef.resourceId
  ) {
    return yield* unexpected('update-product');
  }
  return product;
});

const assignCurrentSku = Effect.fn('Discovery.assignCurrentSku')(function* assignCurrentSku(
  act: ReturnType<typeof catalogActions>,
  { resourceId: variantId, resourceType, tenantId }: Mug['variantRef'],
) {
  const assigned = yield* act('assign-sku', AssignSkuResultSchema, (...args) =>
    executeAssignSkuWithAuthorization(
      {
        code: intent.permittedSku,
        evidenceRefs,
        expectedRevision: 0,
        reason,
        target: { kind: 'VARIANT', tenantId, variantId },
      },
      ...args,
    ),
  );
  if (assigned.revision !== 1) {
    return yield* unexpected('assign-sku');
  }
  const effectiveFrom = yield* DateTime.now;
  const grant = (field: 'SKU' | 'VARIANT_IDENTITY', use: 'DISPLAY' | 'LOOKUP' | 'MATCH') =>
    ({
      decision: {
        effectiveFrom,
        revision: 1,
        state: 'GRANTED',
        target: {
          field,
          memberVariantId: variantId,
          resourceId: variantId,
          resourceType,
          scope: 'B2C_GUEST_DISCOVERY',
          tenantId,
        },
        use,
      },
      evidenceRefs,
      expectedRevision: 0,
      kind: 'FIELD_GRANT',
    }) as const;
  // Lookup, explanation, code display and navigation to the Variant require separate Catalog authority.
  const changes = [
    grant('SKU', 'LOOKUP'),
    grant('SKU', 'MATCH'),
    grant('SKU', 'DISPLAY'),
    grant('VARIANT_IDENTITY', 'DISPLAY'),
  ] as const;
  const granted = yield* act('govern-discovery-authority', GovernDiscoveryAuthorityResultSchema, (...args) =>
    executeGovernDiscoveryAuthorityWithAuthorization({ changes, reason }, ...args),
  );
  if (
    granted.changes.length !== changes.length ||
    new Set(granted.changes.map(({ id }) => id)).size !== changes.length ||
    granted.changes.some(({ kind, revision }) => kind !== 'FIELD_GRANT' || revision !== 1)
  ) {
    return yield* unexpected('govern-discovery-authority');
  }
  return granted;
});

export const seedDiscoveryCatalog = Effect.fn('Discovery.seedCatalog')(function* seedCatalog(
  access: DiscoveryCatalogAccess,
) {
  const act = catalogActions(access);
  // The classification reader requires the Tenant's hierarchy fence even for uncategorized Products.
  const category = yield* act('create-product-category', CreateProductCategoryResultSchema, (...args) =>
    executeCreateProductCategoryWithAuthorization({ name: 'Hrnky', reason }, ...args),
  );
  if (
    !category.changed ||
    category.category.categoryRef.tenantId !== access.tenantId ||
    category.hierarchyRevision < 1
  ) {
    return yield* unexpected('create-product-category');
  }
  const permitted = yield* createMug(access, intent.permittedTitle);
  const hidden = yield* createMug(access, intent.hiddenTitle);
  const ids = {
    hidden: hidden.productRef.resourceId,
    hiddenVariant: hidden.variantRef.resourceId,
    permitted: permitted.productRef.resourceId,
    permittedVariant: permitted.variantRef.resourceId,
  };
  if (new Set(Object.values(ids)).size !== 4) {
    return yield* Effect.fail(new Error('Discovery fixture needs four distinct Catalog identities'));
  }
  // Both localized Products must be candidates. Only Assortment decides which one a Guest can see.
  yield* activateMug(act, permitted);
  yield* activateMug(act, hidden);
  yield* assignCurrentSku(act, permitted.variantRef);
  return ids;
});

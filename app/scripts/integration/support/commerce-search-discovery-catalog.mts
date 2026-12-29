import { createHash, randomUUID } from 'node:crypto';

import {
  executeCreateConfigurationUnitWithAuthorization,
  executeCreateVariantWithAuthorization,
  executeCreateControlledAttributeValueWithAuthorization,
  executeGovernVariantAllowedValuesWithAuthorization,
  executeSetVariantAttributeOverrideWithAuthorization,
  executeActivatePackageDefinitionWithAuthorization,
  executeAddProductCategoryAssignmentWithAuthorization,
  executeConfirmGtinWithAuthorization,
  executeCreateAttributeDefinitionWithAuthorization,
  executeCreatePackageDefinitionWithAuthorization,
  executeCreateProductUnitWithAuthorization,
  executeAssignSkuWithAuthorization,
  executeRenameSkuWithAuthorization,
  executeConfirmVariantCombinationWithAuthorization,
  executeCreateProductCategoryWithAuthorization,
  executeCreateProductWithAuthorization,
  executeDecideProductTypeUnnecessaryWithAuthorization,
  executeGovernDiscoveryAuthorityWithAuthorization,
  executeGovernVariantAxesWithAuthorization,
  executeSetProductLocalizedFactsWithAuthorization,
  executeCreateProductTypeWithAuthorization,
  executeSetProductTypeWithAuthorization,
  executeSetProductUnitTargetDivisibilityWithAuthorization,
  executeGovernProductAttributeApplicabilityWithAuthorization,
  executeSetProductAttributeValuesWithAuthorization,
  executeUpdateProductWithAuthorization,
} from '@app/catalog/api/client';
import { CatalogSearchProductRefSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import {
  CatalogResourceRefSchema,
  CatalogRevisionNumberSchema,
} from '@app/catalog-selection-contracts/catalog-resource-reference';
import { VariantRefSchema } from '@app/catalog-selection-contracts/resources/variant';
import { DateTime, Effect, Redacted, Schema } from 'effect';

import { ConfigurationUnitRefSchema } from '../../../verticals/catalog/shared/resources/configuration-unit.ts';
import { CreateConfigurationUnitResultSchema } from '../../../verticals/catalog/shared/actions/create-configuration-unit.ts';
import { VariantCreationClassificationSchema } from '../../../verticals/catalog/shared/domain/product-change-classification.ts';
import { CreateVariantResultSchema } from '../../../verticals/catalog/shared/actions/create-variant.ts';
import { CreateControlledAttributeValueResultSchema } from '../../../verticals/catalog/shared/actions/create-controlled-attribute-value.ts';
import { GovernVariantAllowedValuesResultSchema } from '../../../verticals/catalog/shared/actions/govern-variant-allowed-values.ts';
import { SetVariantAttributeOverrideResultSchema } from '../../../verticals/catalog/shared/actions/set-variant-attribute-override.ts';
import { ActivatePackageDefinitionResultSchema } from '../../../verticals/catalog/shared/actions/activate-package-definition.ts';
import { AddProductCategoryAssignmentResultSchema } from '../../../verticals/catalog/shared/actions/add-product-category-assignment.ts';
import { ConfirmGtinResultSchema } from '../../../verticals/catalog/shared/actions/confirm-gtin.ts';
import type { ConfirmGtinPayload } from '../../../verticals/catalog/shared/actions/confirm-gtin.ts';
import { CreateAttributeDefinitionResultSchema } from '../../../verticals/catalog/shared/actions/create-attribute-definition.ts';
import { CreatePackageDefinitionResultSchema } from '../../../verticals/catalog/shared/actions/create-package-definition.ts';
import { CreateProductUnitResultSchema } from '../../../verticals/catalog/shared/actions/create-product-unit.ts';
import { RenameSkuResultSchema } from '../../../verticals/catalog/shared/actions/rename-sku.ts';
import { AssignSkuResultSchema } from '../../../verticals/catalog/shared/actions/assign-sku.ts';
import { ConfirmVariantCombinationResultSchema } from '../../../verticals/catalog/shared/actions/confirm-variant-combination.ts';
import { CreateProductResultSchema } from '../../../verticals/catalog/shared/actions/create-product.ts';
import { CreateProductCategoryResultSchema } from '../../../verticals/catalog/shared/actions/create-product-category.ts';
import { DecideProductTypeUnnecessaryResultSchema } from '../../../verticals/catalog/shared/actions/decide-product-type-unnecessary.ts';
import { GovernDiscoveryAuthorityResultSchema } from '../../../verticals/catalog/shared/actions/govern-discovery-authority.ts';
import { GovernVariantAxesResultSchema } from '../../../verticals/catalog/shared/actions/govern-variant-axes.ts';
import { SetProductLocalizedFactsResultSchema } from '../../../verticals/catalog/shared/actions/set-product-localized-facts.ts';
import { CreateProductTypeResultSchema } from '../../../verticals/catalog/shared/actions/create-product-type.ts';
import { SetProductTypeResultSchema } from '../../../verticals/catalog/shared/actions/set-product-type.ts';
import { GovernProductAttributeApplicabilityResultSchema } from '../../../verticals/catalog/shared/actions/govern-product-attribute-applicability.ts';
import { SetProductAttributeValuesResultSchema } from '../../../verticals/catalog/shared/actions/set-product-attribute-values.ts';
import { SetProductUnitTargetDivisibilityResultSchema } from '../../../verticals/catalog/shared/actions/set-product-unit-target-divisibility.ts';
import { UpdateProductResultSchema } from '../../../verticals/catalog/shared/actions/update-product.ts';
import {
  DiscoveryResourceIdSchema,
  DiscoveryTenantIdSchema,
} from '../../../verticals/catalog/shared/domain/discovery-field-use.ts';
import {
  discoveryAxisSku,
  discoveryDeniedProduct,
  discoveryDualSku,
  discoveryEnglish,
  discoveryExpectedFacts,
  discoveryFormerSku,
  discoveryInventory,
  discoveryLimitCorpus,
  discoveryMaximumCorpus,
  discoveryPrivateFacts,
  discoveryRankingCorpus,
  discoverySecondCorpus,
  discoveryVariantGtin,
} from './commerce-search-discovery-expected.mts';
import type { DiscoveryAxis } from './commerce-search-discovery-expected.mts';
import { runDiscoveryOwnerAction } from './commerce-search-discovery-owner-facts.mts';

interface DiscoveryCatalogAccess {
  readonly compositionRevision: string;
  readonly ownerBaseUrl: (appId: 'catalog') => string | URL;
  readonly signBuyer: (audience: 'catalog', legalEntity: false) => Effect.Effect<Redacted.Redacted, unknown>;
  readonly tenantId: string;
}

const definitionAction = 'create-attribute-definition';
const axesAction = 'govern-variant-axes';
const confirmAction = 'confirm-variant-combination';
const variantAction = 'catalog-create-variant';
const authorityAction = 'govern-discovery-authority';
const createProductAction = 'create-product';
const productResourceType = 'commerce.catalog.product';
const createAction = 'create-product-category';
const localizedFactsAction = 'set-product-localized-facts';
const catalogModuleId = 'commerce.catalog';
const {
  1: { intent },
} = discoveryExpectedFacts['guest-czech-mug'];
const reason = 'D24 Guest Czech Mug discovery';
const evidenceRefs = ['fixture:guest-czech-mug:1'] as const;
const isProductRef = Schema.is(CatalogSearchProductRefSchema);
const isResourceId = Schema.is(DiscoveryResourceIdSchema);
const sameCreation = Schema.toEquivalence(VariantCreationClassificationSchema);
const sameProduct = Schema.toEquivalence(CatalogSearchProductRefSchema);
const sameVariant = Schema.toEquivalence(VariantRefSchema);
const unexpected = (action: string) => Effect.fail(new Error(`Discovery fixture ${action}: unexpected owner receipt`));

export const catalogActions =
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

export const seedDiscoveryPrivateDefinition = Effect.fn('Discovery.seedPrivateDefinition')(
  function* seedPrivateDefinition(access: DiscoveryCatalogAccess) {
    const action = definitionAction;
    const { attributeDefinitionRef, revision } = yield* catalogActions(access)(
      action,
      CreateAttributeDefinitionResultSchema,
      (...args) =>
        executeCreateAttributeDefinitionWithAuthorization(
          {
            label: 'Interníkartonáž',
            levels: ['PRODUCT'],
            meaning: 'Internal carton description for the Product',
            multiplicity: 'SINGLE',
            reason,
            specialStates: [],
            valueKind: 'TEXT',
          },
          ...args,
        ),
    );
    if (
      attributeDefinitionRef.tenantId !== access.tenantId ||
      !Schema.is(DiscoveryTenantIdSchema)(attributeDefinitionRef.tenantId) ||
      !isResourceId(attributeDefinitionRef.resourceId) ||
      revision !== 1
    ) {
      return yield* unexpected(action);
    }
    return attributeDefinitionRef;
  },
);

const createMug = Effect.fn('Discovery.createMug')(function* createMug(access: DiscoveryCatalogAccess, name: string) {
  const act = catalogActions(access);
  const { classification, initialVariantRevision, product, variantId } = yield* act(
    createProductAction,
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
    initialVariantRevision !== 1 ||
    product.revision !== 1 ||
    !sameProduct(variant.productRef, product.productRef) ||
    variant.variantRef.tenantId !== access.tenantId ||
    variant.variantRef.resourceId !== variantId
  ) {
    return yield* unexpected(createProductAction);
  }
  return {
    initialVariantRevision,
    name,
    productRef: product.productRef,
    revision: product.revision,
    variantRef: variant.variantRef,
  };
});

export { createMug };

type Mug = Effect.Success<ReturnType<typeof createMug>>;

const localizeProduct = Effect.fn('Discovery.localizeProduct')(function* localizeProduct(
  act: ReturnType<typeof catalogActions>,
  productRef: Mug['productRef'],
  locale: string,
  facts: { description?: string; name: string },
) {
  const localized = yield* act(localizedFactsAction, SetProductLocalizedFactsResultSchema, (...args) =>
    executeSetProductLocalizedFactsWithAuthorization(
      {
        evidenceRefs,
        expectedRevision: 0,
        facts,
        locale,
        productRef,
        reason,
      },
      ...args,
    ),
  );
  if (!localized.changed || localized.revision !== 1) {
    return yield* unexpected(localizedFactsAction);
  }
  return yield* Effect.void;
});

const confirmMember = Effect.fn('Discovery.confirmMember')(function* confirmMember(
  act: ReturnType<typeof catalogActions>,
  productRef: Mug['productRef'],
  variantRef: Mug['variantRef'],
  initialVariantRevision: number,
  axisRevision: number,
) {
  const confirmed = yield* act(confirmAction, ConfirmVariantCombinationResultSchema, (...args) =>
    executeConfirmVariantCombinationWithAuthorization(
      {
        evidenceRefs,
        expectedAxisRevision: axisRevision,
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
    confirmed.combinationAxisRevision !== axisRevision ||
    confirmed.variantRevision !== initialVariantRevision + 1 ||
    variant.lifecycle !== 'ACTIVE' ||
    !sameProduct(variant.productRef, productRef) ||
    !sameVariant(variant.variantRef, variantRef) ||
    variant.variantId !== variantRef.resourceId
  ) {
    return yield* unexpected(confirmAction);
  }
  return { combinationKey: confirmed.combinationKey, variantRevision: confirmed.variantRevision };
});
const publishMug = Effect.fn('Discovery.publishMug')(function* publishMug(
  act: ReturnType<typeof catalogActions>,
  { name, productRef, revision }: Pick<Mug, 'name' | 'productRef' | 'revision'>,
  englishTitle: string,
  members: readonly Mug['variantRef'][],
  description?: string,
) {
  yield* localizeProduct(
    act,
    productRef,
    intent.languageTag,
    description === undefined ? { name } : { description, name },
  );
  yield* localizeProduct(act, productRef, discoveryEnglish.languageTag, { name: englishTitle });
  const { changed, product } = yield* act('update-product', UpdateProductResultSchema, (...args) =>
    executeUpdateProductWithAuthorization(
      { expectedRevision: revision, productRef, reason, targetLifecycle: 'ACTIVE' },
      ...args,
    ),
  );

  if (
    !changed ||
    product.lifecycle !== 'ACTIVE' ||
    !Schema.is(CatalogRevisionNumberSchema)(product.revision) ||
    product.revision !== revision + 1 ||
    !sameProduct(product.productRef, productRef) ||
    product.variants.length !== members.length ||
    members.some(
      (member) =>
        !product.variants.some(
          (active) =>
            active.lifecycle === 'ACTIVE' &&
            active.variantId === member.resourceId &&
            sameProduct(active.productRef, productRef) &&
            sameVariant(active.variantRef, member),
        ),
    )
  ) {
    return yield* unexpected('update-product');
  }
  return { productRef: product.productRef, revision: product.revision };
});
const activateMug = Effect.fn('Discovery.activateMug')(function* activateMug(
  act: ReturnType<typeof catalogActions>,
  { initialVariantRevision, name, productRef, revision, variantRef }: Mug,
  englishTitle: string,
  description?: string,
) {
  const axes = yield* act(axesAction, GovernVariantAxesResultSchema, (...args) =>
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
    return yield* unexpected(axesAction);
  }
  const confirmed = yield* confirmMember(act, productRef, variantRef, initialVariantRevision, axes.axisRevision);
  const product = yield* publishMug(act, { name, productRef, revision }, englishTitle, [variantRef], description);
  return {
    axisRevision: axes.axisRevision,
    sources: {
      product: { resourceRef: product.productRef, revision: product.revision },
      variant: { resourceRef: variantRef, revision: confirmed.variantRevision },
    },
  };
});

type CatalogSources = Effect.Success<ReturnType<typeof activateMug>>['sources'];

/** Catalog's purchase acceptance needs an owner-confirmed decision before an untyped Product is selectable. */
const decideUntyped = Effect.fn('Discovery.decideUntyped')(function* decideUntyped(
  act: ReturnType<typeof catalogActions>,
  axisRevision: number,
  { product, variant }: CatalogSources,
) {
  const action = 'decide-product-type-unnecessary';
  const decision = yield* act(action, DecideProductTypeUnnecessaryResultSchema, (...args) =>
    executeDecideProductTypeUnnecessaryWithAuthorization(
      {
        decisionState: 'CONFIRMED',
        evidenceRefs,
        expectedAxisRevision: axisRevision,
        expectedDecisionRevision: 0,
        expectedProductRevision: product.revision,
        expectedValueRevisionTokens: [],
        expectedVariantRevisionTokens: [`${variant.resourceRef.resourceId}:${variant.revision}`],
        productRef: product.resourceRef,
        reason,
        structuredAttributesRequired: false,
        variantAxesRequired: false,
      },
      ...args,
    ),
  );
  if (
    !decision.changed ||
    decision.decisionState !== 'CONFIRMED' ||
    decision.decisionRevision !== 1 ||
    !sameProduct(decision.productRef, product.resourceRef)
  ) {
    return yield* unexpected(action);
  }
  return yield* Effect.void;
});

const confirmGtin = Effect.fn('Discovery.confirmGtin')(function* confirmGtin(
  act: ReturnType<typeof catalogActions>,
  code: string,
  target: ConfirmGtinPayload['target'],
) {
  const effectiveAt = DateTime.formatIso(yield* DateTime.now);
  const confirmed = yield* act('confirm-gtin', ConfirmGtinResultSchema, (...args) =>
    executeConfirmGtinWithAuthorization(
      {
        attributionEvidenceRef: evidenceRefs[0],
        code,
        effectiveAt,
        expectedRevision: 0,
        reason,
        target,
      },
      ...args,
    ),
  );
  if (confirmed.revision !== 1) {
    return yield* unexpected('confirm-gtin');
  }
  return yield* Effect.void;
});

const grantCode = Effect.fn('Discovery.grantCode')(function* grantCode(
  act: ReturnType<typeof catalogActions>,
  {
    resourceId,
    resourceType,
    tenantId,
  }: {
    resourceId: string;
    resourceType: 'commerce.catalog.variant' | 'commerce.catalog.package-definition';
    tenantId: string;
  },
  variantId: string,
  codeField: 'SKU' | 'GTIN',
) {
  const effectiveFrom = yield* DateTime.now;
  const grant = (field: 'SKU' | 'VARIANT_IDENTITY' | 'GTIN' | 'PACKAGE_ROLE', use: 'DISPLAY' | 'LOOKUP' | 'MATCH') =>
    ({
      decision: {
        effectiveFrom,
        revision: 1,
        state: 'GRANTED',
        target: {
          field,
          memberVariantId: variantId,
          resourceId,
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
  const isPackage = resourceType === 'commerce.catalog.package-definition';
  const changes = [
    grant(codeField, 'LOOKUP'),
    grant(codeField, 'MATCH'),
    grant(codeField, 'DISPLAY'),
    grant(isPackage ? 'PACKAGE_ROLE' : 'VARIANT_IDENTITY', 'DISPLAY'),
  ] as const;
  const granted = yield* act(authorityAction, GovernDiscoveryAuthorityResultSchema, (...args) =>
    executeGovernDiscoveryAuthorityWithAuthorization({ changes, reason }, ...args),
  );
  if (
    granted.changes.length !== changes.length ||
    new Set(granted.changes.map(({ id }) => id)).size !== changes.length ||
    granted.changes.some(({ kind, revision }) => kind !== 'FIELD_GRANT' || revision !== 1)
  ) {
    return yield* unexpected(authorityAction);
  }
  // Catalog returns committed heads in request order, even when it locks them in another order.
  return { ...changes[0], decision: { ...changes[0].decision, grantId: granted.changes[0].id } };
});

const reviseLookup = Effect.fn('Discovery.reviseLookup')(function* reviseLookup(
  act: ReturnType<typeof catalogActions>,
  lookup: Effect.Success<ReturnType<typeof grantCode>>,
  state: 'REVOKED' | 'GRANTED',
) {
  const revision = state === 'REVOKED' ? 2 : 3;
  const decision = { ...lookup.decision, effectiveFrom: yield* DateTime.now, revision, state };
  const change = { ...lookup, decision, expectedRevision: revision - 1 };
  const { changes } = yield* act(authorityAction, GovernDiscoveryAuthorityResultSchema, (...args) =>
    executeGovernDiscoveryAuthorityWithAuthorization({ changes: [change], reason }, ...args),
  );
  const [receipt] = changes;
  if (
    changes.length !== 1 ||
    receipt.kind !== lookup.kind ||
    receipt.id !== decision.grantId ||
    receipt.revision !== revision
  ) {
    return yield* unexpected(authorityAction);
  }
  return yield* Effect.void;
});

const assignCurrentSku = Effect.fn('Discovery.assignCurrentSku')(function* assignCurrentSku(
  act: ReturnType<typeof catalogActions>,
  { resourceId: variantId, tenantId }: Mug['variantRef'],
  code: string,
) {
  const assigned = yield* act('assign-sku', AssignSkuResultSchema, (...args) =>
    executeAssignSkuWithAuthorization(
      {
        code,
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
  return assigned.revision;
});

const initializeHierarchy = Effect.fn('Discovery.initializeHierarchy')(function* initializeHierarchy(
  act: ReturnType<typeof catalogActions>,
  tenantId: string,
) {
  // The classification reader requires the Tenant's hierarchy fence even for uncategorized Products.
  const category = yield* act(createAction, CreateProductCategoryResultSchema, (...args) =>
    executeCreateProductCategoryWithAuthorization({ name: 'Hrnky', reason }, ...args),
  );
  if (!category.changed || category.category.categoryRef.tenantId !== tenantId || category.hierarchyRevision !== 1) {
    return yield* unexpected(createAction);
  }
  return category.category.categoryRef;
});

export const seedDiscoveryCatalog = Effect.fn('Discovery.seedCatalog')(function* seedCatalog(
  access: DiscoveryCatalogAccess,
) {
  const act = catalogActions(access);
  const pricingCategory = yield* initializeHierarchy(act, access.tenantId);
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
  const { axisRevision, sources: permittedSources } = yield* activateMug(
    act,
    permitted,
    discoveryEnglish.permittedTitle,
  );
  yield* activateMug(act, hidden, discoveryEnglish.hiddenTitle);
  yield* decideUntyped(act, axisRevision, permittedSources);
  const expectedRevision = yield* assignCurrentSku(act, permitted.variantRef, discoveryFormerSku);
  const renamed = yield* act('rename-sku', RenameSkuResultSchema, (...args) =>
    executeRenameSkuWithAuthorization(
      {
        code: intent.permittedSku,
        evidenceRefs,
        expectedRevision,
        oldCode: discoveryFormerSku,
        reason,
        target: { kind: 'VARIANT', tenantId: access.tenantId, variantId: ids.permittedVariant },
      },
      ...args,
    ),
  );
  if (renamed.revision !== 1) {
    return yield* unexpected('rename-sku');
  }
  const lookup = yield* grantCode(act, permitted.variantRef, ids.permittedVariant, 'SKU');
  const revokeSkuLookup = yield* Effect.cached(
    Effect.gen(function* revokeSkuLookup() {
      yield* reviseLookup(act, lookup, 'REVOKED');
      return yield* Effect.cached(reviseLookup(act, lookup, 'GRANTED'));
    }),
  );
  return { catalog: ids, permittedSources, pricingCategory, revokeSkuLookup };
});

type PrivateDefinition = Effect.Success<ReturnType<typeof seedDiscoveryPrivateDefinition>>;
const sha256Hex = (material: string) => createHash('sha256').update(material).digest('hex');
// Cart hashes the digests of its population pages; an empty population is one page without entries. Catalog rechecks
// the token at assignment.
const emptyCartDigest = sha256Hex(sha256Hex('[]'));
const sameAssignment = Schema.toEquivalence(SetProductTypeResultSchema);
const sameApplicability = Schema.toEquivalence(GovernProductAttributeApplicabilityResultSchema);

const typeMug = Effect.fn('Discovery.typeMug')(function* typeMug(
  act: ReturnType<typeof catalogActions>,
  mug: Mug,
  definitions: readonly PrivateDefinition[],
  generation: string,
  level: 'PRODUCT' | 'VARIANT',
) {
  const { productRef, revision } = mug;
  const type = yield* act('create-product-type', CreateProductTypeResultSchema, (...args) =>
    executeCreateProductTypeWithAuthorization(
      {
        name: level === 'PRODUCT' ? 'Hrnky s obkladem' : 'Barevná glazura',
        reason,
        rules: definitions.map((attributeDefinitionRef) => ({
          attributeDefinitionRef,
          level,
          required: level === 'VARIANT',
        })),
      },
      ...args,
    ),
  );
  const { productTypeRef } = type;
  if (
    type.revision !== 1 ||
    productTypeRef.tenantId !== productRef.tenantId ||
    !isResourceId(productTypeRef.resourceId)
  ) {
    return yield* unexpected('create-product-type');
  }
  const assigned = yield* act('set-product-type', SetProductTypeResultSchema, (...args) =>
    executeSetProductTypeWithAuthorization(
      {
        expectedProductRevision: revision,
        impactBasis: `cart:v2:${productRef.tenantId}:${generation}:${emptyCartDigest}`,
        nextProductTypeRef: productTypeRef,
        productRef,
        reason,
      },
      ...args,
    ),
  );
  if (
    !sameAssignment(assigned, {
      currentProductTypeRef: productTypeRef,
      productRef,
      revision: revision + 1,
      unresolvedProductRefs: [],
    })
  ) {
    return yield* unexpected('set-product-type');
  }
  return { ...mug, revision: assigned.revision };
});
const applyAttribute = Effect.fn('Discovery.applyAttribute')(function* applyAttribute(
  act: ReturnType<typeof catalogActions>,
  { productRef }: Mug,
  attributeDefinitionRef: PrivateDefinition,
  variantLevel: boolean,
) {
  const basis = { attributeDefinitionRef, evidenceRefs, expectedRevision: null, productRef, reason } as const;
  const levels = { productLevel: !variantLevel, variantLevel };
  const applicability = yield* act(
    'govern-product-attribute-applicability',
    GovernProductAttributeApplicabilityResultSchema,
    (...args) => executeGovernProductAttributeApplicabilityWithAuthorization({ ...basis, ...levels }, ...args),
  );
  if (
    applicability.revision !== 1 ||
    !sameApplicability(applicability, {
      ...levels,
      attributeDefinitionRef,
      productRef,
      revision: applicability.revision,
    })
  ) {
    return yield* unexpected('govern-product-attribute-applicability');
  }
  if (variantLevel) {
    return yield* Effect.void;
  }
  const value = yield* act('set-product-attribute-values', SetProductAttributeValuesResultSchema, (...args) =>
    executeSetProductAttributeValuesWithAuthorization(
      {
        ...basis,
        classification: { evidenceRefs, kind: 'EVIDENCED_CORRECTION', reason },
        values: [{ kind: 'TEXT', text: discoveryPrivateFacts.privateAttribute }],
      },
      ...args,
    ),
  );
  if (value.revision !== 1 || value.state !== 'SET' || !isResourceId(value.attributeValueSetId)) {
    return yield* unexpected('set-product-attribute-values');
  }
  return yield* Effect.void;
});

const createBlue = Effect.fn('Discovery.createBlue')(function* createBlue(
  act: ReturnType<typeof catalogActions>,
  typed: Mug,
) {
  const { productRef, variantRef: red } = typed;
  const blue = { ...red, resourceId: randomUUID() };
  const classification = {
    affectsOpenSelection: true,
    evidenceRefs,
    kind: 'NEW_REALIZATION',
    newVariantRef: blue,
    productRef,
    reason,
  } as const;
  const created = yield* act(variantAction, CreateVariantResultSchema, (...args) =>
    executeCreateVariantWithAuthorization(
      { classification, evidenceRefs, expectedProductRevision: typed.revision, productRef, reason, variantRef: blue },
      ...args,
    ),
  );
  const { variant } = created;
  if (
    created.classification === undefined ||
    !sameCreation(created.classification, classification) ||
    variant.lifecycle !== 'WORK_IN_PROGRESS' ||
    !sameProduct(variant.productRef, productRef) ||
    !sameVariant(variant.variantRef, blue) ||
    variant.variantId !== blue.resourceId
  ) {
    return yield* unexpected(variantAction);
  }
  return blue;
});
const sameResource = Schema.toEquivalence(CatalogResourceRefSchema);
const sameUnitAssignment = Schema.toEquivalence(SetProductUnitTargetDivisibilityResultSchema);

/** The Tenant's one purchase Unit. Each Product Unit code is unique within the Tenant. */
const createPieceUnit = Effect.fn('Discovery.createPieceUnit')(function* createPieceUnit(
  act: ReturnType<typeof catalogActions>,
  tenantId: string,
) {
  const unitRef = {
    moduleId: catalogModuleId,
    resourceId: randomUUID(),
    resourceType: 'commerce.catalog.product-unit',
    tenantId,
  } as const;
  const rule = { rounding: 'UP', step: '1' } as const;
  const unit = yield* act('create-product-unit', CreateProductUnitResultSchema, (...args) =>
    executeCreateProductUnitWithAuthorization(
      { code: 'D24-PCS', evidenceRefs, label: 'Kus', reason, rule, unitRef },
      ...args,
    ),
  );
  if (
    !sameResource(unit.unit, unitRef) ||
    !sameResource(unit.ruleRevision.unit, unitRef) ||
    unit.ruleRevision.revision !== 1 ||
    unit.ruleRevision.step !== rule.step ||
    unit.ruleRevision.rounding !== rule.rounding ||
    unit.targetDivisibility !== undefined
  ) {
    return yield* unexpected('create-product-unit');
  }
  return unit;
});

type PieceUnit = Effect.Success<ReturnType<typeof createPieceUnit>>;

/** Catalog accepts a Variant as a purchase target only while its Product and Variant are Current and active. */
const assignPieceUnit = Effect.fn('Discovery.assignPieceUnit')(function* assignPieceUnit(
  act: ReturnType<typeof catalogActions>,
  unit: PieceUnit,
  expectedSources: CatalogSources,
) {
  const { resourceRef } = expectedSources.variant;
  const target = {
    targetId: resourceRef.resourceId,
    targetType: resourceRef.resourceType,
    tenantId: resourceRef.tenantId,
    unit: unit.unit,
  };
  const assignment = yield* act(
    'set-product-unit-target-divisibility',
    SetProductUnitTargetDivisibilityResultSchema,
    (...args) =>
      executeSetProductUnitTargetDivisibilityWithAuthorization(
        { divisible: false, evidenceRefs, expectedSources, reason, target },
        ...args,
      ),
  );
  if (
    !sameUnitAssignment(assignment, {
      ...unit,
      changed: true,
      targetDivisibility: { ...target, divisible: false, revision: 1 },
    })
  ) {
    return yield* unexpected('set-product-unit-target-divisibility');
  }
  return yield* Effect.void;
});

const createCapacity = Effect.fn('Discovery.createCapacity')(function* createCapacity(
  act: ReturnType<typeof catalogActions>,
  productRef: Mug['productRef'],
  fresh: (id: string) => boolean,
) {
  const { tenantId } = productRef;
  const createUnit = (code: string, dimension: string, meaning: string) =>
    Effect.gen(function* createMeasurementUnit() {
      const action = 'create-configuration-unit';
      const unitRef = {
        moduleId: productRef.moduleId,
        resourceId: randomUUID(),
        resourceType: 'commerce.catalog.unit',
        tenantId,
      } as const;
      if (!Schema.is(ConfigurationUnitRefSchema)(unitRef) || !fresh(unitRef.resourceId)) {
        return yield* unexpected(action);
      }
      const effectiveFrom = DateTime.formatIso(yield* DateTime.now);
      const { revision, unit } = yield* act(action, CreateConfigurationUnitResultSchema, (...args) =>
        executeCreateConfigurationUnitWithAuthorization(
          { code, dimension, effectiveFrom, evidenceRefs, meaning, reason, unitRef },
          ...args,
        ),
      );
      if (!sameResource(unit, unitRef) || revision !== 1 || !Schema.is(CatalogRevisionNumberSchema)(revision)) {
        return yield* unexpected(action);
      }
      return { revision, unitRef: unit };
    });
  const unitSymbol = 'ml';
  const unit = yield* createUnit(unitSymbol, 'volume', 'Millilitre');
  const foreignUnit = yield* createUnit('g', 'mass', 'Gram');
  const { attributeDefinitionRef: definitionRef, revision: definitionRevision } = yield* act(
    definitionAction,
    CreateAttributeDefinitionResultSchema,
    (...args) =>
      executeCreateAttributeDefinitionWithAuthorization(
        {
          label: 'Capacity',
          levels: ['VARIANT'],
          meaning: 'Mug capacity',
          measurement: { canonicalUnit: unitSymbol, decimalPlaces: 0, quantity: 'volume' },
          multiplicity: 'SINGLE',
          reason,
          specialStates: [],
          valueKind: 'MEASUREMENT',
        },
        ...args,
      ),
  );
  const capacityAttributeId = definitionRef.resourceId;
  if (definitionRevision !== 1 || definitionRef.tenantId !== tenantId || !fresh(capacityAttributeId)) {
    return yield* unexpected(definitionAction);
  }
  const capacity = {
    basis: { attributeDefinitionRef: definitionRef, definitionRevision, expectedAllowanceRevision: 0 },
    values: [
      { amount: 250, kind: 'MEASUREMENT', unit: unitSymbol },
      { amount: 350, kind: 'MEASUREMENT', unit: unitSymbol },
    ],
  } as const;
  return { capacity, foreignUnit, unit, unitSymbol };
});

const seedAxis = Effect.fn('Discovery.seedAxis')(function* seedAxis(
  act: ReturnType<typeof catalogActions>,
  mug: Mug,
  generation: string,
  englishTitle: string,
  identities: Set<string>,
  pieceUnit: PieceUnit,
  plainVariants: readonly Mug['variantRef'][],
) {
  const { productRef, variantRef: red } = mug;
  const { tenantId } = productRef;
  const fresh = (id: string) => {
    if (!isResourceId(id) || identities.has(id)) {
      return false;
    }
    identities.add(id);
    return true;
  };
  const value = (attributeDefinitionRef: PrivateDefinition, specialization: 'COLOR' | 'SIZE', label: string) =>
    Effect.gen(function* createValue() {
      const meaning = specialization === 'COLOR' ? `${label} glaze` : `${label} size`;
      const base = { attributeDefinitionRef, label, meaning, reason, specialization };
      const payload =
        specialization === 'COLOR'
          ? ({
              ...base,
              color: {
                distinctionEvidence: {
                  description: meaning,
                  kind: 'OTHER',
                  source: evidenceRefs[0],
                  sourceScope: 'Discovery fixture',
                },
              },
            } as const)
          : base;
      const { controlledValueRef, revision } = yield* act(
        'create-controlled-attribute-value',
        CreateControlledAttributeValueResultSchema,
        (...args) => executeCreateControlledAttributeValueWithAuthorization(payload, ...args),
      );
      if (revision !== 1 || controlledValueRef.tenantId !== tenantId || !fresh(controlledValueRef.resourceId)) {
        return yield* unexpected('create-controlled-attribute-value');
      }
      return { kind: 'CONTROLLED', valueRef: controlledValueRef } as const;
    });
  const createAxis = (specialization: 'COLOR' | 'SIZE', firstLabel: string, secondLabel: string) =>
    Effect.gen(function* createAxisDefinition() {
      const { attributeDefinitionRef, revision: definitionRevision } = yield* act(
        definitionAction,
        CreateAttributeDefinitionResultSchema,
        (...args) =>
          executeCreateAttributeDefinitionWithAuthorization(
            {
              controlledValueKind: specialization,
              label: specialization === 'COLOR' ? 'Glaze' : 'Velikost',
              levels: ['VARIANT'],
              meaning: specialization === 'COLOR' ? 'Glaze color' : 'Mug size',
              multiplicity: 'SINGLE',
              reason,
              specialStates: [],
              valueKind: 'CONTROLLED',
            },
            ...args,
          ),
      );
      if (
        definitionRevision !== 1 ||
        attributeDefinitionRef.tenantId !== tenantId ||
        !fresh(attributeDefinitionRef.resourceId)
      ) {
        return yield* unexpected(definitionAction);
      }
      const first = yield* value(attributeDefinitionRef, specialization, firstLabel);
      const second = yield* value(attributeDefinitionRef, specialization, secondLabel);
      return {
        basis: { attributeDefinitionRef, definitionRevision, expectedAllowanceRevision: 0 },
        values: [first, second],
      } as const;
    });
  const color = yield* createAxis('COLOR', 'Red', 'Blue');
  const size = yield* createAxis('SIZE', 'Malá', 'Velká');
  const { capacity, foreignUnit, unit, unitSymbol } = yield* createCapacity(act, productRef, fresh);
  const definitionRef = capacity.basis.attributeDefinitionRef;
  const capacityAttributeId = definitionRef.resourceId;
  const dimensions = [color, size, capacity];
  const definitions = dimensions.map(({ basis }) => basis.attributeDefinitionRef);
  const typed = yield* typeMug(act, mug, definitions, generation, 'VARIANT');
  const blue = yield* createBlue(act, typed);
  if (!fresh(blue.resourceId)) {
    return yield* unexpected(variantAction);
  }
  for (const definition of definitions) {
    yield* applyAttribute(act, typed, definition, true);
  }
  for (const [variantRef, index] of [
    [red, 0],
    [blue, 1],
  ] as const) {
    for (const {
      basis: { attributeDefinitionRef },
      values,
    } of dimensions) {
      const override = yield* act(
        'set-variant-attribute-override',
        SetVariantAttributeOverrideResultSchema,
        (...args) =>
          executeSetVariantAttributeOverrideWithAuthorization(
            {
              attributeDefinitionRef,
              classification: { evidenceRefs, kind: 'NON_MATERIAL', reason },
              evidenceRefs,
              expectedRevision: null,
              productRef,
              reason,
              values: [values[index]],
              variantRef,
            },
            ...args,
          ),
      );
      if (override.revision !== 1 || override.state !== 'SET' || !fresh(override.attributeValueSetId)) {
        return yield* unexpected('set-variant-attribute-override');
      }
    }
  }
  const axes = yield* act(axesAction, GovernVariantAxesResultSchema, (...args) =>
    executeGovernVariantAxesWithAuthorization(
      {
        axes: dimensions.map(({ basis }) => basis),
        classification: { evidenceRefs, kind: 'AXIS_ADDITION', reason },
        expectedAxisRevision: 0,
        productRef,
        reason,
      },
      ...args,
    ),
  );
  if (!axes.changed || axes.axisRevision !== 1 || !sameProduct(axes.productRef, productRef)) {
    return yield* unexpected(axesAction);
  }
  for (const { basis, values } of dimensions) {
    const allowed = yield* act('govern-variant-allowed-values', GovernVariantAllowedValuesResultSchema, (...args) =>
      executeGovernVariantAllowedValuesWithAuthorization(
        {
          ...basis,
          evidenceRefs,
          expectedAxisRevision: axes.axisRevision,
          productRef,
          reason,
          values,
        },
        ...args,
      ),
    );
    if (!allowed.changed || allowed.allowanceRevision !== 1 || !sameProduct(allowed.productRef, productRef)) {
      return yield* unexpected('govern-variant-allowed-values');
    }
  }
  const first = yield* confirmMember(act, productRef, red, mug.initialVariantRevision, axes.axisRevision);
  const second = yield* confirmMember(act, productRef, blue, 1, axes.axisRevision);
  if (first.combinationKey === second.combinationKey) {
    return yield* unexpected(confirmAction);
  }
  const published = yield* publishMug(act, typed, englishTitle, [red, blue]);
  const product = { resourceRef: published.productRef, revision: published.revision };
  for (const [variantRef, { variantRevision }] of [
    [red, first],
    [blue, second],
  ] as const) {
    yield* assignPieceUnit(act, pieceUnit, {
      product,
      variant: { resourceRef: variantRef, revision: variantRevision },
    });
  }
  yield* assignCurrentSku(act, red, discoveryAxisSku);
  yield* grantCode(act, red, red.resourceId, 'SKU');
  const attributeId = color.basis.attributeDefinitionRef.resourceId;
  const sizeAttributeId = size.basis.attributeDefinitionRef.resourceId;
  const effectiveFrom = yield* DateTime.now;
  const grant = ({ resourceId, resourceType }: Mug['variantRef'], attributeDefinitionId?: string) =>
    ({
      decision: {
        effectiveFrom,
        revision: 1,
        state: 'GRANTED',
        target: {
          ...(attributeDefinitionId === undefined
            ? { field: 'VARIANT_IDENTITY' as const }
            : { attributeDefinitionId, field: 'VARIANT_AXIS_VALUE' as const }),
          memberVariantId: resourceId,
          resourceId,
          resourceType,
          scope: 'B2C_GUEST_DISCOVERY',
          tenantId,
        },
        use: attributeDefinitionId === undefined ? 'DISPLAY' : 'FACET',
      },
      evidenceRefs,
      expectedRevision: 0,
      kind: 'FIELD_GRANT',
    }) as const;
  const changes = [
    grant(blue),
    grant(red, attributeId),
    grant(blue, attributeId),
    grant(red, sizeAttributeId),
    grant(blue, sizeAttributeId),
    grant(red, capacityAttributeId),
    grant(blue, capacityAttributeId),
    ...plainVariants.map((variant) => grant(variant)),
    { decision: { definitionRef, expectedRevision: 0, unit, unitSymbol }, kind: 'MEASUREMENT_UNIT_BINDING' },
  ] as const;
  const granted = yield* act(authorityAction, GovernDiscoveryAuthorityResultSchema, (...args) =>
    executeGovernDiscoveryAuthorityWithAuthorization({ changes, reason }, ...args),
  );
  if (
    granted.changes.length !== changes.length ||
    new Set(granted.changes.map(({ id }) => id)).size !== changes.length ||
    granted.changes.some(
      ({ id, kind, revision }, index) => !fresh(id) || kind !== changes[index]?.kind || revision !== 1,
    )
  ) {
    return yield* unexpected(authorityAction);
  }
  return {
    attributeId,
    blueId: color.values[1].valueRef.resourceId,
    blueVariantId: blue.resourceId,
    capacityAttributeId,
    foreignUnitId: foreignUnit.unitRef.resourceId,
    largeId: size.values[1].valueRef.resourceId,
    productId: productRef.resourceId,
    redId: color.values[0].valueRef.resourceId,
    redVariantId: red.resourceId,
    sizeAttributeId,
    smallId: size.values[0].valueRef.resourceId,
    unitId: unit.unitRef.resourceId,
  };
});

const createDistinctProducts = Effect.fn('Discovery.createDistinctProducts')(function* createDistinctProducts(
  access: DiscoveryCatalogAccess,
  names: readonly string[],
) {
  const identities = new Set<string>();
  const products: Mug[] = [];
  for (const name of names) {
    const product = yield* createMug(access, name);
    identities.add(product.productRef.resourceId);
    identities.add(product.variantRef.resourceId);
    products.push(product);
    if (identities.size !== products.length * 2) {
      return yield* Effect.fail(new Error('Discovery fixture needs distinct Catalog identities'));
    }
  }
  return { identities, products };
});

export const seedDiscoveryDeniedProduct = Effect.fn('Discovery.seedDeniedProduct')(function* seedDeniedProduct(
  access: DiscoveryCatalogAccess,
) {
  const product = yield* createMug(access, discoveryDeniedProduct.title);
  const deniedProductId = product.productRef.resourceId;
  const deniedVariantId = product.variantRef.resourceId;
  if (!isResourceId(deniedProductId) || deniedProductId === deniedVariantId) {
    return yield* unexpected(createProductAction);
  }
  yield* activateMug(catalogActions(access), product, discoveryDeniedProduct.englishTitle);
  return { deniedProductId, deniedVariantId };
});

export const seedDiscoverySecondCatalog = Effect.fn('Discovery.seedSecondCatalog')(function* seedSecondCatalog(
  access: DiscoveryCatalogAccess,
) {
  const act = catalogActions(access);
  yield* initializeHierarchy(act, access.tenantId);
  const {
    identities,
    products: [first, second],
  } = yield* createDistinctProducts(access, discoverySecondCorpus.products);
  if (first === undefined || second === undefined || ![...identities].every(isResourceId)) {
    return yield* unexpected(createProductAction);
  }
  yield* activateMug(act, first, discoverySecondCorpus.englishProducts[0]);
  yield* activateMug(act, second, discoverySecondCorpus.englishProducts[1]);
  yield* assignCurrentSku(act, first.variantRef, intent.permittedSku);
  yield* grantCode(act, first.variantRef, first.variantRef.resourceId, 'SKU');
  return {
    productIds: [first.productRef.resourceId, second.productRef.resourceId],
    variantIds: [first.variantRef.resourceId, second.variantRef.resourceId],
  } as const;
});

export const seedDiscoveryMaximumProducts = Effect.fn('Discovery.seedMaximumProducts')(function* seedMaximumProducts(
  access: DiscoveryCatalogAccess,
) {
  const act = catalogActions(access);
  const { products } = yield* createDistinctProducts(access, discoveryMaximumCorpus.products);
  for (const [index, product] of products.entries()) {
    yield* activateMug(act, product, `Zincware ${index + 101}`);
  }
  return { maximumProductIds: Object.freeze(products.map(({ productRef }) => productRef.resourceId)) };
});

export const seedDiscoveryRankingProducts = Effect.fn('Discovery.seedRankingProducts')(function* seedRankingProducts(
  access: DiscoveryCatalogAccess,
) {
  const act = catalogActions(access);
  const { products } = yield* createDistinctProducts(access, discoveryRankingCorpus.products);
  for (const [index, product] of products.entries()) {
    yield* activateMug(act, product, `Table cover ${index + 1}`, discoveryMaximumCorpus.query);
  }
  const [known] = products;
  if (!known) {
    return yield* Effect.fail(new Error('Discovery fixture needs a known ranking Product'));
  }
  const knownVariantId = known.variantRef.resourceId;
  yield* assignCurrentSku(act, known.variantRef, discoveryInventory.oldSku);
  const lookup = yield* grantCode(act, known.variantRef, knownVariantId, 'SKU');
  const revokeKnownLookup = yield* Effect.cached(reviseLookup(act, lookup, 'REVOKED'));
  return {
    knownVariantId,
    rankingProductIds: Object.freeze(products.map(({ productRef }) => productRef.resourceId)),
    revokeKnownLookup,
  };
});

export const seedDiscoveryInventoryProduct = Effect.fn('Discovery.seedInventoryProduct')(function* seedInventoryProduct(
  access: DiscoveryCatalogAccess,
) {
  const act = catalogActions(access);
  const product = yield* createMug(access, discoveryInventory.newTitle);
  const productId = product.productRef.resourceId;
  const variantId = product.variantRef.resourceId;
  if (productId === variantId) {
    return yield* Effect.fail(new Error('Discovery fixture needs distinct Catalog identities'));
  }
  yield* activateMug(act, product, 'Porcelain teapot');
  yield* assignCurrentSku(act, product.variantRef, discoveryInventory.newSku);
  yield* grantCode(act, product.variantRef, variantId, 'SKU');
  return { productId, variantId };
});

/** The fourth limit Product carries the lexical description. The others repeat the maximum query. */
export const discoveryLimitDescription = (index: number) =>
  index === 3
    ? `${discoveryAxisSku} ${discoveryVariantGtin} stěna židle lampa dětský stůl televizorů Yellow ${discoveryMaximumCorpus.query}`
    : discoveryMaximumCorpus.query;

/** Rename one published Product in Czech through Catalog. Search learns of it only from Catalog's notice. */
export const renameDiscoveryProduct = Effect.fn('Discovery.renameProduct')(function* renameProduct(
  access: DiscoveryCatalogAccess,
  rename: {
    readonly description: string;
    readonly expectedRevision: number;
    readonly name: string;
    readonly productId: string;
  },
) {
  const productRef = yield* Schema.decodeUnknownEffect(CatalogSearchProductRefSchema)({
    moduleId: catalogModuleId,
    resourceId: rename.productId,
    resourceType: productResourceType,
    tenantId: access.tenantId,
  }).pipe(Effect.mapError(() => new Error(`Discovery fixture ${localizedFactsAction}: invalid Product reference`)));
  const localized = yield* catalogActions(access)(
    localizedFactsAction,
    SetProductLocalizedFactsResultSchema,
    (...args) =>
      executeSetProductLocalizedFactsWithAuthorization(
        {
          evidenceRefs,
          expectedRevision: rename.expectedRevision,
          facts: { description: rename.description, name: rename.name },
          locale: intent.languageTag,
          productRef,
          reason,
        },
        ...args,
      ),
  );
  if (!localized.changed || localized.revision !== rename.expectedRevision + 1) {
    return yield* unexpected(localizedFactsAction);
  }
  return localized.revision;
});

export const seedDiscoveryLimitProducts = Effect.fn('Discovery.seedLimitProducts')(function* seedLimitProducts(
  access: DiscoveryCatalogAccess,
  definitionRef: PrivateDefinition,
  generation: string,
) {
  const act = catalogActions(access);
  const { identities, products } = yield* createDistinctProducts(access, discoveryLimitCorpus.products);
  const [unpriced, dual] = products;
  const gtin = products.at(4);
  if (unpriced === undefined || dual === undefined) {
    return yield* Effect.fail(new Error('Discovery fixture needs a second limit Product'));
  }
  if (gtin === undefined) {
    return yield* Effect.fail(new Error('Discovery fixture needs a fifth limit Product'));
  }
  const gtinVariantId = gtin.variantRef.resourceId;
  let axis: DiscoveryAxis | undefined;
  // Catalog verifies every selection on the Retail page, including unpriced and unstocked variants.
  const plainVariants: Mug['variantRef'][] = [];
  const dualVariantId = dual.variantRef.resourceId;
  const pieceUnit = yield* createPieceUnit(act, access.tenantId);
  for (const [index, product] of products.entries()) {
    const draft = index === 0 ? yield* typeMug(act, product, [definitionRef], generation, 'PRODUCT') : product;
    const englishTitle = discoveryEnglish.products[index];
    if (englishTitle === undefined) {
      return yield* Effect.fail(new Error('Discovery fixture needs an English title for each limit Product'));
    }
    if (index === 5) {
      axis = yield* seedAxis(act, draft, generation, englishTitle, identities, pieceUnit, plainVariants);
      continue;
    }
    if (index === 0) {
      yield* applyAttribute(act, draft, definitionRef, false);
    }
    const { axisRevision, sources } = yield* activateMug(act, draft, englishTitle, discoveryLimitDescription(index));
    // The first limit Product is typed; the others are untyped and need Catalog's confirmed decision.
    if (index !== 0) {
      yield* decideUntyped(act, axisRevision, sources);
    }
    yield* assignPieceUnit(act, pieceUnit, sources);
    if (index === 0) {
      yield* assignCurrentSku(act, product.variantRef, discoveryPrivateFacts.historicalSku);
    } else if (product === dual) {
      yield* assignCurrentSku(act, dual.variantRef, discoveryDualSku);
      yield* grantCode(act, dual.variantRef, dualVariantId, 'SKU');
    } else if (product === gtin) {
      yield* confirmGtin(act, discoveryVariantGtin, {
        kind: 'VARIANT',
        tenantId: access.tenantId,
        variantId: gtinVariantId,
      });
      yield* grantCode(act, gtin.variantRef, gtinVariantId, 'GTIN');
    }
    if (product !== dual && product !== gtin) {
      plainVariants.push(product.variantRef);
    }
  }
  if (!axis) {
    return yield* unexpected('axis Product');
  }
  return {
    axis,
    dualVariantId,
    gtinVariantId,
    limitProductIds: products.map(({ productRef }) => productRef.resourceId),
    pieceUnit,
    unpricedVariantId: unpriced.variantRef.resourceId,
  };
});

export const discoveryPackageGtin = '4006381333931';

export const seedDiscoveryPackage = Effect.fn('Discovery.seedPackage')(function* seedPackage(
  access: DiscoveryCatalogAccess,
  expectedSources: CatalogSources,
  unit: PieceUnit,
) {
  const act = catalogActions(access);
  const { tenantId } = access;
  const scope = { moduleId: catalogModuleId, tenantId } as const;
  const definitionRef = {
    ...scope,
    resourceId: randomUUID(),
    resourceType: 'commerce.catalog.package-definition',
  } as const;
  // Current Product detail checks the bare Variant, independently of its package content.
  const form = { productRef: expectedSources.product.resourceRef, variantRef: expectedSources.variant.resourceRef };
  yield* assignPieceUnit(act, unit, expectedSources);
  const content = { amount: '6', effectiveAt: DateTime.formatIso(yield* DateTime.now), form, unitRef: unit.unit };
  const draft = yield* act('create-package-definition', CreatePackageDefinitionResultSchema, (...args) =>
    executeCreatePackageDefinitionWithAuthorization({ content, definitionRef, evidenceRefs, reason }, ...args),
  );
  const matches = (receipt: typeof draft, revision: number) =>
    sameResource(receipt.definitionRef, definitionRef) &&
    sameResource(receipt.contentRevision.resourceRef, definitionRef) &&
    receipt.contentRevision.revision === revision &&
    receipt.contentRevision.revisionId === undefined;
  if (!matches(draft, 1)) {
    return yield* unexpected('create-package-definition');
  }
  const active = yield* act('activate-package-definition', ActivatePackageDefinitionResultSchema, (...args) =>
    executeActivatePackageDefinitionWithAuthorization(
      { evidenceRefs, expectedCurrent: draft.contentRevision, reason },
      ...args,
    ),
  );
  if (!matches(active, 2)) {
    return yield* unexpected('activate-package-definition');
  }
  const packageDefinitionId = active.definitionRef.resourceId;
  yield* confirmGtin(act, discoveryPackageGtin, { kind: 'PACKAGE_LEVEL', packageDefinitionId, tenantId });
  yield* grantCode(act, active.definitionRef, form.variantRef.resourceId, 'GTIN');
  return { contentRevision: active.contentRevision.revision, packageDefinitionId };
});

// PRICING requires a direct Category even for unpriced candidates. The hierarchy root has no discovery grants.
export const classifyDiscoveryRetail = Effect.fn('Discovery.classifyRetail')(function* classifyRetail(
  access: DiscoveryCatalogAccess,
  categoryRef: Effect.Success<ReturnType<typeof initializeHierarchy>>,
  productIds: Effect.Success<ReturnType<typeof seedDiscoveryLimitProducts>>['limitProductIds'],
) {
  const act = catalogActions(access);
  const action = 'add-product-category-assignment';
  for (const resourceId of productIds) {
    const productRef = {
      moduleId: catalogModuleId,
      resourceId,
      resourceType: productResourceType,
      tenantId: access.tenantId,
    } as const;
    const assignment = yield* act(action, AddProductCategoryAssignmentResultSchema, (...args) =>
      executeAddProductCategoryAssignmentWithAuthorization({ categoryRef, productRef, reason }, ...args),
    );
    if (
      !assignment.changed ||
      !sameProduct(assignment.productRef, productRef) ||
      !sameResource(assignment.categoryRef, categoryRef)
    ) {
      return yield* unexpected(action);
    }
  }
  return yield* Effect.void;
});

export const seedDiscoveryCategories = Effect.fn('Discovery.seedCategories')(function* seedCategories(
  access: DiscoveryCatalogAccess,
  catalog: Effect.Success<ReturnType<typeof seedDiscoveryCatalog>>['catalog'],
  purpose: 'visibility' | 'limits',
) {
  const act = catalogActions(access);
  const { tenantId } = access;
  const resourceType = 'commerce.catalog.product-category';
  const locale = intent.languageTag;
  const categoryIds = new Set<string>();
  type Category = (typeof CreateProductCategoryResultSchema.Type)['category'];
  const create = (name: string, parentRef?: Category['categoryRef']) =>
    Effect.gen(function* createCategory() {
      const { category, changed, hierarchyRevision } = yield* act(
        createAction,
        CreateProductCategoryResultSchema,
        (...args) =>
          executeCreateProductCategoryWithAuthorization(
            parentRef === undefined ? { name, reason } : { name, parentRef, reason },
            ...args,
          ),
      );
      const { resourceId } = category.categoryRef;
      if (
        !changed ||
        hierarchyRevision !== categoryIds.size + 2 ||
        category.categoryRef.tenantId !== tenantId ||
        !isResourceId(resourceId) ||
        categoryIds.has(resourceId) ||
        category.lifecycle !== 'ACTIVE' ||
        category.revision !== 1 ||
        (parentRef === undefined
          ? category.parentRef !== undefined
          : category.parentRef === undefined || !sameResource(category.parentRef, parentRef)) ||
        category.name !== name
      ) {
        return yield* unexpected(createAction);
      }
      categoryIds.add(resourceId);
      return category;
    });
  const approve = ({ categoryRef: { resourceId }, name }: Category) =>
    ({
      decision: { label: name, locale, resourceId, resourceType, revision: 1, state: 'APPROVED', tenantId },
      expectedRevision: 0,
      kind: 'LOCALIZED_LABEL',
    }) as const;
  // Both approved labels match the query; only guest disclosure distinguishes the two roots.
  const permitted = yield* create('Porcelánové hrnky');
  const hidden = yield* create('Porcelánové šálky');
  const permittedCategory = permitted.categoryRef.resourceId;
  const hiddenCategory = hidden.categoryRef.resourceId;
  const limits =
    purpose === 'limits' ? yield* Effect.all(discoveryLimitCorpus.categories.map((name) => create(name))) : [];
  const limitCategoryIds: readonly string[] = limits.map(({ categoryRef }) => categoryRef.resourceId);
  const browse = yield* create('Keramika');
  const browseCategory = browse.categoryRef.resourceId;
  const { categoryRef } = yield* create('Servírování', browse.categoryRef);
  const browseChild = categoryRef.resourceId;
  const assignAction = 'add-product-category-assignment';
  for (const [resourceId, revision] of [
    [catalog.permitted, 1],
    [catalog.hidden, 2],
  ] as const) {
    const productRef = {
      moduleId: catalogModuleId,
      resourceId,
      resourceType: productResourceType,
      tenantId,
    } as const;
    const assignment = yield* act(assignAction, AddProductCategoryAssignmentResultSchema, (...args) =>
      executeAddProductCategoryAssignmentWithAuthorization({ categoryRef, productRef, reason }, ...args),
    );
    if (
      !assignment.changed ||
      assignment.assignmentRevision !== revision ||
      !sameProduct(assignment.productRef, productRef) ||
      !sameResource(assignment.categoryRef, categoryRef)
    ) {
      return yield* unexpected(assignAction);
    }
  }
  const effectiveFrom = yield* DateTime.now;
  const grant = (
    resourceId: string,
    dimensions: { field: 'CATEGORY_IDENTITY' } | { field: 'CATEGORY_LABEL'; language: typeof locale },
    use: 'DISPLAY' | 'MATCH' | 'FACET',
  ) =>
    ({
      decision: {
        effectiveFrom,
        revision: 1,
        state: 'GRANTED',
        target: {
          ...dimensions,
          resourceId,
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
  const changes = [
    approve(permitted),
    approve(hidden),
    ...limits.map(approve),
    approve(browse),
    grant(browseCategory, { field: 'CATEGORY_IDENTITY' }, 'FACET'),
    grant(browseChild, { field: 'CATEGORY_IDENTITY' }, 'FACET'),
    ...[permittedCategory, ...limitCategoryIds, browseCategory].flatMap((id) => [
      grant(id, { field: 'CATEGORY_IDENTITY' }, 'DISPLAY'),
      grant(id, { field: 'CATEGORY_LABEL', language: locale }, 'DISPLAY'),
      grant(id, { field: 'CATEGORY_LABEL', language: locale }, 'MATCH'),
    ]),
  ] as const;
  const granted = yield* act(authorityAction, GovernDiscoveryAuthorityResultSchema, (...args) =>
    executeGovernDiscoveryAuthorityWithAuthorization({ changes, reason }, ...args),
  );
  if (
    granted.changes.length !== changes.length ||
    new Set(granted.changes.map(({ id }) => id)).size !== changes.length ||
    granted.changes.some(({ kind, revision }, index) => kind !== changes[index]?.kind || revision !== 1)
  ) {
    return yield* unexpected(authorityAction);
  }
  return { browseCategory, browseChild, hiddenCategory, limitCategoryIds, permittedCategory };
});

/**
 * Published Products for business-buyer discovery, each with its Czech and English title. `hierarchy` first
 * initializes the Tenant's Category hierarchy, as a fresh Catalog needs before its first discovery build.
 */
export const seedDiscoveryCompanyProducts = Effect.fn('Discovery.seedCompanyProducts')(function* seedCompanyProducts(
  access: DiscoveryCatalogAccess,
  titles: readonly { readonly czech: string; readonly english: string }[],
  hierarchy: boolean,
) {
  const act = catalogActions(access);
  if (hierarchy) {
    yield* initializeHierarchy(act, access.tenantId);
  }
  const { identities, products } = yield* createDistinctProducts(
    access,
    titles.map(({ czech }) => czech),
  );
  if (products.length !== titles.length || ![...identities].every(isResourceId)) {
    return yield* unexpected(createProductAction);
  }
  // Axis and publication revisions are local to one Product, never shared across these identities.
  yield* Effect.forEach(
    products,
    (product, index) => activateMug(act, product, titles[index]?.english ?? product.name),
    { concurrency: 2, discard: true },
  );
  return products.map(({ productRef }) => productRef.resourceId);
});

// Shared with the converted-unit scenario, which seeds its own measured Variant Axes.
export { applyAttribute, confirmMember, createBlue, publishMug, typeMug };

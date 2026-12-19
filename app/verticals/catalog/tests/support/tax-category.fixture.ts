/*
 * Catalog's own fixture for the tax category (#1722, #1730): one Product with a Variant and its Product Type, the
 * Attribute Definitions of meaning `TAX_CATEGORY` declared for it, and the value Catalog's own persistence writes.
 */
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { Effect } from 'effect';
import { randomUUID } from 'node:crypto';

import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import {
  attributeDefinitionRevisions,
  attributeDefinitions,
  productAttributeApplicability,
  productAttributeApplicabilityRevisions,
  productTypeAssignmentEvents,
  productTypeAssignments,
  productTypeRevisionAttributes,
  productTypeRevisions,
  productTypes,
  productVariants,
  products,
} from '../../src/database/schema.ts';
import type { catalogRelations } from '../../src/database/schema.ts';
import { attributeValuesPersistenceForScope } from '../../src/persistence/attribute-values-persistence.ts';

type CatalogAdmin = TestDatabaseFromClient<typeof catalogRelations>;

export interface TaxedProduct {
  readonly principalId: string;
  readonly productId: string;
  readonly tenantId: string;
  readonly typeId: string;
  readonly variantId: string;
}

const createdBy = (principalId: string) => ({
  createdByActionInvocationId: randomUUID(),
  createdByPrincipalId: principalId,
});

export const seedTaxedProduct = Effect.fn('TaxCategoryFixture.seedProduct')(function* seedProduct(
  admin: CatalogAdmin,
  { principalId, productId, tenantId, typeId, variantId }: TaxedProduct,
) {
  const created = createdBy(principalId);
  yield* admin.insert(products).values({ ...created, lifecycleState: 'ACTIVE', productId, tenantId });
  yield* admin.insert(productVariants).values({ ...created, productId, tenantId, variantId });
  yield* admin.insert(productTypes).values({ ...created, name: 'Taxed Product', productTypeId: typeId, tenantId });
  yield* admin.insert(productTypeRevisions).values({
    actingPrincipalId: principalId,
    actionInvocationId: randomUUID(),
    effectiveAt: new Date('2020-01-01T00:00:00.000Z'),
    productTypeId: typeId,
    reason: 'Fixture type revision',
    revision: 1,
    tenantId,
  });
  const assignment = randomUUID();
  yield* admin.transaction((transaction) =>
    Effect.gen(function* assignType() {
      yield* transaction.insert(productTypeAssignmentEvents).values({
        actingPrincipalId: principalId,
        actionInvocationId: assignment,
        assignmentRevision: 1,
        nextProductTypeId: typeId,
        productId,
        reason: 'Fixture Product Type assignment',
        tenantId,
      });
      yield* transaction.insert(productTypeAssignments).values({
        assignedByActionInvocationId: assignment,
        assignedByPrincipalId: principalId,
        productId,
        productTypeId: typeId,
        tenantId,
      });
    }),
  );
});

export const declareTaxCategory = Effect.fn('TaxCategoryFixture.declare')(function* declare(
  admin: CatalogAdmin,
  { principalId, productId, tenantId, typeId }: TaxedProduct,
  attributeDefinitionId: string,
  meaning = 'TAX_CATEGORY',
  levels: readonly ('PRODUCT' | 'VARIANT')[] = ['PRODUCT', 'VARIANT'],
) {
  const created = createdBy(principalId);
  const rules = {
    allowsNone: 0,
    allowsNotApplicable: 0,
    allowsUnknown: 0,
    applicableLevels: [...levels],
    attributeDefinitionId,
    meaning,
    multiplicity: 'SINGLE',
    name: `${meaning} ${attributeDefinitionId}`,
    tenantId,
    valueKind: 'TEXT',
  };
  yield* admin.insert(attributeDefinitions).values({ ...created, ...rules });
  yield* admin.insert(attributeDefinitionRevisions).values({
    ...rules,
    actingPrincipalId: principalId,
    actionInvocationId: randomUUID(),
    effectiveAt: new Date('2020-01-01T00:00:00.000Z'),
    evidenceRefs: [],
    reason: 'Fixture tax category definition',
    revision: 1,
  });
  yield* admin.insert(productTypeRevisionAttributes).values(
    levels.map((level) => ({
      attributeDefinitionId,
      level,
      productTypeId: typeId,
      requirement: 'OPTIONAL' as const,
      revision: 1,
      tenantId,
    })),
  );
  yield* admin.transaction((transaction) =>
    Effect.gen(function* declareApplicability() {
      const declared = {
        attributeDefinitionId,
        productId,
        productLevel: levels.includes('PRODUCT'),
        tenantId,
        variantLevel: levels.includes('VARIANT'),
      };
      yield* transaction.insert(productAttributeApplicability).values({ ...declared, currentRevision: 1 });
      yield* transaction.insert(productAttributeApplicabilityRevisions).values({
        ...declared,
        actingPrincipalId: principalId,
        actionInvocationId: randomUUID(),
        evidenceRefs: [],
        reason: 'Fixture tax category declaration',
        revision: 1,
      });
    }),
  );
});

/** Writes the Product's value in the given tenant transaction of the runtime role. */
export const setTaxCategory = Effect.fn('TaxCategoryFixture.setValue')(function* setValue(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  { principalId, productId, tenantId }: TaxedProduct,
  input: { readonly attributeDefinitionId: string; readonly category: string },
) {
  const values = yield* attributeValuesPersistenceForScope(transaction, scope);
  yield* values.setProductValues({
    actionInvocationId: randomUUID(),
    attributeDefinitionRef: {
      moduleId: 'commerce.catalog',
      resourceId: input.attributeDefinitionId,
      resourceType: 'commerce.catalog.attribute-definition',
      tenantId,
    },
    expectedRevision: null,
    principalId,
    productRef: {
      moduleId: 'commerce.catalog',
      resourceId: productId,
      resourceType: 'commerce.catalog.product',
      tenantId,
    },
    reason: 'Tax category of the Product',
    values: [{ kind: 'TEXT', text: input.category }],
  });
});

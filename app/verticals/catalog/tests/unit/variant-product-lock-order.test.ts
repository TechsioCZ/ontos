import { unrecordedStaffContext } from '@app/core-runtime/testing/staff-writers';
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import { catalogMediaPersistenceForScope } from '../../src/persistence/catalog-media-persistence.ts';
import { skuPersistenceForScope } from '../../src/persistence/sku-persistence.ts';
import {
  LEDGER_INSTANT,
  ledgerPrincipalId,
  ledgerScope,
  ledgerTenantId,
  lockedRowsOf,
  recordStatements,
} from '../support/import-statement-ledger.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const productId = '00000001-0000-4000-8000-000000000001';
const variantId = '00000002-0000-4000-8000-000000000001';
const packageDefinitionId = '00000003-0000-4000-8000-000000000001';
const unitId = '00000004-0000-4000-8000-000000000001';
const change = {
  actionInvocationId: '00000005-0000-4000-8000-000000000001',
  evidenceRefs: ['fixture:locks'],
  principalId: ledgerPrincipalId,
  reason: 'Lock order',
};
const form = { product_id: productId, tenant_id: ledgerTenantId, variant_id: variantId };
const packaged = { ...form, package_definition_id: packageDefinitionId };
const tables = {
  package_content_revisions: [
    {
      ...packaged,
      amount: '6',
      lifecycle_state: 'ACTIVE',
      revision: 1,
      unit_resource_id: unitId,
      unit_resource_type: 'commerce.catalog.product-unit',
    },
  ],
  package_definitions: [
    {
      ...packaged,
      current_option_revision: 1,
      current_revision: 1,
      lifecycle_state: 'ACTIVE',
      option_state: 'ACTIVE',
    },
  ],
  package_option_role_revisions: [
    {
      ...packaged,
      content_revision: 1,
      independently_requested: true,
      loose_units_substitutable: false,
      revision: 1,
      state: 'ACTIVE',
    },
  ],
  product_units: [{ lifecycle_state: 'ACTIVE', tenant_id: ledgerTenantId, unit_id: unitId }],
  product_variants: [{ ...form, current_revision: 1, lifecycle_state: 'ACTIVE' }],
  products: [{ current_revision: 1, lifecycle_state: 'ACTIVE', product_id: productId, tenant_id: ledgerTenantId }],
};
const PRODUCT_THEN_VARIANT = ['products update', 'product_variants update'];
const parentLocks = (locks: readonly string[]) => locks.filter((lock) => PRODUCT_THEN_VARIANT.includes(lock));

// A GTIN, a unit target and a Variant change lock the Product and then the Variant. A write that takes the two the
// other way round deadlocks with them, and PostgreSQL aborts one of the two.
describe('the one order in which Catalog writes lock a Product and its Variant', () => {
  it.layer(NodeCrypto.layer)((suite) => {
    suite.effect('locks the Product first for the SKU of a Package Option', () =>
      Effect.gen(function* packageOptionSku() {
        // The ledger holds no effective date, so every revision reads as long past.
        yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(LEDGER_INSTANT)));
        const { statements, value } = yield* recordStatements(tables, (transaction) =>
          skuPersistenceForScope(transaction, ledgerScope).assign({
            ...change,
            code: 'BOX-6',
            expectedRevision: 0,
            target: { kind: 'PACKAGE_OPTION', packageDefinitionId, tenantId: ledgerTenantId },
          }),
        );
        expect(value).toMatchObject({ revision: 1 });
        expect(parentLocks(lockedRowsOf(statements))).toEqual(PRODUCT_THEN_VARIANT);
      }).pipe(Effect.provideContext(unrecordedStaffContext), withStandInDatabaseClock),
    );
  });

  it.effect('locks the Product first for the media of a Variant, whose first set references that Product', () =>
    Effect.gen(function* variantMedia() {
      const { statements, value } = yield* recordStatements(tables, (transaction) =>
        catalogMediaPersistenceForScope(transaction, ledgerScope).assign({
          ...change,
          assignmentId: '00000006-0000-4000-8000-000000000001',
          expectedSetRevision: 0,
          order: 1,
          purpose: 'photo',
          resourceKind: 'MEDIA',
          resourceRef: {
            moduleId: 'media.assets',
            resourceId: 'photo-1',
            resourceType: 'media.assets.media-asset',
            tenantId: ledgerTenantId,
          },
          subjectRef: {
            moduleId: 'commerce.catalog',
            resourceId: variantId,
            resourceType: 'commerce.catalog.variant',
            tenantId: ledgerTenantId,
          },
        }),
      );
      expect(value).toMatchObject({ setRevision: 1 });
      expect(parentLocks(lockedRowsOf(statements))).toEqual(PRODUCT_THEN_VARIANT);
    }),
  );
});

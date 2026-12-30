import { NodeCrypto } from '@effect/platform-node';
import { UnrecordedStaffWritersLive } from '@app/core-runtime/testing/staff-writers';
import { Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { getReadServiceFactory } from '../../../../packages/core-runtime/src/reads/definition.ts';
import { CatalogVariantOnHandPageRequestSchema } from '../../shared/apis/catalog-variant-on-hand-page.ts';
import { InventorySourceAssertionSchema } from '../../shared/domain/inventory-source-assertion.ts';
import { InventoryBackendConfigurationSchema } from '../../shared/domain/inventory-backend-configuration.ts';
import { catalogVariantOnHandPageRead } from '../../src/api/catalog-variant-on-hand-page.read.ts';
import { readCatalogVariantOnHandPage } from '../../src/services/catalog-variant-on-hand-page.service.ts';
import {
  inventoryTables,
  itemKeyOf,
  locationIdOf,
  locationKeyOf,
  observationOf,
  positionIdOf,
  provisionInputOf,
  stockItemIdOf,
} from '../support/source-import-ledger-world.ts';
import { LEDGER_INSTANT, ledgerScope, ledgerTenantId, recordStatements } from '../support/statement-ledger.ts';
import type { LedgerRow, LedgerTables } from '../support/statement-ledger.ts';

const compositionRevision = 'a'.repeat(64);
const uuid = (kind: number, index: number) =>
  `${String(kind).padStart(8, '0')}-0000-4000-8000-${String(index).padStart(12, '0')}`;
const sequence = (length: number) => Array.from({ length }, (_, index) => index + 1);
const inventoryRef = (kind: string, resourceId: string) => ({
  moduleId: 'commerce.inventory',
  resourceId,
  resourceType: `commerce.inventory.${kind}`,
  tenantId: ledgerTenantId,
});

const unitRefOf = provisionInputOf(1, 1).expectedPolicy.unitRef;

/** The accepted assertion of revision `revision` for one Position. */
const acceptedAssertion = (item: number, location: number, revision: number, amount: string) => {
  const observation = observationOf({ amount, revision: String(revision) });
  return Schema.decodeUnknownSync(InventorySourceAssertionSchema)({
    ...observation,
    assertionId: uuid(20 + revision, item * 100 + location),
    authorityConfiguration: Schema.decodeUnknownSync(InventoryBackendConfigurationSchema)({
      configurationId: uuid(1, 1),
      customerConfigurationId: observation.customerConfigurationId,
      revision: 1,
      selectedAt: '2026-11-20T08:00:00.000Z',
      selection: {
        backend: observation.issuer.backendKind,
        backendId: observation.issuer.backendId,
        exactReservationCapability: 'UNSUPPORTED',
        stockCorrectionCapability: 'UNSUPPORTED',
      },
      tenantId: ledgerTenantId,
    }),
    issuerAuthority: 'SELECTED_BACKEND',
    itemCorrelationRef: inventoryRef('external-stock-correlation', uuid(6, item)),
    itemExternalKey: { ...observation.itemExternalKey, externalValue: itemKeyOf(item) },
    locationCorrelationRef: inventoryRef('external-stock-correlation', uuid(7, location)),
    locationExternalKey: { ...observation.locationExternalKey, externalValue: locationKeyOf(location) },
    positionRef: inventoryRef('stock-position', positionIdOf(item, location)),
    stockItemRef: inventoryRef('stock-item', stockItemIdOf(item)),
    stockLocationRef: inventoryRef('stock-location', locationIdOf(location)),
  });
};

/** `items` bound Variants at `locations` Locations; every Position holds revisions 9 (older) and 10 (latest). */
const pageTables = (items: number, locations: number): LedgerTables => {
  const assertions = sequence(items).flatMap((item) =>
    sequence(locations).flatMap((location) => [
      acceptedAssertion(item, location, 10, `${item}.5`),
      acceptedAssertion(item, location, 9, '999'),
    ]),
  );
  return {
    ...inventoryTables({ items, locations }),
    catalog_to_stock_bindings: sequence(items).map((item) => {
      const { catalogSelection, exactSelectionMeaning } = provisionInputOf(item, locations);
      return {
        binding_id: uuid(13, item),
        catalog_selection: Schema.decodeUnknownSync(Schema.Json)(catalogSelection),
        exact_selection_kind: exactSelectionMeaning.kind,
        exact_selection_meaning_id: exactSelectionMeaning.id,
        stock_item_id: stockItemIdOf(item),
        stock_unit_module_id: unitRefOf.moduleId,
        stock_unit_resource_id: unitRefOf.resourceId,
        stock_unit_resource_type: unitRefOf.resourceType,
        stock_unit_tenant_id: ledgerTenantId,
        tenant_id: ledgerTenantId,
      };
    }),
    source_assertions: assertions.map((assertion) => ({
      assertion_id: assertion.assertionId,
      assertion_json: Schema.decodeUnknownSync(Schema.Json)(assertion),
      business_observed_at: assertion.businessObservedAt,
      created_at: LEDGER_INSTANT,
      received_at: assertion.receivedAt,
      tenant_id: ledgerTenantId,
    })),
    source_import_ledger: assertions.map((assertion): LedgerRow => ({
      assertion_id: assertion.assertionId,
      customer_configuration_id: assertion.customerConfigurationId,
      fact_meaning: assertion.factMeaning,
      issuer_backend_id: assertion.issuer.backendId,
      issuer_backend_kind: assertion.issuer.backendKind,
      ordering_evidence_kind: 'SOURCE_REVISION',
      ordering_evidence_value: 'revision' in assertion.orderingEvidence ? assertion.orderingEvidence.revision : '',
      position_id: assertion.positionRef.resourceId,
      status: 'ACCEPTED',
      tenant_id: ledgerTenantId,
    })),
  };
};

const readPage = (items: number, locations: number) =>
  recordStatements(pageTables(items, locations), (transaction) =>
    Effect.gen(function* page() {
      const services = yield* getReadServiceFactory(catalogVariantOnHandPageRead)(
        transaction,
        ledgerScope,
        compositionRevision,
      );
      const request = yield* Schema.decodeUnknownEffect(CatalogVariantOnHandPageRequestSchema)({
        customerConfigurationId: 'akros',
        variantRefs: sequence(items).map((item) => provisionInputOf(item, locations).catalogSelection.variantRef),
      });
      return yield* readCatalogVariantOnHandPage(request, services, ledgerScope);
    }),
  );

it.layer(Layer.merge(NodeCrypto.layer, UnrecordedStaffWritersLive), { excludeTestServices: true })(
  'Catalog Variant on-hand page statements',
  (suite) => {
    // Before: 3 statements and 5 more for every Position, so 13 for the smallest page here and 203 for the largest.
    for (const [items, locations] of [
      [1, 2],
      [20, 2],
    ] as const) {
      suite.effect(`reads ${items} Variants at ${locations} Locations with 7 statements`, () =>
        Effect.gen(function* fixedStatements() {
          const { statements, value } = yield* readPage(items, locations);

          expect(statements.map(({ table }) => table)).toEqual([
            'backend_configurations',
            'catalog_to_stock_bindings',
            'stock_positions',
            'source_import_ledger',
            'source_assertions',
            'source_assertion_coverage',
            'physical_stock_effects',
          ]);
          // The history of every import stays in the ledger: only the columns that order it are read.
          expect(statements[3]?.sql).not.toContain('proposal_json');
          // Revision 10 is the latest although 9 sorts after it as text, and each Variant sums its own Positions.
          expect(value.items.map((item) => ('total' in item ? item.total.amount : item.outcome))).toEqual(
            sequence(items).map((item) => String(item * 2 + 1)),
          );
        }),
      );
    }
  },
);

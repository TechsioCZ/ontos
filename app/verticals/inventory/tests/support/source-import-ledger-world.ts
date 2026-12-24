import { Schema } from 'effect';

import { ImportSourceAssertionPayloadSchema } from '../../shared/actions/import-source-assertion.ts';
import {
  ProvisionSourceStockItemInputSchema,
  SourceStockItemProvisioningInvocationIdSchema,
} from '../../shared/domain/source-provisioning.ts';
import { InventorySourceImportActionInvocationIdSchema } from '../../shared/domain/inventory-source-import-outcome.ts';
import { ledgerTenantId } from './statement-ledger.ts';
import type { LedgerRow, LedgerTables } from './statement-ledger.ts';

/** The Inventory rows of one ERP backend with its provisioning policy, and of the items it provisioned. */

const uuid = (kind: number, index: number) =>
  `${String(kind).padStart(8, '0')}-0000-4000-8000-${String(index).padStart(12, '0')}`;

const configurationId = uuid(1, 1);
const policyId = uuid(1, 2);
const unitId = uuid(1, 3);
const customerConfigurationId = 'akros';
const externalScope = 'akros';
const namespace = 'akros-erp';
const issuer = { backendId: 'akros-erp', backendKind: 'external_business_system' } as const;
const selectedAt = '2026-11-20T08:00:00.000Z';
const base = { tenant_id: ledgerTenantId };

const inventoryRef = <Kind extends string>(kind: Kind, resourceId: string) => ({
  moduleId: 'commerce.inventory' as const,
  resourceId,
  resourceType: `commerce.inventory.${kind}` as const,
  tenantId: ledgerTenantId,
});
const unitRef = {
  moduleId: 'commerce.catalog',
  resourceId: unitId,
  resourceType: 'commerce.catalog.product-unit',
  tenantId: ledgerTenantId,
} as const;
const stockUnit = {
  stock_unit_module_id: unitRef.moduleId,
  stock_unit_resource_id: unitRef.resourceId,
  stock_unit_resource_type: unitRef.resourceType,
  stock_unit_tenant_id: ledgerTenantId,
};

export const itemKeyOf = (index: number) => `AKROS-${index}`;
export const locationKeyOf = (index: number) => `SKLAD-${index}`;
export const stockItemIdOf = (index: number) => uuid(3, index);
export const locationIdOf = (index: number) => uuid(4, index);
export const positionIdOf = (item: number, location: number) => uuid(5, item * 100 + location);

const sequence = (length: number) => Array.from({ length }, (_, index) => index + 1);

const allowedLocations = (count: number) =>
  sequence(count).map((index) => ({
    locationKey: locationKeyOf(index),
    stockLocationRef: inventoryRef('stock-location', locationIdOf(index)),
  }));

const correlationRow = (kind: 'ITEM' | 'LOCATION', index: number): LedgerRow => ({
  ...base,
  confirmed_at: selectedAt,
  correlation_id: uuid(kind === 'ITEM' ? 6 : 7, index),
  customer_configuration_id: customerConfigurationId,
  effective_from: selectedAt,
  effective_to: null,
  external_scope: externalScope,
  external_value: kind === 'ITEM' ? itemKeyOf(index) : locationKeyOf(index),
  identifier_kind: kind,
  issuer_backend_id: issuer.backendId,
  issuer_backend_kind: issuer.backendKind,
  lifecycle_state: 'CURRENT',
  namespace,
  owner_evidence_ref: `seed:${kind}:${index}`,
  revision: 1,
  stock_item_id: kind === 'ITEM' ? stockItemIdOf(index) : null,
  stock_location_id: kind === 'LOCATION' ? locationIdOf(index) : null,
});

const itemRow = (index: number): LedgerRow => ({
  ...base,
  ...stockUnit,
  created_at: selectedAt,
  exact_selection_kind: 'PRODUCT_VARIANT',
  exact_selection_meaning_id: `catalog-variant:${uuid(8, index)}`,
  lifecycle_state: 'CURRENT',
  retired_at: null,
  revision: 1,
  stock_item_id: stockItemIdOf(index),
});

const positionRow = (item: number, location: number): LedgerRow => ({
  ...base,
  ...stockUnit,
  created_at: selectedAt,
  customer_configuration_id: customerConfigurationId,
  ended_at: null,
  lifecycle_state: 'CURRENT',
  on_hand_amount: null,
  on_hand_evidence_ref: null,
  on_hand_observed_at: null,
  on_hand_state: 'UNKNOWN',
  owner_configuration_id: configurationId,
  revision: 1,
  stock_item_id: stockItemIdOf(item),
  stock_location_id: locationIdOf(location),
  stock_position_id: positionIdOf(item, location),
  updated_at: selectedAt,
});

/** `items` provisioned items, each with a Position at every one of `locations` allowed locations. */
export const inventoryTables = (input: { readonly items: number; readonly locations: number }): LedgerTables => ({
  backend_configurations: [
    {
      ...base,
      backend_id: issuer.backendId,
      backend_kind: issuer.backendKind,
      configuration_id: configurationId,
      customer_configuration_id: customerConfigurationId,
      exact_reservation_capability: 'UNSUPPORTED',
      revision: 1,
      selected_at: selectedAt,
      stock_correction_capability: 'UNSUPPORTED',
    },
  ],
  external_stock_correlations: [
    ...sequence(input.locations).map((index) => correlationRow('LOCATION', index)),
    ...sequence(input.items).map((index) => correlationRow('ITEM', index)),
  ],
  source_provisioning_policies: [
    {
      ...base,
      customer_configuration_id: customerConfigurationId,
      declared_locations: allowedLocations(input.locations),
      defined_at: selectedAt,
      effective_from: selectedAt,
      external_scope: externalScope,
      issuer_backend_id: issuer.backendId,
      issuer_backend_kind: issuer.backendKind,
      namespace,
      owner_configuration_id: configurationId,
      policy_id: policyId,
      unit_resource_id: unitId,
    },
  ],
  stock_items: sequence(input.items).map(itemRow),
  stock_locations: sequence(input.locations).map((index) => ({
    ...base,
    address_evidence: null,
    created_at: selectedAt,
    current_revision: 1,
    display_name: `Sklad ${index}`,
    lifecycle_state: 'ACTIVE',
    physical_site_keys: [`site:${index}`],
    scope_kind: 'PHYSICAL_SITE',
    stock_location_id: locationIdOf(index),
    successor_stock_location_id: null,
    transition_reason: null,
    transitioned_at: null,
    updated_at: selectedAt,
  })),
  stock_positions: sequence(input.items).flatMap((item) =>
    sequence(input.locations).map((location) => positionRow(item, location)),
  ),
});

export const provisionInputOf = (item: number, locations: number) =>
  Schema.decodeUnknownSync(ProvisionSourceStockItemInputSchema)({
    catalogSelection: {
      productRef: { ...unitRef, resourceId: uuid(9, item), resourceType: 'commerce.catalog.product' },
      variantRef: { ...unitRef, resourceId: uuid(8, item), resourceType: 'commerce.catalog.variant' },
    },
    exactSelectionMeaning: { id: `catalog-variant:${uuid(8, item)}`, kind: 'PRODUCT_VARIANT' },
    expectedPolicy: {
      customerConfigurationId,
      externalScope,
      issuer,
      locations: allowedLocations(locations),
      namespace,
      unitRef,
    },
    itemKey: itemKeyOf(item),
    policyRef: inventoryRef('source-provisioning-policy', policyId),
  });

export const provisioningInvocationOf = (index: number) =>
  SourceStockItemProvisioningInvocationIdSchema.make(uuid(10, index));

/** The source qualification every resolution request carries. */
export const qualification = { customerConfigurationId, externalScope, issuer, namespace };

/** One observation of item 1 at location 1. */
export const observationOf = (input: {
  readonly amount: string;
  readonly observedAt?: string;
  readonly revision: string;
}) => {
  const externalKey = { customerConfigurationId, externalScope, issuer, namespace, tenantId: ledgerTenantId };
  const revision = Number(input.revision);
  return {
    assertionId: uuid(11, revision),
    businessObservedAt: input.observedAt ?? '2026-11-21T09:00:00.000Z',
    coverage: [],
    customerConfigurationId,
    factMeaning: 'ABSOLUTE_PHYSICAL_ON_HAND',
    issuer,
    itemExternalKey: { ...externalKey, externalValue: itemKeyOf(1), identifierKind: 'ITEM' },
    locationExternalKey: { ...externalKey, externalValue: locationKeyOf(1), identifierKind: 'LOCATION' },
    orderingEvidence: { _tag: 'SOURCE_REVISION', revision: input.revision },
    ownerEvidenceRef: `erp:revision:${input.revision}`,
    positionRef: inventoryRef('stock-position', positionIdOf(1, 1)),
    quantity: { amount: input.amount, unitRef },
    receivedAt: '2026-11-21T09:30:00.000Z',
    sourceReference: `erp:row:${input.revision}`,
  } as const;
};

/** The Action input of one admitted stock row. */
export const importOf = (invocation: number, observation: ReturnType<typeof observationOf>) => ({
  actionInvocationId: InventorySourceImportActionInvocationIdSchema.make(uuid(12, invocation)),
  payload: Schema.decodeUnknownSync(ImportSourceAssertionPayloadSchema)({
    authorizationTargetRef: observation.positionRef,
    items: [observation],
    skipUnchangedQuantity: true,
  }),
});

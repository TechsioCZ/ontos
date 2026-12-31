import {
  SourceStockPositionResolutionRequestSchema,
  SourceStockPositionResolutionResponseSchema,
} from '@app/inventory/api/source-stock-position-resolution';
import { SourceExternalKeySchema, SourceProvisioningPolicySchema } from '@app/inventory/source-provisioning';
import { InventorySourceAssertionProposalSchema } from '@app/inventory/source-assertion';
import { Option, Schema } from 'effect';
import { symmyShopUnitOf } from './symmy-variant-unit.ts';

const boundedText = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(300));
const proposal = InventorySourceAssertionProposalSchema.fields;

/**
 * One normalized absolute on-hand figure from the public stock route. The identifier kinds, the
 * meaning and the whole source scope are fixed by the route enrollment, never sent by the caller.
 */
export const SymmyStockRowSchema = Schema.Struct({
  businessObservedAt: proposal.businessObservedAt,
  itemKey: SourceExternalKeySchema,
  locationKey: SourceExternalKeySchema,
  quantity: Schema.Union([
    Schema.Struct({ ...proposal.quantity.fields, unitCode: Schema.optionalKey(Schema.Never) }),
    Schema.Struct({
      amount: proposal.quantity.fields.amount,
      unitCode: boundedText,
      unitRef: Schema.optionalKey(Schema.Never),
    }),
  ]),
  revision: boundedText,
  sourceReference: proposal.sourceReference,
});
export type SymmyStockRow = typeof SymmyStockRowSchema.Type;

/** The stock rows of one request, however many: OntOS cuts them into admissions itself (`symmyAdmissionUnits`). */
export const SymmyStockRowsSchema = Schema.NonEmptyArray(SymmyStockRowSchema);
export type SymmyStockRows = typeof SymmyStockRowsSchema.Type;

/** One integration-wide policy. No item key or Stock Position is enrolled here. */
export const SymmyInventorySourceSchema = Schema.Struct({
  additionalUnits: SourceProvisioningPolicySchema.fields.additionalUnits,
  customerConfigurationId: SourceProvisioningPolicySchema.fields.customerConfigurationId,
  externalScope: SourceProvisioningPolicySchema.fields.externalScope,
  issuer: SourceProvisioningPolicySchema.fields.issuer,
  locations: SourceProvisioningPolicySchema.fields.locations,
  namespace: SourceProvisioningPolicySchema.fields.namespace,
  policyRef: SourceProvisioningPolicySchema.fields.policyRef,
  unitRef: SourceProvisioningPolicySchema.fields.unitRef,
}).check(
  Schema.makeFilter(
    ({ additionalUnits = [], locations, policyRef, unitRef }) =>
      (unitRef.tenantId === policyRef.tenantId &&
        additionalUnits.every((unit) => unit.unitRef.tenantId === policyRef.tenantId && unit.code !== 'ks') &&
        new Set(additionalUnits.map((unit) => unit.code)).size === additionalUnits.length &&
        new Set([unitRef.resourceId, ...additionalUnits.map((unit) => unit.unitRef.resourceId)]).size ===
          additionalUnits.length + 1 &&
        locations.every(({ stockLocationRef }) => stockLocationRef.tenantId === policyRef.tenantId)) ||
      'Inventory source policy, locations and unit share one Tenant',
  ),
);
export type SymmyInventorySource = typeof SymmyInventorySourceSchema.Type;

export const symmyStockUnit = (
  source: SymmyInventorySource,
  quantity: Pick<SymmyStockRow['quantity'], 'unitCode' | 'unitRef'>,
) => {
  const code = quantity.unitCode === undefined ? undefined : Option.getOrUndefined(symmyShopUnitOf(quantity.unitCode));
  if (code === 'ks' || quantity.unitRef?.resourceId === source.unitRef.resourceId) {
    return {
      divisible: source.additionalUnits === undefined && quantity.unitCode === undefined,
      unitRef: source.unitRef,
    };
  }
  return source.additionalUnits?.find(
    (unit) => unit.code === code || unit.unitRef.resourceId === quantity.unitRef?.resourceId,
  );
};

export const symmyStockUnitFailure = (
  source: SymmyInventorySource,
  row: SymmyStockRow,
  actual: SymmyInventorySource['unitRef'],
) => {
  const unit = symmyStockUnit(source, row.quantity);
  if (unit === undefined) {
    return 'UNIT_NOT_ENROLLED';
  }
  if (actual.tenantId !== unit.unitRef.tenantId || actual.resourceId !== unit.unitRef.resourceId) {
    return 'ITEM_UNIT_MISMATCH';
  }
  return !unit.divisible && /\.\d*[1-9]/u.test(row.quantity.amount) ? 'WHOLE_UNIT_REQUIRED' : undefined;
};

/** Length prefixes keep two different external key pairs apart. */
export const symmyStockScopeKey = ({
  itemKey: item,
  locationKey: location,
}: {
  readonly itemKey: string;
  readonly locationKey: string;
}): string => `${item.length}:${item}${location.length}:${location}`;

/** Current Inventory answers read before synchronous admission. They never enter caller-intent identity. */
export const SymmyStockPositionFactsSchema = Schema.Array(
  Schema.Struct({
    request: SourceStockPositionResolutionRequestSchema,
    resolution: SourceStockPositionResolutionResponseSchema,
  }),
);
export type SymmyStockPositionFacts = typeof SymmyStockPositionFactsSchema.Type;

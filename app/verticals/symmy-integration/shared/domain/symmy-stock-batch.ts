import {
  SourceStockPositionResolutionRequestSchema,
  SourceStockPositionResolutionResponseSchema,
} from '@app/inventory/api/source-stock-position-resolution';
import { SourceExternalKeySchema, SourceProvisioningPolicySchema } from '@app/inventory/source-provisioning';
import { InventorySourceAssertionProposalSchema } from '@app/inventory/source-assertion';
import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { Schema } from 'effect';

const boundedText = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(300));
const proposal = InventorySourceAssertionProposalSchema.fields;

/**
 * One normalized absolute on-hand figure from the public stock route. The identifier kinds, the
 * meaning and the whole source scope are fixed by the route enrollment, never sent by the caller.
 */
export const SymmyStockRowSchema = Schema.Struct({
  businessObservedAt: Schema.optionalKey(proposal.businessObservedAt),
  itemKey: SourceExternalKeySchema,
  locationKey: SourceExternalKeySchema,
  quantity: proposal.quantity.fields.amount,
  revision: Schema.optionalKey(boundedText),
  sourceReference: Schema.optionalKey(proposal.sourceReference),
});
export type SymmyStockRow = typeof SymmyStockRowSchema.Type;

/** Length prefixes keep two different external key pairs apart. */
export const symmyStockScopeKey = ({
  itemKey: item,
  locationKey: location,
}: {
  readonly itemKey: string;
  readonly locationKey: string;
}): string => `${item.length}:${item}${location.length}:${location}`;

/**
 * One request carries at most as many rows as a plan holds items, and one figure for a stock card at a location:
 * two would be two source facts of one position with nothing to order them by.
 */
export const SymmyStockRowsSchema = Schema.NonEmptyArray(SymmyStockRowSchema).check(
  Schema.isMaxLength(SYMMY_BATCH_MAX_PLAN_ITEMS),
  Schema.makeFilter(
    (rows) =>
      new Set(rows.map(symmyStockScopeKey)).size === rows.length || 'Two rows state the same stock card and location',
  ),
);
export type SymmyStockRows = typeof SymmyStockRowsSchema.Type;

/** One integration-wide policy. No item key or Stock Position is enrolled here. */
export const SymmyInventorySourceSchema = Schema.Struct({
  customerConfigurationId: SourceProvisioningPolicySchema.fields.customerConfigurationId,
  externalScope: SourceProvisioningPolicySchema.fields.externalScope,
  issuer: SourceProvisioningPolicySchema.fields.issuer,
  locations: SourceProvisioningPolicySchema.fields.locations,
  namespace: SourceProvisioningPolicySchema.fields.namespace,
  policyRef: SourceProvisioningPolicySchema.fields.policyRef,
  unitRef: SourceProvisioningPolicySchema.fields.unitRef,
}).check(
  Schema.makeFilter(
    ({ locations, policyRef, unitRef }) =>
      (unitRef.tenantId === policyRef.tenantId &&
        locations.every(({ stockLocationRef }) => stockLocationRef.tenantId === policyRef.tenantId)) ||
      'Inventory source policy, locations and unit share one Tenant',
  ),
);
export type SymmyInventorySource = typeof SymmyInventorySourceSchema.Type;

/** Current Inventory answers read before synchronous admission. They never enter caller-intent identity. */
export const SymmyStockPositionFactsSchema = Schema.Array(
  Schema.Struct({
    request: SourceStockPositionResolutionRequestSchema,
    resolution: SourceStockPositionResolutionResponseSchema,
  }),
).check(Schema.isMaxLength(SYMMY_BATCH_MAX_PLAN_ITEMS));
export type SymmyStockPositionFacts = typeof SymmyStockPositionFactsSchema.Type;

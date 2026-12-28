import { Schema } from 'effect';

/**
 * The Current backend configuration as Inventory publishes it to other modules. Inventory answers its own domain value
 * (`shared/domain/inventory-backend-configuration.ts`) through this contract, so a drift between the two does not
 * compile.
 */
const BoundedIdentifierSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));
export const CustomerConfigurationIdSchema = BoundedIdentifierSchema.pipe(Schema.brand('CustomerConfigurationId'));
const CapabilitySupportSchema = Schema.Literals(['SUPPORTED', 'UNSUPPORTED']);

const PublishedBackendSelectionSchema = Schema.Struct({
  backend: Schema.Literals(['external_business_system', 'ontos_wms']),
  backendId: BoundedIdentifierSchema.pipe(Schema.brand('InventoryBackendId')),
  exactReservationCapability: CapabilitySupportSchema,
  stockCorrectionCapability: CapabilitySupportSchema,
}).check(
  Schema.makeFilter(({ backend, exactReservationCapability, stockCorrectionCapability }) =>
    backend === 'ontos_wms' && (exactReservationCapability !== 'SUPPORTED' || stockCorrectionCapability !== 'SUPPORTED')
      ? 'OntOS WMS always exposes the required exact Reservation and Stock Correction capabilities'
      : undefined,
  ),
);

export const PublishedInventoryBackendConfigurationSchema = Schema.Struct({
  configurationId: BoundedIdentifierSchema.pipe(Schema.brand('InventoryBackendConfigurationResourceId')),
  customerConfigurationId: CustomerConfigurationIdSchema,
  revision: Schema.Literal(1),
  selectedAt: Schema.toEncoded(Schema.DateTimeUtcFromString),
  selection: PublishedBackendSelectionSchema,
  tenantId: Schema.String.check(Schema.isUUID()).pipe(Schema.brand('TenantId')),
});

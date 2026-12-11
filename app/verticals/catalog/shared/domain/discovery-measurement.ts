import {
  CatalogSearchAttributeDefinitionRefSchema,
  CatalogSearchUnitRevisionSchema,
  CatalogSearchValueSchema,
} from '@app/catalog-selection-contracts/catalog-search-member';
import { Schema } from 'effect';

export const DISCOVERY_MEASUREMENT = 'MEASUREMENT';
export const DISCOVERY_UNIT_BOUND = 'BOUND';
export const DISCOVERY_UNIT_RETIRED = 'RETIRED';

const measurementMember = 2;
export const DiscoveryMeasurementSchema = CatalogSearchValueSchema.members[measurementMember];
export type DiscoveryMeasurement = typeof DiscoveryMeasurementSchema.Type;

const unitSymbol = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(80),
  Schema.isTrimmed(),
  Schema.makeFilter((text) => (!text.includes('\u0000') && !/[\uD800-\uDFFF]/u.test(text)) || 'Invalid stored symbol'),
);

const maximumBindingRevision = 2_147_483_647;
const expectedBindingRevision = Schema.Int.check(Schema.isBetween({ maximum: maximumBindingRevision - 1, minimum: 0 }));
const bindingTarget = { definitionRef: CatalogSearchAttributeDefinitionRefSchema, unitSymbol };

export const BindMeasurementUnitSchema = Schema.Union([
  Schema.Struct({
    ...bindingTarget,
    expectedRevision: expectedBindingRevision,
    unit: CatalogSearchUnitRevisionSchema,
  }),
  Schema.Struct({
    ...bindingTarget,
    expectedRevision: expectedBindingRevision,
    state: Schema.Literal(DISCOVERY_UNIT_RETIRED),
  }),
]);
export type BindMeasurementUnit = typeof BindMeasurementUnitSchema.Type;

export const DiscoveryUnitBindingSchema = Schema.Struct({
  ...bindingTarget,
  revision: Schema.Int.check(Schema.isBetween({ maximum: maximumBindingRevision, minimum: 1 })),
  state: Schema.Literals([DISCOVERY_UNIT_BOUND, DISCOVERY_UNIT_RETIRED]),
  unit: CatalogSearchUnitRevisionSchema,
});
export type DiscoveryUnitBinding = typeof DiscoveryUnitBindingSchema.Type;

export class DiscoveryUnitBindingInvalid extends Schema.TaggedError<DiscoveryUnitBindingInvalid>()(
  'DiscoveryUnitBindingInvalid',
  { cause: Schema.optionalKey(Schema.Defect()), reason: Schema.String },
) {}

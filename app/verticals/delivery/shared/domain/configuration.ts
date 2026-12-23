import { DeliveryConfigurationUnavailable } from './configuration-unavailable.ts';
import { Schema } from 'effect';
import { MethodSchema } from './applicability.ts';
import { MerchantVariantSchema } from './collection.ts';
import { TariffSchema } from './charge.ts';
import { ProviderRouteSchema } from './provider.ts';

const revision = Schema.Int.check(Schema.isGreaterThan(0));
export const MethodConfigurationSchema = Schema.Struct({
  language: Schema.NonEmptyString.check(Schema.isTrimmed()),
  merchantVariants: Schema.optionalKey(Schema.Array(MerchantVariantSchema).check(Schema.isUnique())),
  method: MethodSchema,
  requiresPhone: Schema.Boolean,
  revision,
  shortName: Schema.NonEmptyString.check(Schema.isTrimmed(), Schema.isMaxLength(120)),
  tariffs: Schema.Array(TariffSchema),
});
export type MethodConfiguration = typeof MethodConfigurationSchema.Type;
export const ProviderConfigurationSchema = Schema.Struct({ revision, route: ProviderRouteSchema });
export type ProviderConfiguration = typeof ProviderConfigurationSchema.Type;
export const ConfigurationSchema = Schema.Struct({
  methods: Schema.Array(MethodConfigurationSchema),
  providers: Schema.Array(ProviderConfigurationSchema),
  retiredTariffs: Schema.Struct({
    methodRef: MethodSchema.fields.methodRef,
    revision,
    tariffId: TariffSchema.fields.tariffId,
  }).pipe(Schema.Array, Schema.optionalKey),
});
export type Configuration = typeof ConfigurationSchema.Type;
export class DeliveryConfigurationRejected extends Schema.TaggedError<DeliveryConfigurationRejected>()(
  'DeliveryConfigurationRejected',
  {
    code: Schema.Literals(['delivery_configuration_invalid', 'delivery_revision_conflict']),
    reason: Schema.String,
  },
) {}
export const ConfigurationFailureSchema = Schema.Union([
  DeliveryConfigurationRejected,
  DeliveryConfigurationUnavailable,
]);
export const ConfigurationLegalEntityIdSchema = Schema.NonEmptyString.pipe(
  Schema.brand('LegalEntityId'),
  Schema.decodeTo(Schema.NonEmptyString),
);

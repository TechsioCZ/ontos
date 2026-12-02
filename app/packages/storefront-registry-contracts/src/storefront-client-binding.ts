import { PrincipalRefSchema } from '@app/core-runtime/permissions/principal-ref';
import { DateTime, Schema } from 'effect';
import {
  StorefrontApplicationEffectiveIntervalSchema,
  StorefrontApplicationIdSchema,
  StorefrontChannelSchema,
  StorefrontRegistryInstantSchema,
  StorefrontRegistryResourceIdSchema,
} from './apis/current-storefront-application.ts';

export { PrincipalRefSchema as StorefrontClientPrincipalRefSchema } from '@app/core-runtime/permissions/principal-ref';
export const StorefrontClientBindingRevisionSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
export const StorefrontClientBindingChannelsSchema = Schema.Array(StorefrontChannelSchema).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(2),
  Schema.makeFilter((values) => new Set(values).size === values.length || 'Channels must be unique'),
);
export const StorefrontClientBindingIdentitySchema = Schema.Struct({
  principalRef: PrincipalRefSchema,
  requestedChannel: StorefrontChannelSchema,
  storefrontAppId: StorefrontApplicationIdSchema,
});
export const StorefrontClientBindingFactSchema = Schema.Struct({
  ...StorefrontClientBindingIdentitySchema.fields,
  allowedChannels: StorefrontClientBindingChannelsSchema,
  applicationRevision: StorefrontClientBindingRevisionSchema,
  bindingRevision: StorefrontClientBindingRevisionSchema,
  effectiveAt: StorefrontRegistryInstantSchema,
  effectiveInterval: StorefrontApplicationEffectiveIntervalSchema,
  observedAt: StorefrontRegistryInstantSchema,
  storefrontApplicationId: StorefrontRegistryResourceIdSchema,
}).check(
  Schema.makeFilter(({ allowedChannels, effectiveAt, effectiveInterval, observedAt, requestedChannel }) => {
    const at = DateTime.toEpochMillis(DateTime.makeUnsafe(effectiveAt));
    return allowedChannels.includes(requestedChannel) &&
      DateTime.toEpochMillis(DateTime.makeUnsafe(observedAt)) === at &&
      DateTime.toEpochMillis(DateTime.makeUnsafe(effectiveInterval.effectiveFrom)) <= at &&
      (effectiveInterval.effectiveTo === undefined ||
        at < DateTime.toEpochMillis(DateTime.makeUnsafe(effectiveInterval.effectiveTo)))
      ? undefined
      : 'Current binding facts must allow the requested channel and be applicable at the evaluated instant';
  }),
);

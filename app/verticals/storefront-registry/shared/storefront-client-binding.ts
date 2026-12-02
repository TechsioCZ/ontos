import {
  StorefrontClientBindingChannelsSchema,
  StorefrontClientPrincipalRefSchema,
} from '@app/storefront-registry-contracts/storefront-client-binding';
import { Schema } from 'effect';
import { StorefrontApplicationEffectiveIntervalSchema } from './action-contracts.ts';
import { StorefrontApplicationRefSchema } from './resources/storefront-application.ts';

export const ConfigureStorefrontClientBindingPayloadSchema = Schema.Struct({
  allowedChannels: StorefrontClientBindingChannelsSchema,
  effectiveInterval: StorefrontApplicationEffectiveIntervalSchema,
  expectedRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  principalRef: StorefrontClientPrincipalRefSchema,
  reason: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(500)),
  status: Schema.Literals(['ACTIVE', 'REVOKED']),
  storefrontApplicationRef: StorefrontApplicationRefSchema,
}).check(
  Schema.makeFilter(({ principalRef, storefrontApplicationRef }) =>
    principalRef.tenantId === storefrontApplicationRef.tenantId ? undefined : 'Binding references must share a Tenant',
  ),
);
export type ConfigureStorefrontClientBindingPayload = typeof ConfigureStorefrontClientBindingPayloadSchema.Type;

export const ConfigureStorefrontClientBindingResultSchema = Schema.Struct({
  changed: Schema.Boolean,
  principalRef: StorefrontClientPrincipalRefSchema,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});

export class StorefrontClientBindingCommandRejected extends Schema.TaggedError<StorefrontClientBindingCommandRejected>()(
  'StorefrontClientBindingCommandRejected',
  {
    code: Schema.Literals([
      'binding_scope_mismatch',
      'binding_request_conflict',
      'binding_application_not_current',
      'binding_channel_not_allowed',
    ]),
    reason: Schema.String,
  },
) {}

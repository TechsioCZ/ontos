import {
  StorefrontAllowedOriginsSchema,
  StorefrontApplicationIdSchema,
  StorefrontPublicPublicationChannelsSchema,
  publishedChannelsAreAllowed,
} from '@app/storefront-registry-contracts';
import { Schema } from 'effect';
import {
  StorefrontAdministrationReasonSchema,
  StorefrontApplicationChannelsSchema,
  StorefrontApplicationEffectiveIntervalSchema,
  StorefrontRegistryGenerationSchema,
} from '../action-contracts.ts';
import { StorefrontApplicationRefSchema } from '../resources/storefront-application.ts';

export const RegisterStorefrontApplicationPayloadSchema = Schema.Struct({
  allowedChannels: StorefrontApplicationChannelsSchema,
  /** The browser origins the first revision admits; empty admits no browser, servers are unaffected. */
  allowedOrigins: StorefrontAllowedOriginsSchema,
  effectiveInterval: StorefrontApplicationEffectiveIntervalSchema,
  lifecycle: Schema.Literals(['DRAFT', 'ACTIVE']),
  /** The allowed channels this revision publishes to anyone; omitted publishes none. */
  publicPublicationChannels: Schema.optionalKey(StorefrontPublicPublicationChannelsSchema),
  reason: StorefrontAdministrationReasonSchema,
  storefrontAppId: StorefrontApplicationIdSchema,
}).check(publishedChannelsAreAllowed);
export type RegisterStorefrontApplicationPayload = typeof RegisterStorefrontApplicationPayloadSchema.Type;

export const RegisterStorefrontApplicationResultSchema = Schema.Struct({
  created: Schema.Boolean,
  generation: StorefrontRegistryGenerationSchema,
  revision: Schema.Literal(1),
  storefrontApplicationRef: StorefrontApplicationRefSchema,
});

import { StorefrontAllowedOriginsSchema } from '@app/storefront-registry-contracts';
import { Schema } from 'effect';
import {
  StorefrontAdministrationReasonSchema,
  StorefrontApplicationChannelsSchema,
  StorefrontApplicationEffectiveIntervalSchema,
  StorefrontApplicationLifecycleSchema,
  StorefrontApplicationRevisionSchema,
  StorefrontRegistryGenerationSchema,
} from '../action-contracts.ts';
import { StorefrontApplicationRefSchema } from '../resources/storefront-application.ts';

export const ReviseStorefrontApplicationPayloadSchema = Schema.Struct({
  allowedChannels: StorefrontApplicationChannelsSchema,
  /** The full set of browser origins the new revision admits; it replaces the previous set. */
  allowedOrigins: StorefrontAllowedOriginsSchema,
  effectiveInterval: StorefrontApplicationEffectiveIntervalSchema,
  expectedRevision: StorefrontApplicationRevisionSchema,
  lifecycle: StorefrontApplicationLifecycleSchema,
  reason: StorefrontAdministrationReasonSchema,
  storefrontApplicationRef: StorefrontApplicationRefSchema,
});
export type ReviseStorefrontApplicationPayload = typeof ReviseStorefrontApplicationPayloadSchema.Type;

export const ReviseStorefrontApplicationResultSchema = Schema.Struct({
  changed: Schema.Boolean,
  generation: StorefrontRegistryGenerationSchema,
  previousRevision: StorefrontApplicationRevisionSchema,
  revision: StorefrontApplicationRevisionSchema,
  storefrontApplicationRef: StorefrontApplicationRefSchema,
});

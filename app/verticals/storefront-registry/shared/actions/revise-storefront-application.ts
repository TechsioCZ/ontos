import { StorefrontSiteAreaSchema } from '@app/storefront-url-contracts';
import { StorefrontRoutingSchema, languageProblem } from '@app/storefront-registry-contracts/storefront-host';
import {
  StorefrontAllowedOriginsSchema,
  StorefrontPublicPublicationChannelsSchema,
  publishedChannelsAreAllowed,
} from '@app/storefront-registry-contracts';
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

const managedRouting = Schema.Struct({
  ...StorefrontRoutingSchema.fields,
  siteScopes: Schema.optionalKey(
    Schema.Array(StorefrontSiteAreaSchema).check(
      Schema.makeFilter(
        (areas) =>
          new Set(areas.map(({ host, pathPrefix }) => host + pathPrefix)).size === areas.length ||
          'Duplicate Site Scope',
      ),
    ),
  ),
}).check(Schema.makeFilter(languageProblem));

export const ReviseStorefrontApplicationPayloadSchema = Schema.Struct({
  allowedChannels: StorefrontApplicationChannelsSchema,
  /** The full set of browser origins the new revision admits; it replaces the previous set. */
  allowedOrigins: StorefrontAllowedOriginsSchema,
  effectiveInterval: StorefrontApplicationEffectiveIntervalSchema,
  expectedRevision: StorefrontApplicationRevisionSchema,
  lifecycle: StorefrontApplicationLifecycleSchema,
  /** The allowed channels this revision publishes to anyone; omitted publishes none. */
  publicPublicationChannels: Schema.optionalKey(StorefrontPublicPublicationChannelsSchema),
  reason: StorefrontAdministrationReasonSchema,
  /** Omission preserves the previous routing revision during unrelated lifecycle changes. */
  routing: Schema.optionalKey(managedRouting),
  storefrontApplicationRef: StorefrontApplicationRefSchema,
}).check(publishedChannelsAreAllowed);
export type ReviseStorefrontApplicationPayload = typeof ReviseStorefrontApplicationPayloadSchema.Type;

export const ReviseStorefrontApplicationResultSchema = Schema.Struct({
  changed: Schema.Boolean,
  generation: StorefrontRegistryGenerationSchema,
  previousRevision: StorefrontApplicationRevisionSchema,
  revision: StorefrontApplicationRevisionSchema,
  storefrontApplicationRef: StorefrontApplicationRefSchema,
});

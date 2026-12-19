import {
  StorefrontApplicationIdSchema,
  StorefrontChannelSchema,
  StorefrontRegistryResourceIdSchema,
} from '@app/storefront-registry-contracts/current-storefront-application';
import { Schema } from 'effect';

/**
 * Both the scope a variant is written for and the target a selection determines. A Market, hostname or locale names
 * neither.
 */
export const ContentScopeSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('TENANT') }),
  Schema.Struct({ channel: StorefrontChannelSchema, kind: Schema.Literal('CHANNEL') }),
  Schema.Struct({
    channel: StorefrontChannelSchema,
    kind: Schema.Literal('STOREFRONT'),
    storefrontAppId: StorefrontApplicationIdSchema,
  }),
]);
export type ContentScope = typeof ContentScopeSchema.Type;

/** What a caller states about where it reads from. Content never derives any of it. */
export const RequestContextSchema = Schema.Struct({
  channel: Schema.optionalKey(StorefrontChannelSchema),
  storefrontAppId: Schema.optionalKey(StorefrontApplicationIdSchema),
}).check(
  Schema.makeFilter(
    ({ channel, storefrontAppId }) =>
      storefrontAppId === undefined || channel !== undefined || 'A Storefront context names its channel',
  ),
);
export type RequestContext = typeof RequestContextSchema.Type;

/** A context reads only its exact target: no broader selection covers it. */
export const targetOfContext = ({ channel, storefrontAppId }: RequestContext): ContentScope => {
  if (channel === undefined) {
    return { kind: 'TENANT' };
  }
  return storefrontAppId === undefined
    ? { channel, kind: 'CHANNEL' }
    : { channel, kind: 'STOREFRONT', storefrontAppId };
};

/**
 * The publication a feed or sitemap builder reads for (D27, #2230): the channel and application it publishes on.
 * Channel Publication's workload states it on every read and is answered only while Storefront Registry confirms that
 * exact application and publishes the channel to anyone. It is read for no other caller.
 */
export const ContentPublicationSchema = Schema.Struct({
  channel: StorefrontChannelSchema,
  storefrontAppId: StorefrontApplicationIdSchema,
  storefrontApplicationId: StorefrontRegistryResourceIdSchema,
});
export type ContentPublication = typeof ContentPublicationSchema.Type;

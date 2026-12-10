import { Schema } from 'effect';

import { StorefrontApplicationIdSchema, StorefrontChannelSchema } from './references.ts';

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

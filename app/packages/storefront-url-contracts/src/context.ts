import { ContentLanguageSchema } from '@app/content-contracts/language';
import { StorefrontChannelSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { Schema } from 'effect';

import { NormalizedHostSchema } from './host.ts';
import { StorefrontApplicationIdentitySchema } from './identity.ts';

/** A Market as D24 names it; its form is the owner's, so only its length is checked. */
export const StorefrontMarketIdSchema = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(300)).pipe(
  Schema.brand('MarketId'),
);
export type StorefrontMarketId = typeof StorefrontMarketIdSchema.Type;

export const StorefrontSellingLegalEntityIdSchema = Schema.String.check(Schema.isUUID(), Schema.isLowercased()).pipe(
  Schema.brand('SellingLegalEntityId'),
);
export type StorefrontSellingLegalEntityId = typeof StorefrontSellingLegalEntityIdSchema.Type;

/** One Market a visitor may choose, and does choose: both ids or neither. It grants nothing by itself. */
export const StorefrontMarketSelectionSchema = Schema.Struct({
  marketId: StorefrontMarketIdSchema,
  sellingLegalEntityId: StorefrontSellingLegalEntityIdSchema,
});
export type StorefrontMarketSelection = typeof StorefrontMarketSelectionSchema.Type;

/** The Markets a visitor may choose among when none is chosen yet: at least one, none twice. */
export const StorefrontMarketChoicesSchema = Schema.NonEmptyArray(StorefrontMarketSelectionSchema).check(
  Schema.makeFilter((choices) =>
    new Set(choices.map(({ marketId, sellingLegalEntityId }) => `${marketId}\n${sellingLegalEntityId}`)).size ===
    choices.length
      ? undefined
      : 'A Market is offered once',
  ),
);
export type StorefrontMarketChoices = typeof StorefrontMarketChoicesSchema.Type;

/** The Market D24 resolved or the deployment configured. A host or a language never selects one. */
export const StorefrontMarketContextSchema = Schema.Struct({
  ...StorefrontMarketSelectionSchema.fields,
  selectionSource: Schema.Literals(['EXPLICIT', 'BOOTSTRAP_DEFAULT', 'SOLE_ELIGIBLE']),
});
export type StorefrontMarketContext = typeof StorefrontMarketContextSchema.Type;

/** What one admitted public request is answered for. Every part is stated; none is inferred from another. */
export const StorefrontRequestContextSchema = Schema.Struct({
  application: StorefrontApplicationIdentitySchema,
  channel: StorefrontChannelSchema,
  host: NormalizedHostSchema,
  language: ContentLanguageSchema,
  market: Schema.optionalKey(StorefrontMarketContextSchema),
});
export type StorefrontRequestContext = typeof StorefrontRequestContextSchema.Type;

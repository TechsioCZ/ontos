// Public contract of the commerce.assortment Action that makes one Product's source-managed visibility rules equal
// to what the source states.
import { Schema } from 'effect';

/** The commercial scopes one call may state: as many e-shops as a product import row may list. */
export const SOURCE_PRODUCT_VISIBILITY_MAX_SCOPES = 20;

const uuid = Schema.String.check(Schema.isUUID(), Schema.isPattern(/^[0-9a-f-]+$/u));
const text = (maximum: number) => Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(maximum));

/** One commercial scope of the Action's own selling legal entity, and whether the Product is offered in it. */
export const SourceProductVisibilityScopeSchema = Schema.Struct({
  channelId: Schema.Literals(['B2B', 'B2C']),
  marketId: Schema.optionalKey(uuid.pipe(Schema.brand('AssortmentSourceVisibilityMarketId'))),
  offered: Schema.Boolean,
  storefrontId: Schema.optionalKey(uuid.pipe(Schema.brand('AssortmentSourceVisibilityStorefrontId'))),
});
export type SourceProductVisibilityScope = typeof SourceProductVisibilityScopeSchema.Type;

export const sourceProductVisibilityScopeKey = (scope: {
  readonly channelId: string;
  readonly marketId?: string | null | undefined;
  readonly storefrontId?: string | null | undefined;
}): string => `${scope.channelId}|${scope.marketId ?? ''}|${scope.storefrontId ?? ''}`;

export const SetSourceProductVisibilityPayloadSchema = Schema.Struct({
  productId: uuid.pipe(Schema.brand('AssortmentSourceVisibilityProductId')),
  reason: text(500),
  scopes: Schema.NonEmptyArray(SourceProductVisibilityScopeSchema).check(
    Schema.isMaxLength(SOURCE_PRODUCT_VISIBILITY_MAX_SCOPES),
    Schema.makeFilter(
      (scopes) =>
        new Set(scopes.map(sourceProductVisibilityScopeKey)).size === scopes.length ||
        'Each commercial scope is stated once',
    ),
  ),
  /** The caller's idempotency key, echoed with the outcome so a committed call can be recovered without a read. */
  sourceEffectId: text(200).pipe(Schema.brand('AssortmentSourceVisibilityEffectId')),
  /** The source that owns the rules: it changes only rules written under this value. */
  sourceRef: text(300),
});
export type SetSourceProductVisibilityPayload = typeof SetSourceProductVisibilityPayloadSchema.Type;

export const SetSourceProductVisibilityResultSchema = Schema.Struct({
  sourceEffectSettlement: Schema.Struct({
    changed: Schema.Boolean,
    key: SetSourceProductVisibilityPayloadSchema.fields.sourceEffectId,
  }),
});
export type SetSourceProductVisibilityResult = typeof SetSourceProductVisibilityResultSchema.Type;

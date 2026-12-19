import { Array as ReadonlyArrays, Match, Option, Order, Schema } from 'effect';

import { ChannelSchema, LanguageTagSchema, StorefrontAppIdSchema, canonicalKey } from './identifiers.ts';

/*
 * What a Publication Item is (#1721, #1729 inputs). A sitemap item is one storefront route target in one actual
 * language; a feed item is one exact Catalog Selection with its Quantity and Unit. The identity key names the thing
 * and nothing about its current address, price, name, availability or eligibility, so none of those changes it and
 * temporary ineligibility or exclusion keeps it. A material change of the thing is a different key.
 */

const ownerRecordId = Schema.String.check(Schema.isUUID(), Schema.isLowercased()).pipe(
  Schema.brand('PublicationOwnerRecordId'),
);

/** The page use of a Content route, as its owner names it. */
const PageUseKeySchema = Schema.String.check(
  Schema.isMaxLength(120),
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
).pipe(Schema.brand('PublicationPageUseKey'));

/** Where Content was written for: the Tenant, a Channel, or one Storefront in a Channel. */
const ContentScopeSchema = Schema.Union([
  Schema.TaggedStruct('TenantContentScope', {}),
  Schema.TaggedStruct('ChannelContentScope', { channel: ChannelSchema }),
  Schema.TaggedStruct('StorefrontContentScope', { channel: ChannelSchema, storefrontAppId: StorefrontAppIdSchema }),
]);
type ContentScope = typeof ContentScopeSchema.Type;

/** What a public address points at, as owner references only: no slug, title or Variant is part of the identity. */
export const RouteTargetSchema = Schema.Union([
  Schema.TaggedStruct('HomepageRoute', {}),
  Schema.TaggedStruct('ProductRoute', { productId: ownerRecordId }),
  Schema.TaggedStruct('ProductCategoryRoute', { categoryId: ownerRecordId }),
  Schema.TaggedStruct('ContentRoute', {
    contentId: ownerRecordId,
    pageUse: PageUseKeySchema,
    scope: ContentScopeSchema,
  }),
]);
export type RouteTarget = typeof RouteTargetSchema.Type;

/** The one spelling of a decimal quantity: no leading or trailing zero in the fraction, so `1`, `1.0` and `1.00` are not three items. */
const decimalQuantity = Schema.String.check(
  Schema.isPattern(/^(?:[1-9]\d{0,11}(?:\.\d{0,5}[1-9])?|0\.\d{0,5}[1-9])$/u),
);

/** A Quantity of an offer with its Unit: the basis on which a price and an availability mean anything. */
export const OfferQuantitySchema = Schema.Struct({
  amount: decimalQuantity,
  /** The owner's Unit code as written; the Catalog, which owns Product Units, allows 80 characters. */
  unit: Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty(), Schema.isMaxLength(80)),
});

/** Text of a configuration choice: a lone surrogate has no percent-encoding, so it cannot be part of a key. */
const choiceText = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isNonEmpty(),
  Schema.isMaxLength(300),
  Schema.makeFilter((value) => (value.isWellFormed() ? undefined : 'must be well-formed text')),
);

/** The Catalog's key of one choice of a Product Configuration. */
const ChoiceKeySchema = choiceText.pipe(Schema.brand('PublicationChoiceKey'));

/** One choice of a configuration: the choice, its value and, where the value is measured, the owner's Unit record. */
const ConfigurationChoiceSchema = Schema.Struct({
  choiceKey: ChoiceKeySchema,
  unitId: Schema.optionalKey(ownerRecordId),
  value: choiceText,
});

const byChoiceKey = Order.mapInput(Order.String, ({ choiceKey }: typeof ConfigurationChoiceSchema.Type) => choiceKey);

/** The components of a configuration in the identity key; the order the owner lists the choices in means nothing. */
const configurationKey = ({ choices, meaningRevisionId }: OfferConfiguration): readonly string[] => [
  meaningRevisionId,
  ...choices.toSorted(byChoiceKey).flatMap(({ choiceKey, unitId, value }) => [choiceKey, value, unitId ?? '']),
];

/** What a configuration may take of the 2000 characters of an identity key; the rest of the key needs the remainder. */
const CONFIGURATION_KEY_MAX = 1400;

/*
 * What a complete Product Configuration means (#1729): its choices with their values and Units, on the exact Product and
 * Variant of the Selection. `meaningRevisionId` is the Catalog's own statement of equivalence: the definition revision
 * since which these choices mean what they mean now. A successor revision that only relabels or reorders keeps it; one
 * that changes what a value or Unit means states a new one. D27 compares no labels and decides no equivalence itself.
 */
interface OfferConfiguration {
  readonly choices: readonly (typeof ConfigurationChoiceSchema.Type)[];
  readonly meaningRevisionId: string;
}

const OfferConfigurationSchema = Schema.Struct({
  choices: Schema.Array(ConfigurationChoiceSchema),
  meaningRevisionId: ownerRecordId,
}).check(
  Schema.makeFilter((configuration) => {
    if (new Set(configuration.choices.map(({ choiceKey }) => choiceKey)).size !== configuration.choices.length) {
      return 'configuration choice keys must be unique';
    }
    return canonicalKey(...configurationKey(configuration)).length <= CONFIGURATION_KEY_MAX
      ? undefined
      : 'the configuration is larger than an item identity key can name';
  }),
);

/**
 * One exact Catalog Selection. A package option and a fixed set name the revision of their content, so a changed pack is
 * a different selection. A configuration is named by what it means (`configuration`); `configurationRevisionId` is the
 * definition revision it was validated against, which is evidence of that validation and no part of the identity. A
 * package is never a shorthand for a quantity.
 */
export const OfferSelectionSchema = Schema.Struct({
  configuration: Schema.optionalKey(OfferConfigurationSchema),
  configurationRevisionId: Schema.optionalKey(ownerRecordId),
  packageOptionRevisionId: Schema.optionalKey(ownerRecordId),
  productId: ownerRecordId,
  quantity: OfferQuantitySchema,
  setCompositionRevisionId: Schema.optionalKey(ownerRecordId),
  variantId: ownerRecordId,
}).check(
  Schema.makeFilter(({ configuration, configurationRevisionId }) =>
    (configuration === undefined) === (configurationRevisionId === undefined)
      ? undefined
      : 'a configured selection states both its configuration and the definition revision it was validated against',
  ),
);
export type OfferSelection = typeof OfferSelectionSchema.Type;

export const ItemIdentitySchema = Schema.Union([
  Schema.TaggedStruct('RouteItem', { language: LanguageTagSchema, route: RouteTargetSchema }),
  Schema.TaggedStruct('OfferItem', { selection: OfferSelectionSchema }),
]);
type ItemIdentity = typeof ItemIdentitySchema.Type;

const contentScopeKey = (scope: ContentScope): readonly string[] =>
  Match.value(scope).pipe(
    Match.discriminatorsExhaustive('_tag')({
      ChannelContentScope: ({ channel }): readonly string[] => ['channel', channel],
      StorefrontContentScope: ({ channel, storefrontAppId }): readonly string[] => [
        'storefront',
        channel,
        storefrontAppId,
      ],
      TenantContentScope: (): readonly string[] => ['tenant'],
    }),
  );

const routeKey = (route: RouteTarget): readonly string[] =>
  Match.value(route).pipe(
    Match.discriminatorsExhaustive('_tag')({
      ContentRoute: ({ contentId, pageUse, scope }): readonly string[] => [
        'content',
        contentId,
        pageUse,
        ...contentScopeKey(scope),
      ],
      HomepageRoute: (): readonly string[] => ['homepage'],
      ProductCategoryRoute: ({ categoryId }): readonly string[] => ['category', categoryId],
      ProductRoute: ({ productId }): readonly string[] => ['product', productId],
    }),
  );

/** The part of an offer identity key that names its Variant: every offer key of the Variant begins with it. */
export const offerVariantKey = (productId: string, variantId: string): string =>
  canonicalKey('offer', productId, variantId);

/** The Variant part of an offer identity key, comparable with `offerVariantKey`. */
export const variantPartOfKey = (identityKey: string): string => identityKey.split('|', 3).join('|');

/**
 * An offer identity key without its Quantity and Unit: the Variant with its pack and configuration. A Tenant's exclusion
 * names this (#1723), so it holds whatever the smallest permitted Quantity becomes.
 */
export const selectionPartOfKey = (identityKey: string): string => identityKey.split('|').slice(0, -2).join('|');

/** The canonical identity of an item inside its target; equal keys are one item and never two. */
export const itemIdentityKey = (item: ItemIdentity): string =>
  Match.value(item).pipe(
    Match.discriminatorsExhaustive('_tag')({
      OfferItem: ({ selection }) =>
        canonicalKey(
          'offer',
          selection.productId,
          selection.variantId,
          selection.packageOptionRevisionId ?? '',
          selection.setCompositionRevisionId ?? '',
          ...(selection.configuration === undefined ? [''] : configurationKey(selection.configuration)),
          selection.quantity.amount,
          selection.quantity.unit,
        ),
      RouteItem: ({ language, route }) => canonicalKey('route', language, ...routeKey(route)),
    }),
  );

/** The text of one component of an identity key, when it is well-formed. */
export const decodeKeyComponent = (component: string): Option.Option<string> =>
  Option.liftThrowable(decodeURIComponent)(component);
const decodeSelection = Schema.decodeUnknownOption(OfferSelectionSchema);

/** The components a key states; an empty one is a part the Selection does not have. */
const statedParts = (parts: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(Object.entries(parts).filter(([, value]) => value !== ''));

/**
 * The configured Selection an offer identity key names: the inverse of `itemIdentityKey` for the offers no Catalog
 * enumerates and that are exported only where the Tenant named them (#1729). The key holds no validating revision, so the
 * meaning revision stands in until the Catalog states the Current one. Any other text names none.
 */
export const configuredSelectionOfKey = (key: string): Option.Option<OfferSelection> => {
  const [
    ,
    productId = '',
    variantId = '',
    packageOptionRevisionId = '',
    setCompositionRevisionId = '',
    meaningRevisionId = '',
    ...rest
  ] = key.split('|').map((component) => Option.getOrElse(decodeKeyComponent(component), () => ''));
  const [amount = '', unit = ''] = rest.slice(-2);
  const choices = ReadonlyArrays.chunksOf(rest.slice(0, -2), 3).map(([choiceKey, value = '', unitId = '']) =>
    statedParts({ choiceKey, unitId, value }),
  );
  return decodeSelection({
    ...statedParts({ packageOptionRevisionId, productId, setCompositionRevisionId, variantId }),
    configuration: { choices, meaningRevisionId },
    configurationRevisionId: meaningRevisionId,
    quantity: { amount, unit },
  }).pipe(Option.filter((selection) => itemIdentityKey({ _tag: 'OfferItem', selection }) === key));
};

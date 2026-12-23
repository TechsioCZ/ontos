import { Option, Schema } from 'effect';

/*
 * The page choice of a Content group unit (D26, B4): which of a Tenant's published pages one storefront shows. A
 * storefront's client reads three exact Content targets and nothing else: the Tenant, its channel, and its own
 * Storefront for the Storefront Registry registration it is verified for. The storefront's application id, channel
 * and registration name exactly those targets; Customer Context's slice basis and the Shell's verified scope publish
 * the registration.
 */

const ChannelSchema = Schema.Literals(['B2C', 'B2B']);

/** A storefront's channel and the Storefront Registry registration its own determinations are read for. */
export const ContentPageChoiceSchema = Schema.Struct({
  channel: ChannelSchema,
  storefrontApplicationId: Schema.String.check(Schema.isUUID()).pipe(Schema.brand('StorefrontRegistration')),
});
export type ContentPageChoice = typeof ContentPageChoiceSchema.Type;
const decodePageChoice = Schema.decodeUnknownOption(ContentPageChoiceSchema);

/** The page choice of a storefront on a channel, when its registration is known; none otherwise. */
export const contentPageChoice = (
  channel: ContentPageChoice['channel'],
  storefrontApplicationId: string | undefined,
): Option.Option<ContentPageChoice> =>
  storefrontApplicationId === undefined
    ? Option.none()
    : decodePageChoice({ channel, storefrontApplicationId: storefrontApplicationId.toLowerCase() });

/** One group unit a promoted slice must point at: the storefront, language, group and profile the configuration asks. */
export interface WantedGroupUnit {
  readonly group: string;
  readonly languageTag: string;
  readonly pageChoice: Option.Option<ContentPageChoice>;
  readonly profileFingerprint: string;
  readonly storefrontAppId: string;
}

/**
 * The units a configuration asks for, as the pointer and retirement routines take them; a Content unit names its page
 * choice, so a slice is pointed only at the unit of its own channel and registration.
 */
export const wantedOf = (units: readonly WantedGroupUnit[]) =>
  units.map(({ group, languageTag, pageChoice, profileFingerprint, storefrontAppId }) => ({
    channel: pageChoice.pipe(
      Option.map(({ channel }) => channel),
      Option.getOrNull,
    ),
    group,
    languageTag,
    profileFingerprint,
    storefrontAppId,
    storefrontApplicationId: pageChoice.pipe(
      Option.map(({ storefrontApplicationId }) => storefrontApplicationId),
      Option.getOrNull,
    ),
  }));

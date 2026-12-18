import { Effect, Match, Schema } from 'effect';

import type { FeedContext } from './context.ts';
import {
  FeedLabelSchema,
  RecipientAccountKeySchema,
  RecipientSourceKeySchema,
  TargetCountrySchema,
  canonicalKey,
} from './identifiers.ts';
import type { PublicationOutput } from './outputs.ts';

/*
 * Where a feed target is registered at its recipient (#1720, #1732). Two targets of one format are not two independent
 * publishers: a recipient replaces a registered source as a whole and pairs offers by their key. The claim a target
 * holds on its registration scope is therefore exclusive across the Tenant's targets, and so is an offer key inside
 * the recipient's key namespace. Neither is derived from a target id, a Storefront, a Channel or a Market.
 */

export const RecipientRegistrationSchema = Schema.Struct({
  accountKey: RecipientAccountKeySchema,
  /** Google Merchant only: the feed label that, with the id and the language, identifies an offer in its account. */
  feedLabel: Schema.optionalKey(FeedLabelSchema),
  sourceKey: RecipientSourceKeySchema,
  /** The country the recipient serves, stated by the Tenant and never derived from the language or the currency. */
  targetCountry: TargetCountrySchema,
});
export type RecipientRegistration = typeof RecipientRegistrationSchema.Type;

export class RecipientRegistrationInvalid extends Schema.TaggedError<RecipientRegistrationInvalid>()(
  'RecipientRegistrationInvalid',
  { reason: Schema.String },
) {}

/**
 * The one country every approved format serves (#1720, #1732), since every price is in CZK: heureka.cz and zbozi.cz take
 * Czech shops, and Google takes CZK for Czechia. Another Google country needs a currency conversion set up in the
 * Merchant Center account, which D27 cannot verify, so it is refused and not assumed.
 */
const SERVED_COUNTRY = 'CZ';

/** Google names an offer by id, content language and feed label, so its feed label is required and no one else has one. */
const validateFeedLabel = (output: PublicationOutput, registration: RecipientRegistration) =>
  Match.value(output).pipe(
    Match.when('GOOGLE_MERCHANT', () =>
      registration.feedLabel === undefined
        ? Effect.fail(new RecipientRegistrationInvalid({ reason: 'A Google Merchant registration needs a feed label' }))
        : Effect.succeed(registration),
    ),
    Match.when('SITEMAP', () =>
      Effect.fail(new RecipientRegistrationInvalid({ reason: 'A sitemap has no recipient registration' })),
    ),
    Match.orElse(() =>
      registration.feedLabel === undefined
        ? Effect.succeed(registration)
        : Effect.fail(
            new RecipientRegistrationInvalid({ reason: 'Only Google Merchant registrations have a feed label' }),
          ),
    ),
  );

/** A registration a feed target of `output` may take: its feed label rule and a country the recipient is served in. */
export const validateRegistration = (
  output: PublicationOutput,
  registration: RecipientRegistration,
): Effect.Effect<RecipientRegistration, RecipientRegistrationInvalid> =>
  Effect.filterOrFail(
    validateFeedLabel(output, registration),
    ({ targetCountry }) => targetCountry === SERVED_COUNTRY,
    () =>
      new RecipientRegistrationInvalid({
        reason: `A ${output} feed serves the Czech Republic only: its prices are in CZK`,
      }),
  );

/** The source a full file replaces at the recipient. At most one held claim may name it. */
export const registrationScopeKey = (output: PublicationOutput, registration: RecipientRegistration): string =>
  canonicalKey(output, registration.accountKey, registration.sourceKey);

/**
 * The key namespace in which an offer's external id has to be unique. Google pairs id, language and feed label; the
 * Czech comparison shops pair the id inside one account. That uniqueness is an assumption about the recipients, not a
 * verified fact: it has to be confirmed in each recipient account (#1732) before the namespace is trusted. The database
 * checks a held key against exactly this namespace (`recipient_offer_key_bind`) and keeps it unique per Tenant.
 */
export const offerKeyNamespace = (context: FeedContext, registration: RecipientRegistration): string =>
  Match.value(context.output).pipe(
    Match.when('GOOGLE_MERCHANT', () =>
      canonicalKey(registration.accountKey, context.language, registration.feedLabel ?? ''),
    ),
    Match.orElse(() => canonicalKey(registration.accountKey)),
  );

const RegistrationClaimOutcomeSchema = Schema.Union([
  Schema.TaggedStruct('Claimable', {}),
  Schema.TaggedStruct('AlreadyHeld', { holder: Schema.String }),
]);
type RegistrationClaimOutcome = typeof RegistrationClaimOutcomeSchema.Type;

/**
 * Whether a target may take a registration scope, given the scopes its sibling targets hold. A claim held by another
 * target is released only by an explicit operator attestation, never by stopping its URL or withdrawing the target.
 */
export const claimRegistration = (
  scopeKey: string,
  held: readonly { readonly scopeKey: string; readonly targetKey: string }[],
  claimant: string,
): RegistrationClaimOutcome => {
  const holder = held.find((claim) => claim.scopeKey === scopeKey && claim.targetKey !== claimant);
  return holder === undefined ? { _tag: 'Claimable' } : { _tag: 'AlreadyHeld', holder: holder.targetKey };
};

import { Context, Effect, Layer, Predicate, Schema } from 'effect';

import type { ApplicationRef, SiteArea } from '../domain/context.ts';
import {
  LanguageTagSchema,
  PublicHttpsUrlSchema,
  SiteHostSchema,
  SitePathPrefixSchema,
} from '../domain/identifiers.ts';
import type { Channel, LanguageTag } from '../domain/identifiers.ts';
import { RouteTargetSchema } from '../domain/items.ts';
import type { RouteTarget } from '../domain/items.ts';
import { contextConfirmationOutcome } from './context-confirmation.ts';
import { acceptOfferFact, offerFactOutcome } from './offer-fact.ts';
import type { OfferFactRequest } from './offer-fact.ts';
import { capabilityMissing, ownerOutcome, pageOutcome } from './outcomes.ts';
import type { OpaqueCursor, Unverifiable } from './outcomes.ts';

/*
 * Channel Publication's view of the Storefront Application's public addresses (#1575 and #1576). This is a D27-owned
 * service interface, not an owner wire contract: the question D27 has to ask, in D27's own terms. The OntOS Registry
 * owns hosts, language versions and public URLs (#2244) and answers it through governed Reads that D25 delivers; until
 * an adapter for them is bound every answer here is `Unverifiable` (`CAPABILITY_MISSING`). D27 keeps no address of its
 * own. An application serves each Channel on its own grant, so every question names one. A hidden, alias,
 * retired or non-indexable address is `Absent` (`NOT_PUBLIC` or `NOT_ELIGIBLE`) and never part of a usable answer; an
 * address is public, canonical and credential-free (`PublicHttpsUrlSchema`).
 */

/** An approved site scope: one host and path prefix with the languages the application serves there. */
export const SiteScopeSchema = Schema.Struct({
  host: SiteHostSchema,
  languages: Schema.NonEmptyArray(LanguageTagSchema),
  pathPrefix: SitePathPrefixSchema,
  /** Languages served there that the owner does not tell this consumer: what the scope publishes cannot be stated. */
  ungrantedLanguages: Schema.String.pipe(Schema.NonEmptyArray, Schema.optionalKey),
});
type SiteScope = typeof SiteScopeSchema.Type;
/** One site scope as one Channel of the application serves it. */
type ChannelSiteScope = SiteScope & { readonly channel: Channel };

/** The owner's version of one address assignment. It changes whenever the address or its meaning changes. */
export const AddressRevisionSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(
  Schema.brand('PublicationAddressRevision'),
);

/** A public canonical address of one route target in one language, as the owner states it. */
export const CanonicalAddressSchema = Schema.Struct({
  language: LanguageTagSchema,
  revision: AddressRevisionSchema,
  route: RouteTargetSchema,
  url: PublicHttpsUrlSchema,
});

/** The exact public link of one offer: its Variant, not only its Product, in one language (#1732). */
const OfferAddressSchema = Schema.Struct({
  language: LanguageTagSchema,
  revision: AddressRevisionSchema,
  url: PublicHttpsUrlSchema,
});

const SiteScopesOutcomeSchema = SiteScopeSchema.pipe(Schema.Array, ownerOutcome);
type SiteScopesOutcome = typeof SiteScopesOutcomeSchema.Type;

const CanonicalAddressOutcomeSchema = ownerOutcome(CanonicalAddressSchema);
type CanonicalAddressOutcome = typeof CanonicalAddressOutcomeSchema.Type;

const OfferAddressOutcomeSchema = offerFactOutcome(OfferAddressSchema);
type OfferAddressOutcome = typeof OfferAddressOutcomeSchema.Type;

const AddressInventoryOutcomeSchema = pageOutcome(CanonicalAddressSchema);
type AddressInventoryOutcome = typeof AddressInventoryOutcomeSchema.Type;

const SiteScopeConfirmationSchema = contextConfirmationOutcome('SITE_SCOPE');
const LanguageConfirmationSchema = contextConfirmationOutcome('LANGUAGE');

/** An address answered for another language than asked is the owner contradicting the request, like any echo mismatch. */
export const acceptOfferAddress = (
  request: OfferFactRequest,
  language: LanguageTag,
  outcome: OfferAddressOutcome,
): OfferAddressOutcome | Unverifiable => {
  const accepted = acceptOfferFact(request, outcome);
  return Predicate.isTagged(accepted, 'Usable') && accepted.value.fact.language !== language
    ? {
        _tag: 'Unverifiable',
        detail: 'the owner answered for another language than asked',
        reason: 'OWNER_CONFLICT',
      }
    : accepted;
};

export class SiteScopesPort extends Context.Service<
  SiteScopesPort,
  {
    /** One page of the public addresses of a site scope. Completeness is the owner's statement on the final page. */
    readonly addressInventory: (
      application: ApplicationRef,
      siteScope: ChannelSiteScope,
      cursor?: OpaqueCursor,
    ) => Effect.Effect<AddressInventoryOutcome>;
    /** The canonical public address of one route target in one language, or the proof that it has none. */
    readonly canonicalAddress: (
      application: ApplicationRef,
      route: RouteTarget,
      language: LanguageTag,
      channel: Channel,
    ) => Effect.Effect<CanonicalAddressOutcome>;
    /** The language is one the application serves; it confirms the `LANGUAGE` dimension of a feed. */
    readonly confirmLanguage: (
      application: ApplicationRef,
      language: LanguageTag,
      channel: Channel,
    ) => Effect.Effect<typeof LanguageConfirmationSchema.Type>;
    /** The site scope is an approved one of the application; it confirms the `SITE_SCOPE` dimension of a sitemap. */
    readonly confirmSiteScope: (
      application: ApplicationRef,
      siteArea: SiteArea,
      channel: Channel,
    ) => Effect.Effect<typeof SiteScopeConfirmationSchema.Type>;
    /** The exact public link of one offer (its Variant) in one language, with the request it answered. */
    readonly offerAddress: (request: OfferFactRequest, language: LanguageTag) => Effect.Effect<OfferAddressOutcome>;
    /** The approved site scopes of an application. A feed uses none; a sitemap target is bound to one. */
    readonly siteScopes: (application: ApplicationRef, channel: Channel) => Effect.Effect<SiteScopesOutcome>;
  }
>()('@app/channel-publication/ports/site-scopes/SiteScopesPort') {}

/** The exact link of one offer as a builder may use it: asked of the port and always checked by `acceptOfferAddress`. */
export const askOfferAddress = Effect.fn('SiteScopes.askOfferAddress')(function* askAddress(
  request: OfferFactRequest,
  language: LanguageTag,
) {
  const port = yield* SiteScopesPort;
  return acceptOfferAddress(request, language, yield* port.offerAddress(request, language));
});

export const SiteScopesPortUnavailable = Layer.succeed(SiteScopesPort, {
  addressInventory: () => Effect.succeed(capabilityMissing('SiteScopesPort.addressInventory')),
  canonicalAddress: () => Effect.succeed(capabilityMissing('SiteScopesPort.canonicalAddress')),
  confirmLanguage: () => Effect.succeed(capabilityMissing('SiteScopesPort.confirmLanguage')),
  confirmSiteScope: () => Effect.succeed(capabilityMissing('SiteScopesPort.confirmSiteScope')),
  offerAddress: () => Effect.succeed(capabilityMissing('SiteScopesPort.offerAddress')),
  siteScopes: () => Effect.succeed(capabilityMissing('SiteScopesPort.siteScopes')),
});

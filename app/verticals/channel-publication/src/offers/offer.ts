import { Effect, Predicate, Result } from 'effect';
import type { Digest } from 'effect/crypto';

import { sellingScopeOf } from '../domain/context.ts';
import type { FeedContext } from '../domain/context.ts';
import type { OfferSelection } from '../domain/items.ts';
import { publicLinkVerdict } from '../eligibility/public-links.ts';
import { DisclosurePort } from '../ports/disclosure.ts';
import type { OfferFactRequest } from '../ports/offer-fact.ts';
import type { OwnerEvidence } from '../ports/outcomes.ts';
import { askOfferAddress } from '../ports/site-scopes.ts';
import type { SiteScopesPort } from '../ports/site-scopes.ts';
import { readCommercialFacts, readMinimumQuantity } from './commercial.ts';
import type { CommercialFacts, DispatchNeed } from './commercial.ts';
import { readDescriptiveFacts } from './descriptive.ts';
import type { DescriptiveFacts, FieldNote } from './descriptive.ts';
import { identityOf, offerIdentityKey } from './external-id.ts';
import type { OfferIdentity } from './external-id.ts';
import type { OfferExclusion } from './exclusion.ts';
import type { OfferWithheld } from './offer-withheld.ts';
import { OutputStopped } from './output-stopped.ts';
import { resolveFact, resolveOfferFact, settled, withhold } from './projection.ts';

/*
 * One offer, read from its owners for exactly one feed context (#1729 to #1731). The Catalog enumerates Selections; the
 * smallest permitted Quantity of the Selection becomes the basis of the offer, and every later question names that exact
 * Selection and Quantity in the same selling scope. The order is a privacy rule as well: a Selection the owner does not
 * disclose is never asked about its price. A confirmed absence withholds the offer (`OfferWithheld`); anything the owners
 * cannot tell stops the output (`OutputStopped`).
 *
 * The offer has exactly one identity: the key of the Selection at its smallest permitted Quantity, which is the offer
 * that is exported. The caller's admission rule (the Tenant's exclusion and selection of configurations) is asked with
 * that key and no other, before any further owner is read, so an excluded offer is never asked about its price. The one
 * exception is a minimum quantity that cannot be established: the key is unknown then, and an exclusion that names the
 * Selection at some Quantity decides instead of the outage (`ExcludedWithoutMinimum`).
 */

/** What a recipient format cannot do without. The format decides; the owners are read once for the common projection. */
export interface OfferNeeds {
  readonly descriptionRequired: boolean;
  readonly dispatch: DispatchNeed;
  readonly exactImageRequired?: boolean;
  readonly imageRequired: boolean;
}

export interface ProjectedOffer {
  readonly address: { readonly url: string };
  readonly commercial: CommercialFacts;
  readonly descriptive: DescriptiveFacts;
  readonly evidence: readonly OwnerEvidence[];
  readonly identity: OfferIdentity;
  readonly notes: readonly FieldNote[];
}

/** Why the exported offer is not admitted to this target by its own configuration, or nothing when it is. */
export type OfferAdmission = (identityKey: string, selection: OfferSelection) => OfferExclusion | undefined;

/**
 * Whether the Tenant excluded this Selection, asked only when the smallest permitted Quantity cannot be established. The
 * exclusion names no quantity, so the offer is withheld under the quantity the Catalog lists.
 */
export type ExcludedWithoutMinimum = (enumerated: OfferSelection) => boolean;

/**
 * Withholds an offer the Tenant keeps out, with its address where the owner states one, so that a listed offer at the
 * same address is known (#1731). An owner that cannot answer does not bring the offer back; the failure travels with it,
 * and the build stops if a listed offer could have that unknown address.
 */
const keepOut = (
  request: OfferFactRequest,
  language: FeedContext['language'],
  evidence: readonly OwnerEvidence[],
  exclusion: OfferExclusion,
) =>
  askOfferAddress(request, language).pipe(
    Effect.flatMap((outcome) => resolveOfferFact('ADDRESS', outcome, request.selection)),
    Effect.matchEffect({
      // A confirmed absence is an offer without an address; only a stop leaves the address unknown.
      onFailure: (failure) =>
        withhold(
          request.selection,
          evidence,
          exclusion,
          Predicate.isTagged(failure, 'OutputStopped') ? { addressStop: failure } : undefined,
        ),
      onSuccess: ({ value }) => withhold(request.selection, evidence, exclusion, { address: value.url }),
    }),
  );

/** The exact public address of one offer: the owner's, and one a public output may carry. */
const readOfferAddress = (request: OfferFactRequest, language: FeedContext['language']) =>
  askOfferAddress(request, language).pipe(
    Effect.flatMap((outcome) => resolveOfferFact('ADDRESS', outcome, request.selection)),
    Effect.flatMap((address) =>
      Result.match(publicLinkVerdict(address.value.url), {
        onFailure: (refusal) =>
          withhold(request.selection, [address.evidence], { _tag: 'LinkRefused', fact: 'ADDRESS', refusal }),
        onSuccess: () => Effect.succeed(address),
      }),
    ),
  );

/** A Unit that is not well-formed text cannot be keyed (a lone surrogate has no percent-encoding): the owner is wrong. */
const requireKeyableUnit = (selection: OfferSelection) =>
  selection.quantity.unit.isWellFormed()
    ? Effect.void
    : Effect.fail(
        new OutputStopped({
          cause: 'SELECTION: the Unit of a quantity is not well-formed text',
          reason: 'MANDATORY_FACT_UNVERIFIABLE',
        }),
      );

export const readOffer = Effect.fn('Offer.readOffer')(function* readOneOffer(
  context: FeedContext,
  enumerated: OfferSelection,
  needs: OfferNeeds,
  admit: OfferAdmission,
  excludedWithoutMinimum?: ExcludedWithoutMinimum,
) {
  const scope = sellingScopeOf(context);
  yield* requireKeyableUnit(enumerated);
  const asked: OfferFactRequest = { scope, selection: enumerated };
  // The Tenant's rule decides before an outage of the minimum can stop the build: an offer the Tenant keeps out of this
  // target needs no minimum. Only an exclusion of this Selection decides, and only when the minimum is unverifiable.
  const minimum = yield* readMinimumQuantity(asked).pipe(
    Effect.catchTag(
      'OutputStopped',
      (stopped): Effect.Effect<never, OfferWithheld | OutputStopped, Digest.Digest | SiteScopesPort> =>
        stopped.reason === 'MANDATORY_FACT_UNVERIFIABLE' && excludedWithoutMinimum?.(enumerated) === true
          ? keepOut(asked, context.language, [], { _tag: 'TenantExcluded' })
          : Effect.fail(stopped),
    ),
  );
  // The offer is the smallest permitted purchase. Another Quantity is another offer with another identity.
  const selection: OfferSelection = { ...enumerated, quantity: minimum.value };
  yield* requireKeyableUnit(selection);
  const refused = admit(offerIdentityKey(selection), selection);
  if (refused !== undefined) {
    return yield* keepOut({ scope, selection }, context.language, [minimum.evidence], refused);
  }
  const request: OfferFactRequest = { scope, selection };
  const disclosures = yield* DisclosurePort;
  const disclosure = yield* resolveFact(
    'DISCLOSURE',
    yield* disclosures.discloseSelection(context, selection),
    selection,
  ).pipe(
    Effect.catchTag('OfferWithheld', (withheld) =>
      withhold(selection, [minimum.evidence, ...withheld.evidence], withheld.exclusion),
    ),
  );
  const evidence = [minimum.evidence, disclosure.evidence];
  // The address first: an offer its owner confirms to have no page is never listed, so nothing else another owner cannot
  // tell about it (the availability of a Package Option, for one) may stop the output for the offers that have a page.
  const address = yield* settled(readOfferAddress(request, context.language));
  if (Predicate.isTagged(address, 'OfferWithheld')) {
    return yield* withhold(selection, [...evidence, ...address.evidence], address.exclusion);
  }
  const [descriptive, commercial] = yield* Effect.all(
    [
      settled(readDescriptiveFacts(request, context.language, needs)),
      settled(readCommercialFacts(request, needs.dispatch)),
    ],
    { concurrency: 2 },
  );
  const withheld = (part: OfferWithheld) =>
    withhold(selection, [...evidence, ...part.evidence], part.exclusion, { address: address.value.url });
  if (Predicate.isTagged(descriptive, 'OfferWithheld')) {
    return yield* withheld(descriptive);
  }
  if (Predicate.isTagged(commercial, 'OfferWithheld')) {
    return yield* withheld(commercial);
  }
  return {
    address: { url: address.value.url },
    commercial: commercial.facts,
    descriptive: descriptive.facts,
    evidence: [...evidence, ...descriptive.evidence, ...commercial.evidence, address.evidence],
    identity: yield* identityOf(selection),
    notes: descriptive.notes,
  } satisfies ProjectedOffer;
});

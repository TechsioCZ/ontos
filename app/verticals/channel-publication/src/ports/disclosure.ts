import { Context, Effect, Layer, Schema } from 'effect';

import type { FeedContext, SitemapContext } from '../domain/context.ts';
import type { LanguageTag } from '../domain/identifiers.ts';
import type { OfferSelection, RouteTarget } from '../domain/items.ts';
import { capabilityMissing, ownerOutcome } from './outcomes.ts';

/*
 * Whether an owner discloses a Selection or a route target for public publication (#1722). The owner is asked for the
 * exact Publication Context of the target (application, Channel, audience, commercial scope or site area, language and
 * recipient), so a disclosure for another Market, language or purpose is never taken for this one.
 */

const DisclosureOutcomeSchema = ownerOutcome(Schema.Literal('DISCLOSED'));
export type DisclosureOutcome = typeof DisclosureOutcomeSchema.Type;

export class DisclosurePort extends Context.Service<
  DisclosurePort,
  {
    /** `Usable` means the owner disclosed the route in this language for this sitemap; `Absent` means it did not. */
    readonly discloseRoute: (
      context: SitemapContext,
      language: LanguageTag,
      route: RouteTarget,
    ) => Effect.Effect<DisclosureOutcome>;
    /** `Usable` means the owner disclosed the selection for this feed; `Absent` means it did not. */
    readonly discloseSelection: (context: FeedContext, selection: OfferSelection) => Effect.Effect<DisclosureOutcome>;
  }
>()('@app/channel-publication/ports/disclosure/DisclosurePort') {}

export const DisclosurePortUnavailable = Layer.succeed(DisclosurePort, {
  discloseRoute: () => Effect.succeed(capabilityMissing('DisclosurePort.discloseRoute')),
  discloseSelection: () => Effect.succeed(capabilityMissing('DisclosurePort.discloseSelection')),
});

/**
 * Lets a builder say which Products it is about to ask about, so an owner that answers many at once is asked once per
 * batch (#2244). It only warms the answers of the running build: what the builder then asks about each Product is
 * judged exactly as before, and a port that has no batch read ignores it.
 */
export const DisclosurePrefetch = Context.Reference<
  (context: FeedContext | SitemapContext, productIds: readonly string[]) => Effect.Effect<void>
>('@app/channel-publication/ports/disclosure/DisclosurePrefetch', { defaultValue: () => () => Effect.void });

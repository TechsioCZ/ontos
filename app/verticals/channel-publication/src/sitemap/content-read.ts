import { Context, Effect, Layer, Schema } from 'effect';

import type { ApplicationRef } from '../domain/context.ts';
import type { Channel, LanguageTag } from '../domain/identifiers.ts';
import type { RouteTarget } from '../domain/items.ts';
import { capabilityMissing, ownerOutcome } from '../ports/outcomes.ts';

/*
 * The published read of one Content page (#1726 rule 12). Content's published-content-set is an inventory of the exact
 * context, not a list of public pages: "PUBLISHED in the inventory is no guarantee that the detail Read succeeds" (the
 * detail can be refused, too large or withdrawn since). So a Content page is listed only after the owner's successful
 * published Read of exactly that page in exactly that language, and a failed Read is never bypassed by an older copy.
 *
 * This is a D27-owned question and fails closed: the Content contract of D23 states the answer as a `published-content`
 * Read, but D27 has no approved reading permission for a Channel or Storefront scope yet (#2230, #2231, #1722), so
 * production binds the unavailable implementation and every Content page stays a missing fact until the owner
 * adapter is delivered. No owner wire contract is invented here: the port says only what D27 needs to know.
 */

type ContentRoute = Extract<RouteTarget, { readonly _tag: 'ContentRoute' }>;

const PublishedReadOutcomeSchema = ownerOutcome(Schema.Literal('READABLE'));

export class SitemapContentReadPort extends Context.Service<
  SitemapContentReadPort,
  {
    /**
     * `Usable` means the owner's published Read of this page, in this actual language, in this Channel succeeded now.
     * `Absent` means the owner confirms it is not published (withdrawn, not selected, no text in this language).
     * `Unverifiable` (a refused, oversized or failed Read) leaves the page an unproven candidate, never listed.
     */
    readonly publishedRead: (
      application: ApplicationRef,
      channel: Channel,
      route: ContentRoute,
      language: LanguageTag,
    ) => Effect.Effect<typeof PublishedReadOutcomeSchema.Type>;
  }
>()('@app/channel-publication/sitemap/content-read/SitemapContentReadPort') {}

export const SitemapContentReadPortUnavailable = Layer.succeed(SitemapContentReadPort, {
  publishedRead: () => Effect.succeed(capabilityMissing('SitemapContentReadPort.publishedRead')),
});

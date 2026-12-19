import { Context, Effect, Layer } from 'effect';
import type { Digest } from 'effect/crypto';

import type { ApplicationRef, SiteArea } from '../domain/context.ts';
import { PublicHttpsUrlSchema } from '../domain/identifiers.ts';
import type { PublicationTargetId, PublicationTenantIdSchema } from '../domain/identifiers.ts';
import { capabilityMissing, ownerOutcome } from '../ports/outcomes.ts';

/*
 * Where the parts of a sitemap are really served from (#1728). The protocol's location rule is about the real public
 * address of a file, not about where its bytes are stored: a file at `https://host/shop/p1.xml` may list addresses
 * under `https://host/shop/`, and one at `https://host/shop/parts/p1.xml` only those under `/shop/parts/`. The public
 * path is the Storefront's (D25), which passes D27's document through (#2244), so the directory arrives as the Storefront's
 * relay statement (`@app/channel-publication-contracts/storefront-relay`) and fails closed.
 */

const PartBaseOutcomeSchema = ownerOutcome(PublicHttpsUrlSchema);

/** The publication whose parts are to be served: a directory that serves another one would list addresses it has not. */
export interface PartPublication {
  readonly targetId: PublicationTargetId;
  readonly tenantId: typeof PublicationTenantIdSchema.Type;
}

export class SitemapLocationPort extends Context.Service<
  SitemapLocationPort,
  {
    /**
     * The public directory this publication's parts are served from, as an absolute address ending with `/`. D27 appends the
     * part name; it never derives the directory from the host, the path prefix or its own storage.
     */
    readonly publicPartBase: (
      application: ApplicationRef,
      siteArea: SiteArea,
      publication: PartPublication,
    ) => Effect.Effect<typeof PartBaseOutcomeSchema.Type, never, Digest.Digest>;
  }
>()('@app/channel-publication/sitemap/location/SitemapLocationPort') {}

export const SitemapLocationPortUnavailable = Layer.succeed(SitemapLocationPort, {
  publicPartBase: () => Effect.succeed(capabilityMissing('SitemapLocationPort.publicPartBase')),
});

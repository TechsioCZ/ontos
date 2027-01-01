// The homepage section resolver (#2466): one set of rules for the storefront and the staff preview.
import type {
  HomepageSectionContext,
  HomepageSectionsPreviewRequest,
  ResolvedHomepageSectionsRequest,
} from '@app/merchandise-storefront-contracts/homepage-sections/resolution';
import { Effect } from 'effect';

import { merchandiseCatalogue } from './merchandise-catalogue.ts';
import { shopPrices, unwiredAccess, unwiredSales, unwiredStock } from './ports.ts';
import type { HomepageSectionResolverOwner, HomepageSectionResolverPorts } from './ports.ts';
import { resolveForPreview, resolveForStorefront } from './resolve.ts';

const portsFor = (
  context: HomepageSectionContext,
  {
    access = unwiredAccess,
    db,
    prices = shopPrices,
    sales = unwiredSales,
    scope,
    sections,
    stock = unwiredStock,
  }: HomepageSectionResolverOwner,
) =>
  merchandiseCatalogue(db, scope, context).pipe(
    Effect.map((catalogue): HomepageSectionResolverPorts => ({ access, catalogue, prices, sales, sections, stock })),
  );

/** The sections the homepage of one domain shows this customer now. */
export const resolveHomepageSections = (
  request: ResolvedHomepageSectionsRequest,
  owner: HomepageSectionResolverOwner,
) => portsFor(request, owner).pipe(Effect.flatMap((ports) => resolveForStorefront(request, ports)));

/** The same for staff: also the sections and manual items the customer does not see, with the reasons. */
export const previewHomepageSections = (request: HomepageSectionsPreviewRequest, owner: HomepageSectionResolverOwner) =>
  portsFor(request.context, owner).pipe(Effect.flatMap((ports) => resolveForPreview(request, ports)));

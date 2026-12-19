import { DateTime, Effect, Layer } from 'effect';

import { AvailabilityPort } from '../../src/ports/availability.ts';
import { CatalogOffersPort } from '../../src/ports/catalog-offers.ts';
import { ChangeSignalsPort } from '../../src/ports/change-signals.ts';
import { ContentSelectionPort } from '../../src/ports/content-selection.ts';
import { DisclosurePort } from '../../src/ports/disclosure.ts';
import { DispatchPort } from '../../src/ports/dispatch.ts';
import { MinimumQuantityPort } from '../../src/ports/minimum-quantity.ts';
import type { OwnerEvidence, Unverifiable } from '../../src/ports/outcomes.ts';
import { OfferTextPort } from '../../src/ports/offer-text.ts';
import { PublicMediaPort } from '../../src/ports/public-media.ts';
import { PublicPricePort } from '../../src/ports/public-price.ts';
import { SiteScopesPort } from '../../src/ports/site-scopes.ts';
import { StorefrontContextPort } from '../../src/ports/storefront-context.ts';

/*
 * Test owners. They exist only under `tests/` and `src` never imports them; a guard test proves production cannot
 * reach them. A port the scenario does not describe answers `Unverifiable`, as an owner that is down would.
 */

export const testEvidence = (owner: OwnerEvidence['owner']): OwnerEvidence => ({
  contractVersion: 'test-v1',
  observedAt: DateTime.makeUnsafe('2026-12-11T10:00:00Z'),
  owner,
  reference: `test-${owner.toLowerCase()}`,
});

export const ownerDown: Unverifiable = { _tag: 'Unverifiable', reason: 'OWNER_UNAVAILABLE' };

const down = () => Effect.succeed(ownerDown);

type Overrides<Service> = Partial<Service>;

/** A layer of every owner port answering `OWNER_UNAVAILABLE`, with the named ports replaced by the given answers. */
export const testOwnerPorts = (
  overrides: {
    readonly availability?: Overrides<typeof AvailabilityPort.Service>;
    readonly catalog?: Overrides<typeof CatalogOffersPort.Service>;
    readonly changes?: Overrides<typeof ChangeSignalsPort.Service>;
    readonly content?: Overrides<typeof ContentSelectionPort.Service>;
    readonly disclosure?: Overrides<typeof DisclosurePort.Service>;
    readonly dispatch?: Overrides<typeof DispatchPort.Service>;
    readonly media?: Overrides<typeof PublicMediaPort.Service>;
    readonly minimumQuantity?: Overrides<typeof MinimumQuantityPort.Service>;
    readonly price?: Overrides<typeof PublicPricePort.Service>;
    readonly siteScopes?: Overrides<typeof SiteScopesPort.Service>;
    readonly storefront?: Overrides<typeof StorefrontContextPort.Service>;
    readonly text?: Overrides<typeof OfferTextPort.Service>;
  } = {},
) =>
  Layer.mergeAll(
    Layer.succeed(AvailabilityPort, { availability: down, ...overrides.availability }),
    Layer.succeed(CatalogOffersPort, { describeSelection: down, sellableSelections: down, ...overrides.catalog }),
    Layer.succeed(ChangeSignalsPort, { changesSince: down, ...overrides.changes }),
    Layer.succeed(ContentSelectionPort, { publishedContent: down, ...overrides.content }),
    Layer.succeed(DisclosurePort, { discloseRoute: down, discloseSelection: down, ...overrides.disclosure }),
    Layer.succeed(DispatchPort, { dispatch: down, ...overrides.dispatch }),
    Layer.succeed(MinimumQuantityPort, { minimumQuantity: down, ...overrides.minimumQuantity }),
    Layer.succeed(OfferTextPort, { approvedText: down, ...overrides.text }),
    Layer.succeed(PublicMediaPort, { publicImage: down, ...overrides.media }),
    Layer.succeed(PublicPricePort, { publicPrice: down, ...overrides.price }),
    Layer.succeed(SiteScopesPort, {
      addressInventory: down,
      canonicalAddress: down,
      confirmLanguage: down,
      confirmSiteScope: down,
      offerAddress: down,
      siteScopes: down,
      ...overrides.siteScopes,
    }),
    Layer.succeed(StorefrontContextPort, {
      confirmApplication: down,
      confirmAudience: down,
      confirmChannel: down,
      confirmCommercialScope: down,
      ...overrides.storefront,
    }),
  );

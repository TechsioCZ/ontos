import { Effect, Layer } from 'effect';
import { Digest, SecureRandom } from 'effect/crypto';

import { CatalogCategoriesPortUnavailable } from '../feeds/categories.ts';
import { FeedStatePortUnavailable } from '../feeds/configuration.ts';
import { PublicObservationsLive } from '../serving/production.ts';
import { SitemapChangePortUnavailable } from '../sitemap/change-evidence.ts';
import { SitemapContentReadPortUnavailable } from '../sitemap/content-read.ts';
import { AvailabilityPortUnavailable } from './availability.ts';
import { CatalogCategoryConfirmationPortUnavailable } from '../operations/category-confirmation.ts';
import { CatalogOffersPortUnavailable } from './catalog-offers.ts';
import { ChangeSignalsPortUnavailable } from './change-signals.ts';
import { ContentSelectionPortUnavailable } from './content-selection.ts';
import { DisclosurePortUnavailable } from './disclosure.ts';
import { DispatchPortUnavailable } from './dispatch.ts';
import { MinimumQuantityPortUnavailable } from './minimum-quantity.ts';
import { OfferTextPortUnavailable } from './offer-text.ts';
import { OutputBuilders } from './output-builder.ts';
import { outputBuildersOver } from './output-builders-live.ts';
import { PublicKeyPortLive } from '../operations/public-key.ts';
import { PublicMediaPortUnavailable } from './public-media.ts';
import { PublicPricePortUnavailable } from './public-price.ts';
import { RetentionRulesPortUnavailable } from './retention-rules.ts';
import { SiteScopesPortUnavailable } from './site-scopes.ts';
import { StorefrontContextPortUnavailable } from './storefront-context.ts';

/**
 * The production composition of every owner input. No owner contract is admitted for Channel Publication yet, so each
 * port answers `Unverifiable` with `CAPABILITY_MISSING`. A delivered owner contract replaces exactly one layer here.
 * Test implementations live under `tests/support` and are never imported from `src`.
 */
const OwnerPortsUnavailableLive = Layer.mergeAll(
  AvailabilityPortUnavailable,
  CatalogOffersPortUnavailable,
  ChangeSignalsPortUnavailable,
  ContentSelectionPortUnavailable,
  DisclosurePortUnavailable,
  DispatchPortUnavailable,
  MinimumQuantityPortUnavailable,
  OfferTextPortUnavailable,
  PublicMediaPortUnavailable,
  PublicPricePortUnavailable,
  RetentionRulesPortUnavailable,
  SiteScopesPortUnavailable,
  StorefrontContextPortUnavailable,
);

/**
 * Every input of the two builders that is not an owner port: the sitemap's date, location and Content reads, the feed's
 * state and category inputs, the observations of a withdrawal and the digest. Each one fails closed.
 */
const BuilderInputsLive = Layer.mergeAll(
  CatalogCategoriesPortUnavailable,
  FeedStatePortUnavailable,
  SitemapChangePortUnavailable,
  SitemapContentReadPortUnavailable,
  // The publication's own public address and the Storefront relay, each observed over HTTP and failing closed.
  PublicObservationsLive,
  Digest.layerWebCrypto,
);

/**
 * What only the staff operations ask for; a builder never does. The owner inputs among them fail closed. The public key is
 * this owner's own derivation and needs the deployment's secret, without which it names no address.
 */
const OperatorInputsLive = Layer.mergeAll(
  CatalogCategoryConfirmationPortUnavailable,
  PublicKeyPortLive,
  SecureRandom.layerWebCrypto,
);

/**
 * The production binding of the builders: the sitemap and feed builders, bound by context tag into one `OutputBuilders`,
 * over inputs that all fail closed. The unavailable inputs need nothing, so they are built here once and handed to the
 * builders, and the builders themselves stay dependency-transparent (`OutputBuildersLive`). Every build therefore ends as
 * a `NotBuilt` for the missing owner, and production publishes nothing until an owner delivers.
 */
const OutputBuildersOverUnavailableInputs = Layer.mergeAll(OwnerPortsUnavailableLive, BuilderInputsLive).pipe(
  Layer.build,
  Effect.map(outputBuildersOver),
  Layer.effect(OutputBuilders),
);

export const ChannelPublicationPortsLive = Layer.mergeAll(
  OwnerPortsUnavailableLive,
  BuilderInputsLive,
  OperatorInputsLive,
  OutputBuildersOverUnavailableInputs,
);

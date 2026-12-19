import type { Effect } from 'effect';

import type { DisclosureOutcome } from '../ports/disclosure.ts';
import { readMemo } from '../ports/read-memo.ts';
import type { CatalogSourceAsk } from './catalog/source.ts';
import type { MarketDiscoveryAnswer, RegistryApplicationAnswer } from './clients.ts';

/*
 * The owner reads that one build, or one confirmation of a context, asks again for the same thing (#2244). Each is kept
 * only inside the scope `withReadScope` opens, never past what the owner states it holds, and never across builds,
 * Tenants or confirmations (`ports/read-memo.ts`).
 */

/** The Catalog's Unit facts of one Selection, which the minimum and the price of one offer both ask for. */
export const catalogQuantityMemo = readMemo<Effect.Success<ReturnType<CatalogSourceAsk>>>('catalog-quantity');
/** What Assortment discloses for one Product or Category in one commercial scope; a route in two languages is one question. */
export const disclosureMemo = readMemo<DisclosureOutcome>('disclosure');
/** The Markets that serve anyone in a Storefront and Channel, which every route of a sitemap asks for. */
export const marketDiscoveryMemo = readMemo<MarketDiscoveryAnswer>('market-discovery');
/** The Registry's statement of one application and Channel, which application, Channel and audience confirm together. */
export const registryApplicationMemo = readMemo<RegistryApplicationAnswer>('registry-application');

/** The effect with a fresh scope of every read that is kept for the length of one build or one confirmation. */
export const withReadScope = <Success, Failure, Requirements>(
  effect: Effect.Effect<Success, Failure, Requirements>,
): Effect.Effect<Success, Failure, Requirements> =>
  catalogQuantityMemo.scoped(disclosureMemo.scoped(marketDiscoveryMemo.scoped(registryApplicationMemo.scoped(effect))));

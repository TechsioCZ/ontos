import { Clock, Context, DateTime, Effect, Option, Predicate } from 'effect';

import { CatalogCategoriesPort } from '../feeds/categories.ts';
import { canonicalKey } from '../domain/identifiers.ts';
import { itemIdentityKey } from '../domain/items.ts';
import { CatalogOffersPort } from './catalog-offers.ts';
import { offerFactKey } from './offer-fact.ts';
import type { OwnerEvidence } from './outcomes.ts';

/*
 * The part of incremental processing that stands at the owner ports (#1739). A build asks the ports as always, and a
 * port that answers from the Catalog alone may answer from the previous pass instead. Only a usable or a
 * confirmed-absent answer is kept, together with the Catalog's own bound. What a build may take over is decided before
 * it starts (`refresh/incremental.ts`); without that decision every question goes to the owner.
 *
 * Every other port is always asked. Addresses included: an address answer also rests on the Content, Catalog, Market and
 * disclosure gates of its lookup, whose changes the address owner does not state. The set of items is never taken over:
 * every pass enumerates the owners' inventory, so an added or removed item needs no signal.
 */

export interface Kept<Outcome> {
  readonly outcome: Outcome;
  readonly validUntil: number | undefined;
}

export interface Shelf<Outcome> {
  readonly next: Map<string, Kept<Outcome>>;
  /** The answers of the previous pass that may still be taken over. */
  readonly previous: ReadonlyMap<string, Kept<Outcome>>;
}

type Success<Method> = Method extends (...input: never[]) => Effect.Effect<infer Outcome> ? Outcome : never;

export interface ReuseShelves {
  readonly categories: Shelf<Success<(typeof CatalogCategoriesPort.Service)['categoriesOf']>>;
  readonly description: Shelf<Success<(typeof CatalogOffersPort.Service)['describeSelection']>>;
}

export interface ReuseSession {
  readonly shelves: ReuseShelves;
  /** How many answers were taken over, for the check after the build. */
  readonly takenOver: { count: number };
}

/** The reuse of the build that is running; none asks every owner. */
export const PortReuse = Context.Reference<Option.Option<ReuseSession>>(
  '@app/channel-publication/ports/reuse/PortReuse',
  { defaultValue: () => Option.none() },
);

/** The most answers one shelf keeps; an item beyond it is asked again, never guessed. */
const SHELF_MAX = 500_000;

const boundOf = (outcome: { readonly _tag: string; readonly evidence?: OwnerEvidence }) =>
  outcome.evidence?.validUntil === undefined ? undefined : DateTime.toEpochMillis(outcome.evidence.validUntil);

const reusing = Effect.fn('Reuse.reusing')(function* reusing<
  Outcome extends { readonly _tag: string; readonly evidence?: OwnerEvidence },
>(shelfOf: (shelves: ReuseShelves) => Shelf<Outcome>, key: string, ask: Effect.Effect<Outcome>) {
  const session = yield* PortReuse;
  if (Option.isNone(session)) {
    return yield* ask;
  }
  const shelf = shelfOf(session.value.shelves);
  const kept = shelf.previous.get(key);
  const now = yield* Clock.currentTimeMillis;
  if (kept !== undefined && (kept.validUntil === undefined || kept.validUntil > now)) {
    shelf.next.set(key, kept);
    session.value.takenOver.count += 1;
    return kept.outcome;
  }
  const outcome = yield* ask;
  if ((Predicate.isTagged(outcome, 'Usable') || Predicate.isTagged(outcome, 'Absent')) && shelf.next.size < SHELF_MAX) {
    shelf.next.set(key, { outcome, validUntil: boundOf(outcome) });
  }
  return outcome;
});

type CatalogPorts = CatalogCategoriesPort | CatalogOffersPort;

/** The builders' services with the Catalog answers about one offer going through the reuse of the running build. */
export const withPortReuse = <Services>(
  services: Context.Context<CatalogPorts | Services>,
): Context.Context<CatalogPorts | Services> => {
  const catalog = Context.get(services, CatalogOffersPort);
  const categories = Context.get(services, CatalogCategoriesPort);
  return services.pipe(
    Context.add(CatalogOffersPort, {
      ...catalog,
      describeSelection: (selection, language) =>
        reusing(
          (shelves) => shelves.description,
          canonicalKey(
            itemIdentityKey({ _tag: 'OfferItem', selection }),
            selection.configurationRevisionId ?? '',
            language,
          ),
          catalog.describeSelection(selection, language),
        ),
    }),
    Context.add(CatalogCategoriesPort, {
      categoriesOf: (request) =>
        reusing((shelves) => shelves.categories, offerFactKey(request), categories.categoriesOf(request)),
    }),
  );
};

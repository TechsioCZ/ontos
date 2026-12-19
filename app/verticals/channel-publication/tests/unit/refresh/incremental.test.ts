import { Context, DateTime, Effect, Layer, Predicate } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import { feedOutputBuilder } from '../../../src/feeds/build.ts';
import { itemIdentityKey } from '../../../src/domain/items.ts';
import { CatalogCategoriesPort } from '../../../src/feeds/categories.ts';
import { CatalogOffersPort } from '../../../src/ports/catalog-offers.ts';
import { ChangeSignalsPort, ItemKeySchema } from '../../../src/ports/change-signals.ts';
import type { ChangeRead, ChangeSignal } from '../../../src/ports/change-signals.ts';
import { OpaqueCursorSchema } from '../../../src/ports/outcomes.ts';
import { PublicPricePort } from '../../../src/ports/public-price.ts';
import { withPortReuse } from '../../../src/ports/reuse.ts';
import { SiteScopesPort } from '../../../src/ports/site-scopes.ts';
import { IncrementalBaselines, incrementally } from '../../../src/refresh/incremental.ts';
import { FULL_RECONCILIATION_MS } from '../../../src/refresh/policy.ts';
import { invalidations } from '../domain/fixtures.ts';
import {
  buildRequestFor,
  contextOf,
  feedBuildLayer,
  feedConfigurationOf,
  ABSENT,
  offer,
  selectionOf,
  uuid,
} from '../../support/feed-world.fixture.ts';
import type { WorldOffer } from '../../support/feed-world.fixture.ts';
import { testEvidence } from '../../support/owner-ports.fixture.ts';

/*
 * #1739 incremental processing over a complete baseline, with the real feed builder over test owners (a D27-layer
 * proof). What an owner states changed is answered by a test port; the inventory is enumerated by every pass.
 */

const context = contextOf('HEUREKA');
const CATEGORIES = [uuid(50), uuid(51)].map((subjectKey, index) => ({
  kind: 'CATEGORY_MAPPING' as const,
  subjectKey,
  value: { appliesTo: 'DIRECT', recipientCategory: `Heureka.cz | Category ${String(index)}` },
}));
const directly = (index: number) => [{ categoryId: uuid(50 + index), kind: 'DIRECT' as const }];
const offerAt = (index: number): WorldOffer =>
  offer(selectionOf({ variantId: uuid(100 + index) }), { categories: directly(0) });
const offers = (count: number): readonly WorldOffer[] =>
  Array.from({ length: count }, (_unused, index) => offerAt(index));

type Statement = 'down' | 'lost' | 'same' | 'whole' | { readonly items: readonly string[] };

interface Pass {
  readonly boundedDescriptions?: boolean;
  readonly catalog?: Statement;
  /** What the Catalog states when it is asked a second time, after the build. */
  readonly catalogAfter?: Statement;
  readonly invalidation?: number;
  readonly offers?: readonly WorldOffer[];
}

const signalsPort = (pass: Pass) => {
  const asked = new Map<string, number>();
  return ChangeSignalsPort.of({
    changesSince: (read: ChangeRead, position) =>
      Effect.sync(() => {
        const times = (asked.get(read.owner) ?? 0) + 1;
        asked.set(read.owner, times);
        // Only the Catalog is asked what changed: no other answer is ever taken over.
        expect(read.owner).toBe('CATALOG');
        const statement = times > 1 ? (pass.catalogAfter ?? 'same') : (pass.catalog ?? 'same');
        const resume = OpaqueCursorSchema.make(`${read.owner}-position`);
        const evidence = testEvidence(read.owner);
        if (statement === 'down') {
          return { _tag: 'Unverifiable' as const, reason: 'OWNER_UNAVAILABLE' as const };
        }
        if (statement === 'lost' && position !== undefined) {
          return { _tag: 'SignalPositionLost' as const, evidence };
        }
        const signal = (scope: ChangeSignal['scope']): ChangeSignal => ({
          observedAt: evidence.observedAt,
          owner: read.owner,
          position: resume,
          scope,
        });
        let signals: ChangeSignal[] = [];
        if (statement === 'whole') {
          signals = [signal({ _tag: 'ChangedApplication', application: read.application })];
        } else if (Predicate.hasProperty(statement, 'items')) {
          signals = statement.items.map((item) => signal({ _tag: 'ChangedItem', itemKey: ItemKeySchema.make(item) }));
        }
        return { _tag: 'Usable' as const, evidence, value: { resume, signals } };
      }),
  });
};

/** One pass over the target: what it built and how often each owner was asked. */
const runPass = Effect.fnUntraced(function* runOne(pass: Pass = {}) {
  const calls = { address: 0, category: 0, description: 0, price: 0 };
  const listed = pass.offers ?? offers(3);
  const configuration = yield* feedConfigurationOf(context.output, CATEGORIES);
  const services = yield* Layer.build(feedBuildLayer(listed, configuration));
  const catalog = Context.get(services, CatalogOffersPort);
  const addresses = Context.get(services, SiteScopesPort);
  const categories = Context.get(services, CatalogCategoriesPort);
  const prices = Context.get(services, PublicPricePort);
  const counted = services.pipe(
    Context.add(CatalogOffersPort, {
      ...catalog,
      describeSelection: (selection, language) =>
        Effect.suspend(() => {
          calls.description += 1;
          return catalog.describeSelection(selection, language);
        }).pipe(
          Effect.flatMap((outcome) =>
            pass.boundedDescriptions === true && Predicate.isTagged(outcome, 'Usable')
              ? DateTime.now.pipe(
                  Effect.map((now) => ({
                    ...outcome,
                    evidence: { ...outcome.evidence, validUntil: DateTime.add(now, { hours: 1 }) },
                  })),
                )
              : Effect.succeed(outcome),
          ),
        ),
    }),
    Context.add(CatalogCategoriesPort, {
      categoriesOf: (request) =>
        Effect.suspend(() => {
          calls.category += 1;
          return categories.categoriesOf(request);
        }),
    }),
    Context.add(SiteScopesPort, {
      ...addresses,
      offerAddress: (request, language) =>
        Effect.suspend(() => {
          calls.address += 1;
          return addresses.offerAddress(request, language);
        }),
    }),
    Context.add(PublicPricePort, {
      publicPrice: (request) =>
        Effect.suspend(() => {
          calls.price += 1;
          return prices.publicPrice(request);
        }),
    }),
  );
  const request = {
    ...buildRequestFor(context),
    invalidationSequenceSeen: invalidations(pass.invalidation ?? 0),
  };
  const outcome = yield* incrementally(request, feedOutputBuilder(withPortReuse(counted)).build(request)).pipe(
    Effect.provideService(ChangeSignalsPort, signalsPort(pass)),
  );
  if (!Predicate.isTagged(outcome, 'Built')) {
    return { calls, document: outcome.code, items: 0 };
  }
  return { calls, document: new TextDecoder().decode(outcome.artifacts[0].bytes), items: outcome.itemCount };
});

const overBaseline = <Value, Failure, Requirements>(run: Effect.Effect<Value, Failure, Requirements>) =>
  run.pipe(Effect.provideService(IncrementalBaselines, new Map()), Effect.scoped);

describe('Incremental refresh over a complete baseline (#1739)', () => {
  it.effect('takes over only what its owners attest unchanged and still writes the whole document', () =>
    Effect.gen(function* incremental() {
      const first = yield* runPass();
      const second = yield* runPass();
      expect(first.calls).toEqual({ address: 3, category: 3, description: 3, price: 3 });
      // Pricing states no change coverage, so every price is asked again.
      expect(second.calls).toEqual({ address: 3, category: 0, description: 0, price: 3 });
      expect(second.items).toBe(3);
      expect(second.document).toBe(first.document);
    }).pipe(overBaseline),
  );

  it.effect('reads the changed price into an otherwise taken over offer', () =>
    Effect.gen(function* price() {
      const before = offers(3);
      yield* runPass({ offers: before });
      const second = yield* runPass({ offers: [{ ...offerAt(0), price: '987.00' }, ...before.slice(1)] });
      expect(second.calls.description).toBe(0);
      expect(second.document).toContain('987');
    }).pipe(overBaseline),
  );

  it.effect('maps the category again when the Catalog hierarchy changes without a Product edit', () =>
    Effect.gen(function* hierarchy() {
      yield* runPass();
      const moved = offers(3).map((listed) => ({ ...listed, categories: directly(1) }));
      const second = yield* runPass({ catalog: 'whole', offers: moved });
      expect(second.calls.category).toBe(3);
      expect(second.document).toContain('Category 1');
      expect(second.document).not.toContain('Category 0');
    }).pipe(overBaseline),
  );

  it.effect('enumerates the inventory every pass, so a new and a removed offer need no signal', () =>
    Effect.gen(function* inventory() {
      yield* runPass();
      const added = yield* runPass({ offers: offers(4) });
      expect([added.items, added.calls.description, added.calls.category]).toEqual([4, 1, 1]);
      const removed = yield* runPass({ offers: offers(2) });
      expect([removed.items, removed.calls.description]).toEqual([2, 0]);
    }).pipe(overBaseline),
  );

  it.effect('asks again for every Catalog answer on any change the Catalog states', () =>
    Effect.gen(function* changes() {
      yield* runPass();
      // A hierarchy change without a Product edit is such a change: every mapping is asked for again.
      expect((yield* runPass({ catalog: 'whole' })).calls).toEqual({
        address: 3,
        category: 3,
        description: 3,
        price: 3,
      });
      const item = itemIdentityKey({ _tag: 'OfferItem', selection: offerAt(0).selection });
      expect((yield* runPass({ catalog: { items: [item] } })).calls.description).toBe(3);
    }).pipe(overBaseline),
  );

  it.effect('writes the new address of a moved offer although no owner names the move', () =>
    Effect.gen(function* moved() {
      yield* runPass();
      const [first, ...others] = offers(3);
      const second = yield* runPass({ offers: [{ ...offerAt(0), address: 'https://obchod.cz/p/moved' }, ...others] });
      expect(second.calls).toEqual({ address: 3, category: 0, description: 0, price: 3 });
      expect(second.document).toContain('https://obchod.cz/p/moved');
      expect(second.document).not.toContain(`https://obchod.cz/p/${String(first?.selection.variantId)}<`);
    }).pipe(overBaseline),
  );

  it.effect('follows the gates behind an address, in both directions, without any address statement', () =>
    Effect.gen(function* gates() {
      // A Content, Market or disclosure gate of the lookup closes and opens; the address owner states nothing.
      const [, ...others] = offers(3);
      const closed: Pass = { offers: [{ ...offerAt(0), address: ABSENT }, ...others] };
      expect((yield* runPass(closed)).items).toBe(2);
      expect((yield* runPass()).items).toBe(3);
      expect((yield* runPass(closed)).items).toBe(2);
    }).pipe(overBaseline),
  );

  for (const [name, pass] of [
    ['the Catalog does not answer what changed', { catalog: 'down' }],
    ['the change position is lost', { catalog: 'lost' }],
    ['an invalidation was recorded', { invalidation: 1 }],
  ] as const) {
    it.effect(`runs a full pass when ${name}`, () =>
      Effect.gen(function* full() {
        yield* runPass();
        expect((yield* runPass(pass)).calls).toEqual({ address: 3, category: 3, description: 3, price: 3 });
      }).pipe(overBaseline),
    );
  }

  it.effect('discards what it took over when its owner changed while the build ran', () =>
    Effect.gen(function* during() {
      yield* runPass();
      expect((yield* runPass({ catalogAfter: 'whole' })).calls).toEqual({
        address: 6,
        category: 3,
        description: 3,
        price: 6,
      });
    }).pipe(overBaseline),
  );

  it.effect('never carries an answer past the bound its owner stated', () =>
    Effect.gen(function* bounded() {
      yield* runPass({ boundedDescriptions: true });
      expect((yield* runPass()).calls.description).toBe(0);
      yield* TestClock.adjust('2 hours');
      expect((yield* runPass()).calls).toEqual({ address: 3, category: 0, description: 3, price: 3 });
    }).pipe(overBaseline),
  );

  it.effect('asks every owner again once the full reconciliation is due, so a lost signal is caught', () =>
    Effect.gen(function* reconciliation() {
      yield* runPass();
      yield* TestClock.adjust(FULL_RECONCILIATION_MS / 2);
      expect((yield* runPass()).calls.description).toBe(0);
      yield* TestClock.adjust(FULL_RECONCILIATION_MS / 2);
      expect((yield* runPass()).calls).toEqual({ address: 3, category: 3, description: 3, price: 3 });
    }).pipe(overBaseline),
  );

  it.effect('keeps no baseline of a pass that produced no document', () =>
    Effect.gen(function* failed() {
      yield* runPass();
      expect((yield* runPass({ offers: [] })).items).toBe(0);
      expect((yield* runPass()).calls).toEqual({ address: 3, category: 3, description: 3, price: 3 });
    }).pipe(overBaseline),
  );
});

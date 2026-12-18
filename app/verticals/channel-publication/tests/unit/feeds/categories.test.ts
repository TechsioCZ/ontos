import { Effect, Layer, Result } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { sellingScopeOf } from '../../../src/domain/context.ts';
import {
  CatalogCategoriesPort,
  isWellFormedRecipientCategory,
  readOfferCategories,
} from '../../../src/feeds/categories.ts';
import { assembleFeedConfiguration } from '../../../src/feeds/configuration.ts';
import type { ConfigurationEntryRow } from '../../../src/feeds/configuration.ts';
import { offerIdentityKey } from '../../../src/offers/external-id.ts';
import {
  OUTAGE,
  categoryListEntryOf,
  contextOf,
  digestLayer,
  documentOf,
  feedConfigurationOf,
  offer,
  outcomeLabel,
  registrationOf,
  runFeed,
  selectionOf,
  uuid,
  worldCategories,
} from '../../support/feed-world.fixture.ts';
import type { WorldOffer } from '../../support/feed-world.fixture.ts';
import { childrenNamed, firstFeedItem, textOf } from '../../support/xml-wellformed.ts';

/*
 * #1732: Tenant category mapping and the explicit per-offer exception. The Catalog categories are test-only answers of a
 * D27-owned port; no recipient taxonomy is bundled, so a category is checked for its form and against the list the
 * operator supplied.
 */

const selection = selectionOf();
const identityKey = offerIdentityKey(selection);
const mapping = (
  categoryId: string,
  recipientCategory: string,
  appliesTo: 'DIRECT' | 'DIRECT_AND_INHERITED' = 'DIRECT',
): ConfigurationEntryRow => ({
  kind: 'CATEGORY_MAPPING',
  subjectKey: categoryId,
  value: { appliesTo, recipientCategory },
});
const override = (key: string, recipientCategory: string): ConfigurationEntryRow => ({
  kind: 'OFFER_OVERRIDE',
  subjectKey: key,
  value: { recipientCategory },
});

const HEUREKA_A = 'Heureka.cz | Elektronika | Telefony';
const HEUREKA_B = 'Heureka.cz | Dům a zahrada';

const read = (
  output: 'GOOGLE_MERCHANT' | 'HEUREKA' | 'ZBOZI',
  entries: readonly ConfigurationEntryRow[],
  categories: NonNullable<WorldOffer['categories']>,
) =>
  Effect.gen(function* readCategories() {
    const configuration = yield* feedConfigurationOf(output, entries).pipe(Effect.orDie);
    return yield* readOfferCategories(
      { scope: sellingScopeOf(contextOf(output)), selection },
      identityKey,
      output,
      configuration,
    );
  }).pipe(Effect.provide(Layer.mergeAll(worldCategories([offer(selection, { categories })]), digestLayer)));

describe('Category of an offer (#1732)', () => {
  it.effect('uses the mapping of a directly assigned Catalog category', () =>
    Effect.gen(function* direct() {
      const result = yield* read('HEUREKA', [mapping(uuid(50), HEUREKA_A)], [{ categoryId: uuid(50), kind: 'DIRECT' }]);
      expect(result.categories).toEqual([HEUREKA_A]);
      expect(result.evidence).toHaveLength(1);
    }),
  );

  it.effect('applies a mapping to an inherited category only when the Tenant said so', () =>
    Effect.gen(function* inherited() {
      const assigned = [{ categoryId: uuid(50), kind: 'INHERITED' as const }];
      expect((yield* read('HEUREKA', [mapping(uuid(50), HEUREKA_A, 'DIRECT')], assigned)).categories).toEqual([]);
      expect(
        (yield* read('HEUREKA', [mapping(uuid(50), HEUREKA_A, 'DIRECT_AND_INHERITED')], assigned)).categories,
      ).toEqual([HEUREKA_A]);
    }),
  );

  it.effect('lets the explicit exception beat any mapping and never reads the Catalog for it', () =>
    Effect.gen(function* exception() {
      let asked = 0;
      const counting = Layer.succeed(CatalogCategoriesPort, {
        categoriesOf: () => {
          asked += 1;
          return Effect.succeed({ _tag: 'Unverifiable', reason: 'OWNER_UNAVAILABLE' } as const);
        },
      });
      const configuration = yield* feedConfigurationOf('HEUREKA', [
        mapping(uuid(50), HEUREKA_A),
        override(identityKey, HEUREKA_B),
      ]);
      const result = yield* readOfferCategories(
        { scope: sellingScopeOf(contextOf('HEUREKA')), selection },
        identityKey,
        'HEUREKA',
        configuration,
      ).pipe(Effect.provide(Layer.mergeAll(counting, digestLayer)));
      expect(result.categories).toEqual([HEUREKA_B]);
      expect(asked).toBe(0);
    }),
  );

  it.effect('chooses no category when mappings disagree beyond what the recipient accepts, and never the first', () =>
    Effect.gen(function* conflict() {
      const assigned = [
        { categoryId: uuid(50), kind: 'DIRECT' as const },
        { categoryId: uuid(51), kind: 'DIRECT' as const },
      ];
      const entries = [mapping(uuid(50), HEUREKA_A), mapping(uuid(51), HEUREKA_B)];
      const heureka = yield* read('HEUREKA', entries, assigned);
      expect(heureka.categories).toEqual([]);
      expect(heureka.notes[0]?.field).toBe('category');
      // The exception resolves the same conflict explicitly.
      const resolved = yield* read('HEUREKA', [...entries, override(identityKey, HEUREKA_A)], assigned);
      expect(resolved.categories).toEqual([HEUREKA_A]);
      // Zbozi accepts several categories, so the same two mappings are no conflict there.
      const zbozi = yield* read('ZBOZI', entries, assigned);
      expect(zbozi.categories).toHaveLength(2);
    }),
  );

  it.effect('publishes no category that there is no supplied list to check against, or that the list lacks', () =>
    Effect.gen(function* unlisted() {
      const assigned = [{ categoryId: uuid(50), kind: 'DIRECT' as const }];
      const elsewhere = categoryListEntryOf([HEUREKA_B]);
      for (const entries of [[mapping(uuid(50), HEUREKA_A)], [override(identityKey, HEUREKA_A)]]) {
        const lacking = yield* read('HEUREKA', [...entries, elsewhere], assigned);
        expect(lacking.categories).toEqual([]);
        expect(lacking.notes[0]?.reason).toContain('not in the supplied recipient category list');
        const unsupplied = yield* assembleFeedConfiguration(registrationOf('HEUREKA'), entries);
        const without = yield* readOfferCategories(
          { scope: sellingScopeOf(contextOf('HEUREKA')), selection },
          identityKey,
          'HEUREKA',
          unsupplied,
        ).pipe(
          Effect.provide(Layer.mergeAll(worldCategories([offer(selection, { categories: assigned })]), digestLayer)),
        );
        expect(without.categories).toEqual([]);
        expect(without.notes[0]?.reason).toContain('no recipient category list is supplied');
      }
    }),
  );

  it.effect('reads nothing from the Catalog when the Tenant mapped nothing', () =>
    Effect.gen(function* nothing() {
      const configuration = yield* feedConfigurationOf('HEUREKA');
      const result = yield* readOfferCategories(
        { scope: sellingScopeOf(contextOf('HEUREKA')), selection },
        identityKey,
        'HEUREKA',
        configuration,
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(CatalogCategoriesPort, { categoriesOf: () => Effect.die('must not be asked') }),
            digestLayer,
          ),
        ),
      );
      expect(result).toEqual({ categories: [], evidence: [], notes: [] });
    }),
  );

  it.effect('stops the output when the Catalog categories are unverifiable although the Tenant mapped some', () =>
    Effect.gen(function* outage() {
      const result = yield* Effect.result(read('HEUREKA', [mapping(uuid(50), HEUREKA_A)], OUTAGE));
      expect(Result.isFailure(result)).toBe(true);
      expect(Result.isFailure(result) ? result.failure.reason : '').toBe('MANDATORY_FACT_UNVERIFIABLE');
      expect(outcomeLabel(result)).toBe('STOPPED MANDATORY_FACT_UNVERIFIABLE');
    }),
  );

  it('checks only the form of a recipient category and records that existence is not checked', () => {
    expect(isWellFormedRecipientCategory('HEUREKA', HEUREKA_A)).toBe(true);
    expect(isWellFormedRecipientCategory('HEUREKA', 'Telefony')).toBe(false);
    expect(isWellFormedRecipientCategory('GOOGLE_MERCHANT', '267')).toBe(true);
    expect(isWellFormedRecipientCategory('GOOGLE_MERCHANT', 'Electronics > Phones')).toBe(true);
    // The full path of a top-level category is its name alone; whether the taxonomy has it is not checked.
    expect(isWellFormedRecipientCategory('GOOGLE_MERCHANT', 'Electronics')).toBe(true);
    for (const malformed of ['222 - Electronics', 'Electronics>Phones', 'Electronics > ', 'Telefony | Mobily', ' ']) {
      expect([malformed, isWellFormedRecipientCategory('GOOGLE_MERCHANT', malformed)]).toEqual([malformed, false]);
    }
    expect(isWellFormedRecipientCategory('ZBOZI', `Zboží | ${'x'.repeat(500)}`)).toBe(false);
    expect(isWellFormedRecipientCategory('ZBOZI', '')).toBe(false);
  });
});

describe('Category in the generated documents (#1732)', () => {
  it.effect('writes the Tenant category once for Heureka and up to ten for Zbozi', () =>
    Effect.gen(function* documents() {
      const assigned = [
        { categoryId: uuid(50), kind: 'DIRECT' as const },
        { categoryId: uuid(51), kind: 'DIRECT' as const },
      ];
      const entries = [mapping(uuid(50), HEUREKA_A), mapping(uuid(51), HEUREKA_B)];
      const world = [offer(selection, { categories: assigned })];
      const zbozi = documentOf(yield* runFeed(contextOf('ZBOZI'), world, { entries }));
      expect(childrenNamed(firstFeedItem(zbozi), 'CATEGORYTEXT')).toHaveLength(2);
      const heureka = documentOf(
        yield* runFeed(contextOf('HEUREKA'), world, { entries: [...entries, override(identityKey, HEUREKA_B)] }),
      );
      expect(textOf(firstFeedItem(heureka), 'CATEGORYTEXT')).toBe(HEUREKA_B);
    }),
  );
});

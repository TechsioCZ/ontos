import { Effect, Layer, Result } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { sellingScopeOf } from '../../../src/domain/context.ts';
import { LanguageTagSchema, PublicHttpsUrlSchema } from '../../../src/domain/identifiers.ts';
import { hasValidGtinCheckDigit, readDescriptiveFacts } from '../../../src/offers/descriptive.ts';
import type { DescriptiveNeeds } from '../../../src/offers/descriptive.ts';
import { CatalogOffersPort } from '../../../src/ports/catalog-offers.ts';
import { PublicMediaPort } from '../../../src/ports/public-media.ts';
import { testEvidence } from '../../support/owner-ports.fixture.ts';
import {
  ABSENT,
  OUTAGE,
  configurationOf,
  contextOf,
  digestLayer,
  feedWorld,
  offer,
  outcomeLabel,
  selectionOf,
  uuid,
} from '../../support/feed-world.fixture.ts';
import type { WorldOffer } from '../../support/feed-world.fixture.ts';

/*
 * #1730: owner-sourced descriptive facts. Test-only owner answers; a D27-layer proof, not an integrated PASS.
 */

const context = contextOf('HEUREKA');
const language = LanguageTagSchema.make('cs');
const needs = { descriptionRequired: false, imageRequired: false };

const read = (world: WorldOffer, strictNeeds: DescriptiveNeeds = needs, extra: Layer.Layer<never> = Layer.empty) => {
  const request = { scope: sellingScopeOf(context), selection: world.selection };
  return readDescriptiveFacts(request, language, strictNeeds).pipe(
    Effect.provide(Layer.mergeAll(feedWorld([world]), extra, digestLayer)),
    Effect.result,
  );
};

describe('GTIN check digits', () => {
  it('accepts GS1 codes of valid length with a valid check digit and nothing else', () => {
    // GTIN-13, GTIN-8 and GTIN-12.
    expect(hasValidGtinCheckDigit('4006381333931')).toBe(true);
    expect(hasValidGtinCheckDigit('73513537')).toBe(true);
    expect(hasValidGtinCheckDigit('036000291452')).toBe(true);
    expect(hasValidGtinCheckDigit('4006381333932')).toBe(false);
    // A length of 9 is no GTIN.
    expect(hasValidGtinCheckDigit('123456789')).toBe(false);
    expect(hasValidGtinCheckDigit('40063813339a1')).toBe(false);
  });
});

describe('Descriptive facts of one exact offer (#1730)', () => {
  it.effect(
    'takes name, description, brand, a valid GTIN and the public image from their owners, and the SKU is none of them',
    () =>
      Effect.gen(function* described() {
        const { facts } = Result.getOrThrow(
          yield* read(
            offer(selectionOf(), {
              description: {
                brandName: 'Acme',
                description: 'Text',
                gtin: '4006381333931',
                name: 'Thing',
                sku: 'SKU-1',
              },
            }),
          ),
        );
        expect(facts).toEqual({
          brand: 'Acme',
          description: 'Text',
          gtin: '4006381333931',
          imageUrl: `https://cdn.obchod.cz/i/${uuid(11)}.jpg`,
          name: 'Thing',
          sku: 'SKU-1',
        });
      }),
  );

  it.effect('publishes no GTIN the owner did not state and none with a broken check digit', () =>
    Effect.gen(function* gtin() {
      const none = Result.getOrThrow(yield* read(offer(selectionOf(), { description: { name: 'Thing' } })));
      expect(none.facts.gtin).toBeUndefined();
      expect(none.notes).toEqual([]);
      const broken = Result.getOrThrow(
        yield* read(offer(selectionOf(), { description: { gtin: '4006381333932', name: 'Thing' } })),
      );
      expect(broken.facts.gtin).toBeUndefined();
      expect(broken.notes.map(({ field }) => field)).toEqual(['gtin']);
    }),
  );

  it.effect('withholds an offer without a description only where the format requires one, and invents none', () =>
    Effect.gen(function* missing() {
      const world = offer(selectionOf(), { description: { name: 'Thing' } });
      expect(Result.getOrThrow(yield* read(world)).facts.description).toBeUndefined();
      const required = yield* read(world, { descriptionRequired: true, imageRequired: false });
      expect(outcomeLabel(required)).toBe('WITHHELD FORMAT_REFUSED:REQUIRED_FIELD_MISSING');
    }),
  );

  it.effect(
    'uses a placeholder for no missing image: a required image makes the offer ineligible, an optional one is left out',
    () =>
      Effect.gen(function* image() {
        const world = offer(selectionOf(), { image: ABSENT });
        const optional = Result.getOrThrow(yield* read(world));
        expect(optional.facts.imageUrl).toBeUndefined();
        expect(optional.notes.map(({ field }) => field)).toEqual(['image']);
        const required = yield* read(world, { descriptionRequired: false, imageRequired: true });
        expect(outcomeLabel(required)).toBe('WITHHELD OWNER_ABSENT:IMAGE');
      }),
  );

  it.effect("never offers the Product's illustration where the format makes the image show the Variant", () =>
    Effect.gen(function* illustrative() {
      const world = offer(selectionOf(), {
        description: { mediaRepresentation: 'ILLUSTRATIVE_PRODUCT', name: 'Thing' },
      });
      const tolerated = Result.getOrThrow(yield* read(world, { descriptionRequired: false, imageRequired: true }));
      expect(tolerated.facts.imageUrl).toBeDefined();
      expect(tolerated.notes.map(({ field }) => field)).toEqual(['image']);
      const exact = yield* read(world, { descriptionRequired: false, exactImageRequired: true, imageRequired: true });
      expect(outcomeLabel(exact)).toBe('WITHHELD FORMAT_REFUSED:REQUIRED_FIELD_MISSING');
    }),
  );

  it.effect(
    'stops on an unverifiable image and on a description that is unverifiable, never treating it as absent',
    () =>
      Effect.gen(function* outages() {
        const patches: readonly Partial<WorldOffer>[] = [{ image: OUTAGE }, { description: OUTAGE }];
        for (const patch of patches) {
          expect(outcomeLabel(yield* read(offer(selectionOf(), patch)))).toBe('STOPPED MANDATORY_FACT_UNVERIFIABLE');
        }
      }),
  );

  it.effect('stops when the Catalog describes another Selection than the one asked', () =>
    Effect.gen(function* conflict() {
      const asked = offer(selectionOf());
      const other = selectionOf({ variantId: uuid(12) });
      const request = { scope: sellingScopeOf(context), selection: asked.selection };
      const wrongCatalog = Layer.succeed(CatalogOffersPort, {
        describeSelection: () =>
          Effect.succeed({
            _tag: 'Usable',
            evidence: testEvidence('CATALOG'),
            value: { language, name: 'Another thing', selection: other },
          } as const),
        sellableSelections: () => Effect.succeed({ _tag: 'Unverifiable', reason: 'OWNER_UNAVAILABLE' } as const),
      });
      const result = yield* readDescriptiveFacts(request, language, needs).pipe(
        Effect.provide(Layer.mergeAll(feedWorld([asked]), wrongCatalog, digestLayer)),
        Effect.result,
      );
      expect(outcomeLabel(result)).toBe('STOPPED MANDATORY_FACT_UNVERIFIABLE');
    }),
  );

  it.effect('withholds the one offer the Catalog describes in another language than the target (#1730)', () =>
    Effect.gen(function* wrongLanguage() {
      const asked = offer(selectionOf());
      const request = { scope: sellingScopeOf(context), selection: asked.selection };
      const describedAs = (echo: typeof language) =>
        Layer.succeed(CatalogOffersPort, {
          describeSelection: () =>
            Effect.succeed({
              _tag: 'Usable',
              evidence: testEvidence('CATALOG'),
              value: { language: echo, name: 'Konvice', selection: asked.selection },
            } as const),
          sellableSelections: () => Effect.succeed({ _tag: 'Unverifiable', reason: 'OWNER_UNAVAILABLE' } as const),
        });
      const other = LanguageTagSchema.make('de');
      const refused = yield* readDescriptiveFacts(request, language, needs).pipe(
        Effect.provide(Layer.mergeAll(feedWorld([asked]), describedAs(other), digestLayer)),
        Effect.result,
      );
      // Not an outage: the Catalog answered, in the wrong language, so this offer has no usable text and no other is stopped.
      expect(outcomeLabel(refused)).toBe('WITHHELD DESCRIPTION_LANGUAGE_MISMATCH');
      const accepted = yield* readDescriptiveFacts(request, language, needs).pipe(
        Effect.provide(Layer.mergeAll(feedWorld([asked]), describedAs(language), digestLayer)),
      );
      expect(accepted.facts.name).toBe('Konvice');
    }),
  );

  it.effect('gives each Variant its own image from the owner; a set is never merged or substituted by D27', () =>
    Effect.gen(function* media() {
      const first = offer(selectionOf({ variantId: uuid(11) }), { image: 'https://cdn.obchod.cz/i/black.jpg' });
      const second = offer(selectionOf({ variantId: uuid(12) }), { image: 'https://cdn.obchod.cz/i/white.jpg' });
      const results = yield* Effect.forEach([first, second], (world) => read(world), { concurrency: 2 });
      expect(results.map((item) => Result.getOrThrow(item).facts.imageUrl)).toEqual([
        'https://cdn.obchod.cz/i/black.jpg',
        'https://cdn.obchod.cz/i/white.jpg',
      ]);
    }),
  );

  it.effect(
    'stops on an image answered for another request, so a protected image is never published for this offer',
    () =>
      Effect.gen(function* echo() {
        const world = offer(selectionOf());
        const request = { scope: sellingScopeOf(context), selection: world.selection };
        const wrong = Layer.succeed(PublicMediaPort, {
          publicImage: () =>
            Effect.succeed({
              _tag: 'Usable',
              evidence: testEvidence('CORE_MEDIA'),
              value: {
                answeredFor: { ...request, selection: selectionOf({ variantId: uuid(12) }) },
                fact: { url: PublicHttpsUrlSchema.make('https://cdn.obchod.cz/i/other.jpg') },
              },
            } as const),
        });
        const result = yield* readDescriptiveFacts(request, language, needs).pipe(
          Effect.provide(Layer.mergeAll(feedWorld([world]), wrong, digestLayer)),
          Effect.result,
        );
        expect(outcomeLabel(result)).toBe('STOPPED MANDATORY_FACT_UNVERIFIABLE');
      }),
  );

  it.effect('takes the application’s approved description in place of the Catalog’s, and no fact from it', () =>
    Effect.gen(function* approved() {
      const catalog = { brandName: 'Acme', description: 'Width 80 cm.', gtin: '4006381333931', name: 'Desk' };
      // Two text-port answers for one Variant. The two Storefront requests are checked in content-ports.test.ts.
      for (const approvedText of ['Wording of the first shop.', 'Wording of the second shop.']) {
        const world = offer(selectionOf(), { approvedText, description: catalog });
        const { facts } = Result.getOrThrow(yield* read(world, { descriptionRequired: true, imageRequired: false }));
        expect(facts).toMatchObject({
          brand: 'Acme',
          description: approvedText,
          gtin: '4006381333931',
          name: 'Desk',
        });
      }
      const none = Result.getOrThrow(yield* read(offer(selectionOf(), { description: catalog })));
      expect(none.facts.description).toBe('Width 80 cm.');
    }),
  );

  it.effect(
    'takes no Variant wording for a pack, a set or a configuration, and stops where the approval cannot be read',
    () =>
      Effect.gen(function* narrow() {
        for (const composed of [
          { packageOptionRevisionId: uuid(40) },
          { setCompositionRevisionId: uuid(41) },
          configurationOf(42),
        ]) {
          const world = offer(selectionOf(composed), {
            approvedText: 'About one piece.',
            description: { description: 'About the whole.', name: 'Composed' },
          });
          expect(Result.getOrThrow(yield* read(world)).facts.description).toBe('About the whole.');
        }
        const down = yield* read(offer(selectionOf(), { approvedText: OUTAGE }));
        expect(outcomeLabel(down)).toBe('STOPPED MANDATORY_FACT_UNVERIFIABLE');
      }),
  );
});

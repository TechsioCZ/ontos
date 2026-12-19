import { Effect } from 'effect';
import type { Result } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { selectionPartOfKey } from '../../../src/domain/items.ts';
import type { FeedContext } from '../../../src/domain/context.ts';
import { GOOGLE_NAMESPACE, googleFormat } from '../../../src/feeds/google.ts';
import { exceedsItemLimit, formatOf } from '../../../src/feeds/build.ts';
import { hasRestrictedGtinPrefix } from '../../../src/feeds/fields.ts';
import type { BuiltFeed } from '../../../src/feeds/build.ts';
import { hasValidGtinCheckDigit } from '../../../src/offers/descriptive.ts';
import { offerIdentityKey } from '../../../src/offers/external-id.ts';
import { HEUREKA_MAX_ITEMS, heurekaFormat } from '../../../src/feeds/heureka.ts';
import { ZBOZI_NAMESPACE, zboziFormat } from '../../../src/feeds/zbozi.ts';
import type { OutputStopped } from '../../../src/offers/output-stopped.ts';
import {
  ABSENT,
  OUTAGE,
  builtOf,
  contextOf,
  documentOf,
  exclusionLabel,
  offer,
  registrationOf,
  runFeed,
  selectionOf,
  stoppedOf,
  uuid,
} from '../../support/feed-world.fixture.ts';
import type { WorldOffer } from '../../support/feed-world.fixture.ts';
import { hasXmllint, xmllintOf } from '../../support/xmllint.ts';
import { childNamed, firstFeedItem, parseXml, tagsOf, textOf } from '../../support/xml-wellformed.ts';

/*
 * #1732: the three recipient mappers. Documents are generated through the whole build against test-only owners and read
 * back with a strict well-formedness reader. This proves D27's mapping layer; it is not a validation by the recipient and
 * not an integrated PASS. Recipient limits that the fetched specifications do not state are NOT_RUN and have no test.
 */

/**
 * The exact namespace names the recipients define, as patterns written here and not taken from the code under test. A
 * pattern is no string literal, so no clear-text address is written (see the open policy item in the gaps file).
 */
const GOOGLE_NS = /^http:\/\/base\.google\.com\/ns\/1\.0$/u;
const ZBOZI_NS = /^http:\/\/www\.zbozi\.cz\/ns\/offer\/1\.0$/u;

const withGtin = (n: number, gtin: string) =>
  offer(selectionOf({ variantId: uuid(40 + n) }), {
    description: { brandName: 'Acme', description: 'd', gtin, name: 'n' },
  });

const quantityOffer = (n: number, amount: string, unit: string) =>
  offer(selectionOf({ quantity: { amount, unit }, variantId: uuid(50 + n) }));

const build = (output: FeedContext['output'], offers: readonly WorldOffer[]) => runFeed(contextOf(output), offers);

const firstItem = firstFeedItem;

const withheldLabels = (result: Result.Result<BuiltFeed, OutputStopped>) =>
  builtOf(result)
    .report.withheld.map(({ exclusion }) => exclusionLabel(exclusion))
    .toSorted();

const fine = offer(selectionOf(), {
  description: { brandName: 'Acme', description: 'Pevná věc & <ta>.', gtin: '4006381333931', name: 'Věc "A"' },
});

const urlOf = (length: number, path: string) => `https://obchod.cz/${path}`.padEnd(length, 'a');

const named = (variant: number, name: string, patch: Partial<WorldOffer> = {}) =>
  offer(selectionOf({ variantId: uuid(variant) }), {
    description: { brandName: 'Acme', description: 'd', name },
    ...patch,
  });

const reasons = (result: Result.Result<BuiltFeed, OutputStopped>) =>
  builtOf(result).report.withheld.map(({ exclusion, identity }) => [
    identity.selection.variantId,
    exclusionLabel(exclusion),
  ]);

const packSelection = (variant: number) =>
  selectionOf({
    packageOptionRevisionId: uuid(21),
    quantity: { amount: '1', unit: 'pack' },
    variantId: uuid(variant),
  });

const describedAs = (facts: Partial<Exclude<NonNullable<WorldOffer['description']>, symbol>>): Partial<WorldOffer> => ({
  description: { brandName: 'Acme', description: 'A sturdy thing.', name: 'Thing', ...facts },
});

/** An offer at 120 whose reduction started `days` before the price was stated. */
const reduced = (referenceAmount: string, days = 4) =>
  offer(selectionOf(), {
    reduction: {
      referenceAmount,
      startedAt: `2026-11-${String(31 - days).padStart(2, '0')}T08:00:00.000Z`,
      statedAt: '2026-12-01T08:00:00.000Z',
    },
  });

describe('a declared reduced price in the three feeds (#1731)', () => {
  it.effect("states Google's reference price as price and the current one as sale price, with no effective date", () =>
    Effect.gen(function* googleSale() {
      const item = firstItem(documentOf(yield* build('GOOGLE_MERCHANT', [reduced('150')])));
      expect(textOf(item, 'g:price')).toBe('150.00 CZK');
      expect(textOf(item, 'g:sale_price')).toBe('120.00 CZK');
      // after a stated end Google would show the reference price, so the file's own bound ends the reduction instead
      expect(tagsOf(item)).not.toContain('g:sale_price_effective_date');
    }),
  );

  it.effect("states only the current price for a discount outside Google's more than 5 and less than 90 per cent", () =>
    Effect.gen(function* googleRange() {
      // 120 of 126.31 is a little over 5 per cent off, of 126.3 a little under; 1200 is exactly 90 per cent off.
      for (const [reference, shown] of [
        ['126.3', false],
        ['126.32', true],
        ['1199', true],
        ['1200', false],
      ] as const) {
        const item = firstItem(documentOf(yield* build('GOOGLE_MERCHANT', [reduced(reference)])));
        expect(tagsOf(item).includes('g:sale_price')).toBe(shown);
        expect(textOf(item, 'g:price')).toBe(shown ? `${Number(reference).toFixed(2)} CZK` : '120.00 CZK');
      }
    }),
  );

  it.effect('states the Zbozi price before discount only for a reduction of 5 to 90 per cent at most 30 days old', () =>
    Effect.gen(function* zboziSale() {
      for (const [reference, days, shown] of [
        ['126.31', 4, false],
        ['126.32', 4, true],
        ['150', 30, true],
        ['1200', 4, true],
        ['1201', 4, false],
      ] as const) {
        const item = firstItem(documentOf(yield* build('ZBOZI', [reduced(reference, days)])));
        expect(textOf(item, 'PRICE_VAT')).toBe('120.00');
        expect(tagsOf(item).includes('PRICE_BEFORE_DISCOUNT')).toBe(shown);
      }
      const aged = offer(selectionOf(), {
        reduction: {
          referenceAmount: '150',
          startedAt: '2026-10-31T08:00:00.000Z',
          statedAt: '2026-12-01T08:00:00.000Z',
        },
      });
      expect(tagsOf(firstItem(documentOf(yield* build('ZBOZI', [aged]))))).not.toContain('PRICE_BEFORE_DISCOUNT');
      expect(textOf(firstItem(documentOf(yield* build('ZBOZI', [reduced('150')]))), 'PRICE_BEFORE_DISCOUNT')).toBe(
        '150.00',
      );
    }),
  );

  it.effect('gives Heureka, which has no field for an earlier price, the current price only', () =>
    Effect.gen(function* heurekaSale() {
      const document = documentOf(yield* build('HEUREKA', [reduced('150')]));
      expect(textOf(firstItem(document), 'PRICE_VAT')).toBe('120.00');
      expect(document).not.toMatch(/150\.00|BEFORE_DISCOUNT/u);
    }),
  );
});

describe('Google Merchant Center product data (#1732)', () => {
  it.effect('writes RSS 2.0 with the Google namespace and every required attribute', () =>
    Effect.gen(function* google() {
      const document = documentOf(yield* build('GOOGLE_MERCHANT', [fine]));
      const root = parseXml(document);
      expect(root.name).toBe('rss');
      expect(root.attributes).toEqual({ version: '2.0', 'xmlns:g': GOOGLE_NAMESPACE });
      expect(root.attributes['xmlns:g']).toMatch(GOOGLE_NS);
      const channel = childNamed(root, 'channel');
      expect(textOf(channel, 'title')).toBe('main-source');
      expect(textOf(channel, 'link')).toBe('https://obchod.cz/');
      const item = firstItem(document);
      for (const required of googleFormat.fieldMatrix.filter((row) => row.requirement === 'REQUIRED')) {
        expect(tagsOf(item)).toContain(required.tag);
      }
      expect(textOf(item, 'g:id')).toMatch(/^[0-9a-f]{32}$/u);
      expect(textOf(item, 'title')).toBe('Věc "A"');
      expect(textOf(item, 'description')).toBe('Pevná věc & <ta>.');
      expect(textOf(item, 'g:price')).toBe('120.00 CZK');
      expect(textOf(item, 'g:availability')).toBe('in_stock');
      expect(textOf(item, 'g:brand')).toBe('Acme');
      expect(textOf(item, 'g:gtin')).toBe('4006381333931');
    }),
  );

  it.effect('states out_of_stock for an unavailable offer and never produces preorder or backorder', () =>
    Effect.gen(function* stock() {
      const document = documentOf(
        yield* build('GOOGLE_MERCHANT', [offer(selectionOf(), { availability: 'UNAVAILABLE' })]),
      );
      expect(textOf(firstItem(document), 'g:availability')).toBe('out_of_stock');
      expect(document).not.toMatch(/preorder|backorder/u);
    }),
  );

  it.effect('prices the whole minimum quantity of five metres and states no shipping, sale price or MPN', () =>
    Effect.gen(function* minimum() {
      const result = yield* build('GOOGLE_MERCHANT', [
        offer(selectionOf({ quantity: { amount: '1', unit: 'metre' } }), {
          minimum: { amount: '5', unit: 'metre' },
          price: '250',
        }),
      ]);
      const document = documentOf(result);
      expect(textOf(firstItem(document), 'g:price')).toBe('250.00 CZK');
      expect(document).not.toMatch(/g:shipping|g:sale_price|g:mpn|g:item_group_id|g:multipack|identifier_exists/u);
    }),
  );

  it.effect('reports a title above 150 characters and withholds that offer instead of truncating it', () =>
    Effect.gen(function* limits() {
      const long = offer(selectionOf({ variantId: uuid(12) }), {
        description: { brandName: 'Acme', description: 'x', name: 'N'.repeat(151) },
      });
      const result = yield* build('GOOGLE_MERCHANT', [fine, long]);
      expect(builtOf(result).outcome.itemCount).toBe(1);
      expect(withheldLabels(result)).toEqual(['FORMAT_REFUSED:FIELD_LIMIT_EXCEEDED']);
      expect(documentOf(result)).not.toContain('N'.repeat(100));
      const exact = offer(selectionOf({ variantId: uuid(13) }), {
        description: { brandName: 'Acme', description: 'x', name: 'N'.repeat(150) },
      });
      expect(documentOf(yield* build('GOOGLE_MERCHANT', [exact]))).toContain('N'.repeat(150));
    }),
  );

  it.effect('withholds an offer without a brand, a description or an image, because Google requires them', () =>
    Effect.gen(function* required() {
      const noBrand = offer(selectionOf({ variantId: uuid(12) }), { description: { description: 'd', name: 'n' } });
      const noImage = offer(selectionOf({ variantId: uuid(13) }), { image: ABSENT });
      const noDescription = offer(selectionOf({ variantId: uuid(14) }), {
        description: { brandName: 'Acme', name: 'n' },
      });
      const result = yield* build('GOOGLE_MERCHANT', [fine, noBrand, noImage, noDescription]);
      expect(builtOf(result).outcome.itemCount).toBe(1);
      expect(withheldLabels(result)).toEqual([
        'FORMAT_REFUSED:REQUIRED_FIELD_MISSING',
        'FORMAT_REFUSED:REQUIRED_FIELD_MISSING',
        'OWNER_ABSENT:IMAGE',
      ]);
    }),
  );

  it.effect('withholds an offer whose link or image address is above 2000 characters, and lists one at the limit', () =>
    Effect.gen(function* addresses() {
      const longLink = offer(selectionOf({ variantId: uuid(12) }), { address: urlOf(2001, 'p/') });
      const longImage = offer(selectionOf({ variantId: uuid(13) }), { image: urlOf(2001, 'i/') });
      const atLimit = offer(selectionOf({ variantId: uuid(14) }), {
        address: urlOf(2000, 'p/'),
        image: urlOf(2000, 'i/'),
      });
      const result = yield* build('GOOGLE_MERCHANT', [longLink, longImage, atLimit]);
      expect(builtOf(result).outcome.itemCount).toBe(1);
      expect(withheldLabels(result)).toEqual(Array.from({ length: 2 }, () => 'FORMAT_REFUSED:FIELD_LIMIT_EXCEEDED'));
      expect(textOf(firstItem(documentOf(result)), 'link')).toHaveLength(2000);
    }),
  );

  it.effect('drops an invalid GTIN with a note and does not publish it', () =>
    Effect.gen(function* gtin() {
      const bad = offer(selectionOf(), {
        description: { brandName: 'Acme', description: 'd', gtin: '4006381333932', name: 'n' },
      });
      const result = yield* build('GOOGLE_MERCHANT', [bad]);
      expect(documentOf(result)).not.toContain('g:gtin');
      expect(builtOf(result).report.notes.map(({ field }) => field)).toEqual(['gtin']);
    }),
  );

  it.effect('refuses an offer with a GTIN in a prefix Google rejects, with its own reason, and keeps the others', () =>
    Effect.gen(function* restricted() {
      // Valid check digits, restricted prefixes: 02, 04, 2xx, 98 and 99; and a GTIN-14 whose indicator digit is 2.
      const codes = ['0212345678909', '0412345678903', '2012345678903', '9812345678902', '9912345678909'];
      const checked = codes.filter((code) => !hasValidGtinCheckDigit(code));
      expect(checked).toEqual([]);
      const result = yield* build('GOOGLE_MERCHANT', [fine, ...codes.map((code, index) => withGtin(index, code))]);
      expect(builtOf(result).outcome.itemCount).toBe(1);
      expect(withheldLabels(result)).toEqual(Array.from(codes, () => 'FORMAT_REFUSED:GTIN_RESTRICTED_PREFIX'));
      expect(documentOf(result)).not.toContain(codes[0]);
    }),
  );

  it.effect(
    'judges the prefix on the 13-digit form: a GTIN-12 and a GTIN-8 are padded, never read by their first digits',
    () =>
      Effect.gen(function* padded() {
        // 412345678903 is 0412345678903 as a GTIN-13 (restricted: 04); 021234567893 and 981234567890 are 0021... and 0981...
        // as GTIN-13 and are not in Google's list; a GTIN-8 is padded with five zeros.
        const refused = ['412345678903'];
        const published = ['021234567893', '981234567890', '036000291452', '12345670'];
        expect([...refused, ...published].filter((code) => !hasValidGtinCheckDigit(code))).toEqual([]);
        const result = yield* build('GOOGLE_MERCHANT', [
          ...refused.map((code, index) => withGtin(index, code)),
          ...published.map((code, index) => withGtin(10 + index, code)),
        ]);
        expect(withheldLabels(result)).toEqual(['FORMAT_REFUSED:GTIN_RESTRICTED_PREFIX']);
        expect(builtOf(result).outcome.itemCount).toBe(published.length);
        for (const code of published) {
          expect(documentOf(result)).toContain(`<g:gtin>${code}</g:gtin>`);
        }
        expect(hasRestrictedGtinPrefix('0412345678903')).toBe(true);
        expect(hasRestrictedGtinPrefix('412345678903')).toBe(true);
        expect(hasRestrictedGtinPrefix('021234567893')).toBe(false);
        expect(hasRestrictedGtinPrefix('981234567890')).toBe(false);
        expect(hasRestrictedGtinPrefix('4006381333931')).toBe(false);
      }),
  );

  it.effect('does not take the indicator digit of a GTIN-14 for a restricted prefix', () =>
    Effect.gen(function* fourteen() {
      const gtin = '24006381333935';
      expect(hasValidGtinCheckDigit(gtin)).toBe(true);
      const result = yield* build('GOOGLE_MERCHANT', [
        offer(selectionOf(), { description: { brandName: 'Acme', description: 'd', gtin, name: 'n' } }),
      ]);
      expect(textOf(firstItem(documentOf(result)), 'g:gtin')).toBe(gtin);
    }),
  );

  it.effect('withholds a pack or a set for Google while the Catalog states no definer or count', () =>
    Effect.gen(function* packs() {
      const pack = offer(packSelection(12));
      const set = offer(selectionOf({ setCompositionRevisionId: uuid(31), variantId: uuid(13) }));
      const uncounted = offer(packSelection(15), describedAs({ packDefinedBy: 'MERCHANT' }));
      const loose = offer(selectionOf({ variantId: uuid(14) }), { minimum: { amount: '5', unit: 'piece' } });
      const result = yield* build('GOOGLE_MERCHANT', [fine, pack, set, uncounted, loose]);
      expect(builtOf(result).outcome.itemCount).toBe(2);
      expect(withheldLabels(result)).toEqual(
        Array.from({ length: 3 }, () => 'FORMAT_REFUSED:MULTIPACK_OR_BUNDLE_NOT_MAPPED'),
      );
      expect(documentOf(result)).not.toMatch(/multipack|is_bundle|condition/u);
    }),
  );

  it.effect('states a pack, a set and a condition only as the Catalog states their definer and condition', () =>
    Effect.gen(function* stated() {
      const made = offer(packSelection(12), describedAs({ packDefinedBy: 'MANUFACTURER' }));
      const merchantPack = offer(packSelection(15), describedAs({ packDefinedBy: 'MERCHANT', packItemCount: 6 }));
      const bundle = offer(
        selectionOf({ setCompositionRevisionId: uuid(31), variantId: uuid(13) }),
        describedAs({ setDefinedBy: 'MERCHANT' }),
      );
      const used = offer(selectionOf({ variantId: uuid(16) }), describedAs({ condition: 'USED' }));
      const unsure = offer(selectionOf({ variantId: uuid(17) }), describedAs({ condition: 'UNDETERMINED' }));
      const result = yield* build('GOOGLE_MERCHANT', [made, merchantPack, bundle, used, unsure]);
      expect(builtOf(result).outcome.itemCount).toBe(4);
      expect(withheldLabels(result)).toEqual(['FORMAT_REFUSED:CONDITION_NOT_MAPPED']);
      const document = documentOf(result);
      expect(document.match(/<g:multipack>[^<]*/gu)).toEqual(['<g:multipack>6']);
      expect(document.match(/<g:is_bundle>[^<]*/gu)).toEqual(['<g:is_bundle>yes']);
      expect(document.match(/<g:condition>[^<]*/gu)).toEqual(['<g:condition>used']);
      for (const output of ['HEUREKA', 'ZBOZI'] as const) {
        const other = yield* build(output, [fine, used]);
        expect(withheldLabels(other)).toEqual(['FORMAT_REFUSED:CONDITION_NOT_MAPPED']);
      }
    }),
  );

  it.effect('serves a public B2B target with the B2B Channel scope', () =>
    Effect.gen(function* b2b() {
      const result = yield* runFeed(contextOf('GOOGLE_MERCHANT', { channel: 'B2B' }), [fine]);
      expect(builtOf(result).outcome.itemCount).toBe(1);
    }),
  );
});

describe('Heureka XML feed (#1732)', () => {
  it.effect('writes SHOP with SHOPITEM and the required tags in upper case', () =>
    Effect.gen(function* heureka() {
      const document = documentOf(yield* build('HEUREKA', [fine]));
      expect(parseXml(document).name).toBe('SHOP');
      const item = firstItem(document);
      for (const required of heurekaFormat.fieldMatrix.filter((row) => row.requirement === 'REQUIRED')) {
        expect(tagsOf(item)).toContain(required.tag);
      }
      expect(textOf(item, 'PRICE_VAT')).toBe('120.00');
      expect(textOf(item, 'EAN')).toBe('4006381333931');
      expect(textOf(item, 'DELIVERY_DATE')).toBe('1');
      expect(textOf(item, 'MANUFACTURER')).toBe('Acme');
      expect((textOf(item, 'ITEM_ID') ?? '').length).toBeLessThanOrEqual(36);
    }),
  );

  it.effect('excludes unavailable offers and offers whose minimum is five loose pieces, but lists a pack of five', () =>
    Effect.gen(function* quantities() {
      const loose = offer(selectionOf({ variantId: uuid(12) }), { minimum: { amount: '5', unit: 'piece' } });
      const pack = offer(
        selectionOf({
          packageOptionRevisionId: uuid(21),
          quantity: { amount: '1', unit: 'pack' },
          variantId: uuid(12),
        }),
        // Its own address: two offers behind one address identify neither.
        { address: 'https://obchod.cz/p/pack-12', price: '500.00' },
      );
      const soldOut = offer(selectionOf({ variantId: uuid(13) }), { availability: 'UNAVAILABLE' });
      const result = yield* build('HEUREKA', [fine, loose, pack, soldOut]);
      expect(builtOf(result).outcome.itemCount).toBe(2);
      expect(withheldLabels(result)).toEqual([
        'FORMAT_REFUSED:AVAILABILITY_NOT_REPRESENTABLE',
        'FORMAT_REFUSED:MINIMUM_QUANTITY_ABOVE_ONE_PIECE',
      ]);
      expect(documentOf(result)).toContain('500.00');
      expect(documentOf(result)).not.toContain('24.00');
    }),
  );

  it.effect(
    'lists a minimum of exactly one of any unit and refuses every other amount, also a fraction of a kilogram',
    () =>
      Effect.gen(function* units() {
        const result = yield* build('HEUREKA', [
          quantityOffer(1, '1', 'piece'),
          quantityOffer(2, '1', 'kg'),
          quantityOffer(3, '0.5', 'kg'),
          quantityOffer(4, '2', 'metre'),
          quantityOffer(5, '0.5', 'piece'),
        ]);
        expect(builtOf(result).outcome.itemCount).toBe(2);
        expect(withheldLabels(result)).toEqual(
          Array.from({ length: 3 }, () => 'FORMAT_REFUSED:MINIMUM_QUANTITY_ABOVE_ONE_PIECE'),
        );
        const zbozi = yield* build('ZBOZI', [quantityOffer(2, '1', 'kg'), quantityOffer(3, '0.5', 'kg')]);
        expect(builtOf(zbozi).outcome.itemCount).toBe(1);
      }),
  );

  it.effect('leaves DELIVERY_DATE out when the owner has no dispatch evidence and does not default it', () =>
    Effect.gen(function* dispatch() {
      const statements: readonly (typeof ABSENT | typeof OUTAGE)[] = [ABSENT, OUTAGE];
      for (const stated of statements) {
        const document = documentOf(yield* build('HEUREKA', [offer(selectionOf(), { dispatch: stated })]));
        expect(document).not.toContain('DELIVERY_DATE');
      }
    }),
  );

  it.effect(
    'withholds a name above 200 characters and an address above 300, and publishes no description, image or brand it was not given',
    () =>
      Effect.gen(function* limits() {
        const longName = offer(selectionOf({ variantId: uuid(12) }), { description: { name: 'N'.repeat(201) } });
        const longUrl = offer(selectionOf({ variantId: uuid(13) }), {
          address: `https://obchod.cz/${'a'.repeat(300)}`,
        });
        const bare = offer(selectionOf({ variantId: uuid(14) }), { description: { name: 'Bare' }, image: ABSENT });
        const result = yield* build('HEUREKA', [longName, longUrl, bare]);
        expect(builtOf(result).outcome.itemCount).toBe(1);
        const item = firstItem(documentOf(result));
        expect(tagsOf(item)).not.toContain('IMGURL');
        expect(tagsOf(item)).not.toContain('DESCRIPTION');
        expect(tagsOf(item)).not.toContain('MANUFACTURER');
      }),
  );

  it('reports an item count above the 500 000 limit and never cuts to it', () => {
    expect(HEUREKA_MAX_ITEMS).toBe(500_000);
    expect(exceedsItemLimit(heurekaFormat, 500_000)).toBe(false);
    expect(exceedsItemLimit(heurekaFormat, 500_001)).toBe(true);
    expect(exceedsItemLimit(googleFormat, 10_000_000)).toBe(false);
    expect(exceedsItemLimit(zboziFormat, 10_000_000)).toBe(false);
  });

  it.effect('refuses an EAN that is not 13 digits and says so', () =>
    Effect.gen(function* ean() {
      const eight = offer(selectionOf(), { description: { gtin: '96385074', name: 'n' } });
      const result = yield* build('HEUREKA', [eight]);
      expect(documentOf(result)).not.toContain('EAN');
      expect(builtOf(result).report.notes.map(({ field }) => field)).toContain('EAN');
    }),
  );
});

describe('Zbozi.cz XML feed (#1732)', () => {
  it.effect('writes SHOP in the Zbozi namespace with every required tag and the owner dispatch days', () =>
    Effect.gen(function* zbozi() {
      const document = documentOf(yield* build('ZBOZI', [fine]));
      expect(parseXml(document).attributes['xmlns']).toMatch(ZBOZI_NS);
      const item = firstItem(document);
      for (const required of zboziFormat.fieldMatrix.filter((row) => row.requirement === 'REQUIRED')) {
        expect(tagsOf(item)).toContain(required.tag);
      }
      expect(textOf(item, 'DELIVERY_DATE')).toBe('1');
      expect(textOf(item, 'IMGURL')).toMatch(/^https:/u);
    }),
  );

  it.effect('never writes -1: no owner dispatch evidence makes the offer ineligible, an outage stops the output', () =>
    Effect.gen(function* dispatch() {
      const absent = yield* build('ZBOZI', [fine, offer(selectionOf({ variantId: uuid(12) }), { dispatch: ABSENT })]);
      expect(builtOf(absent).outcome.itemCount).toBe(1);
      expect(documentOf(absent)).not.toContain('-1');
      const zero = yield* build('ZBOZI', [offer(selectionOf(), { dispatch: 0 })]);
      expect(textOf(firstItem(documentOf(zero)), 'DELIVERY_DATE')).toBe('0');
      const outage = yield* build('ZBOZI', [fine, offer(selectionOf({ variantId: uuid(12) }), { dispatch: OUTAGE })]);
      expect(stoppedOf(outage).reason).toBe('MANDATORY_FACT_UNVERIFIABLE');
    }),
  );

  it.effect('excludes unavailable offers and offers with a minimum above one piece', () =>
    Effect.gen(function* excluded() {
      const result = yield* build('ZBOZI', [
        fine,
        offer(selectionOf({ variantId: uuid(12) }), { availability: 'UNAVAILABLE' }),
        offer(selectionOf({ variantId: uuid(13) }), { minimum: { amount: '5', unit: 'piece' } }),
      ]);
      expect(builtOf(result).outcome.itemCount).toBe(1);
    }),
  );

  it.effect('serves only a Czech language target', () =>
    Effect.gen(function* czech() {
      const slovak = yield* runFeed(contextOf('ZBOZI', { language: 'sk' }), [fine]);
      expect(stoppedOf(slovak).cause).toContain('CONTEXT_NOT_SERVED');
      const czechVariant = yield* runFeed(contextOf('ZBOZI', { language: 'cs-CZ' }), [fine]);
      expect(builtOf(czechVariant).outcome.itemCount).toBe(1);
    }),
  );

  it.effect('reports more than ten categories as a note and publishes none of them, never the first ten', () =>
    Effect.gen(function* categories() {
      const ids = Array.from({ length: 11 }, (_unused, index) => uuid(600 + index));
      const entries = ids.map((id, index) => ({
        kind: 'CATEGORY_MAPPING' as const,
        subjectKey: id,
        value: { appliesTo: 'DIRECT', recipientCategory: `Zbozi | Kategorie ${String(index)}` },
      }));
      const world = offer(selectionOf(), {
        categories: ids.map((categoryId) => ({ categoryId, kind: 'DIRECT' as const })),
      });
      const result = yield* runFeed(contextOf('ZBOZI'), [world], { entries });
      expect(tagsOf(firstItem(documentOf(result)))).not.toContain('CATEGORYTEXT');
      const [first] = builtOf(result).report.notes;
      expect(first?.field).toBe('category');
      expect(first?.reason).toContain('at most 10');
      const ten = yield* runFeed(contextOf('ZBOZI'), [world], { entries: entries.slice(0, 10) });
      expect(tagsOf(firstItem(documentOf(ten))).filter((tag) => tag === 'CATEGORYTEXT')).toHaveLength(10);
    }),
  );

  it.effect('refuses a name above 255 characters instead of correcting it', () =>
    Effect.gen(function* strict() {
      const longName = offer(selectionOf({ variantId: uuid(13) }), {
        description: { description: 'd', name: 'N'.repeat(256) },
      });
      const result = yield* build('ZBOZI', [fine, longName]);
      expect(builtOf(result).outcome.itemCount).toBe(1);
    }),
  );
});

describe('Offers that share a name (#1732)', () => {
  const first = named(81, 'Same name');
  const second = named(82, 'Same name');
  const other = named(83, 'Other name');
  it.effect('lists neither for Zbozi, which advertises none of them, and lists both for Google and Heureka', () =>
    Effect.gen(function* shared() {
      const zbozi = yield* build('ZBOZI', [first, second, other]);
      expect(builtOf(zbozi).outcome.itemCount).toBe(1);
      expect(textOf(firstItem(documentOf(zbozi)), 'PRODUCTNAME')).toBe('Other name');
      expect(reasons(zbozi)).toEqual([
        [uuid(81), 'FORMAT_REFUSED:NAME_SHARED'],
        [uuid(82), 'FORMAT_REFUSED:NAME_SHARED'],
      ]);
      for (const output of ['GOOGLE_MERCHANT', 'HEUREKA'] as const) {
        const result = yield* build(output, [first, second, other]);
        expect(builtOf(result).outcome.itemCount).toBe(3);
      }
    }),
  );

  it.effect('keeps a pack the Catalog has not named out of Zbozi alone, and tells a named one apart', () =>
    Effect.gen(function* packs() {
      const piece = named(81, 'Thing');
      const address = 'https://obchod.cz/p/thing?pack=5';
      const unnamed = offer(packSelection(81), { ...describedAs({}), address });
      const withheld = yield* build('ZBOZI', [piece, unnamed]);
      expect(textOf(firstItem(documentOf(withheld)), 'PRODUCTNAME')).toBe('Thing');
      expect(builtOf(withheld).outcome.itemCount).toBe(1);
      expect(withheldLabels(withheld)).toEqual(['FORMAT_REFUSED:REQUIRED_FIELD_MISSING']);
      const pack = offer(packSelection(81), {
        ...describedAs({ name: 'Thing pack of five', packName: 'pack of five' }),
        address,
      });
      expect(builtOf(yield* build('ZBOZI', [piece, pack])).outcome.itemCount).toBe(2);
    }),
  );

  it.effect('compares only the offers the file would list, so a kept-out offer does not take a name', () =>
    Effect.gen(function* keptOut() {
      const entries = [
        { kind: 'EXCLUSION' as const, subjectKey: selectionPartOfKey(offerIdentityKey(first.selection)), value: {} },
      ];
      const excluded = yield* runFeed(contextOf('ZBOZI'), [first, second], { entries });
      expect(builtOf(excluded).outcome.itemCount).toBe(1);
      expect(reasons(excluded)).toEqual([[uuid(81), 'TENANT_EXCLUDED']]);
      const unavailable = yield* build('ZBOZI', [named(81, 'Same name', { availability: 'UNAVAILABLE' }), second]);
      expect(builtOf(unavailable).outcome.itemCount).toBe(1);
      // A shared address is judged first, over every offer; the name of the offer it keeps out is free again.
      const behind = named(84, 'Hidden', { address: 'https://obchod.cz/p/one', availability: 'UNAVAILABLE' });
      const sharing = named(82, 'Same name', { address: 'https://obchod.cz/p/one' });
      const addressed = yield* build('ZBOZI', [first, sharing, behind]);
      expect(builtOf(addressed).outcome.itemCount).toBe(1);
      expect(reasons(addressed)).toEqual([
        [uuid(82), 'FORMAT_REFUSED:FIELD_INVALID'],
        [uuid(84), 'FORMAT_REFUSED:AVAILABILITY_NOT_REPRESENTABLE'],
      ]);
    }),
  );

  it.effect('issues no file when every offer shares its name, and says why for each', () =>
    Effect.gen(function* all() {
      const stopped = stoppedOf(yield* build('ZBOZI', [first, second]));
      expect(stopped.reason).toBe('ALL_OFFERS_WITHHELD');
      expect(stopped.report?.withheld?.map(({ reason }) => reason)).toEqual(['NAME_SHARED', 'NAME_SHARED']);
    }),
  );
});

describe('Language and country a recipient cannot take (#1720 AC1, #1732)', () => {
  it.effect('builds nothing for a language the recipient does not read, with a typed reason', () =>
    Effect.gen(function* language() {
      const refused = [
        ['HEUREKA', 'sk'],
        ['HEUREKA', 'de'],
        ['ZBOZI', 'en'],
        ['GOOGLE_MERCHANT', 'eu'],
      ] as const;
      for (const [output, tag] of refused) {
        const stopped = stoppedOf(yield* runFeed(contextOf(output, { language: tag }), [fine]));
        expect([output, tag, stopped.code, stopped.reason]).toEqual([
          output,
          tag,
          'CONTEXT_NOT_SERVED',
          'CONTEXT_NOT_SERVED',
        ]);
      }
      for (const [output, tag] of [
        ['HEUREKA', 'cs-CZ'],
        ['GOOGLE_MERCHANT', 'sk'],
      ] as const) {
        const result = yield* runFeed(contextOf(output, { language: tag }), [
          offer(fine.selection, { descriptionLanguage: tag }),
        ]);
        expect(builtOf(result).outcome.itemCount).toBe(1);
      }
    }),
  );

  it.effect('builds nothing for a registration of another country', () =>
    Effect.gen(function* country() {
      for (const output of ['GOOGLE_MERCHANT', 'HEUREKA', 'ZBOZI'] as const) {
        const result = yield* runFeed(contextOf(output), [fine], {
          registration: registrationOf(output, { targetCountry: 'SK' }),
        });
        expect([output, stoppedOf(result).code]).toEqual([output, 'REGISTRATION_INVALID']);
      }
    }),
  );
});

describe('Recipient documentation records (#1732)', () => {
  it('cites the specification URLs and the read date for every format', () => {
    for (const output of ['GOOGLE_MERCHANT', 'HEUREKA', 'ZBOZI'] as const) {
      const { documentation } = formatOf(output);
      expect(documentation.readOn).toBe('2026-12-11');
      expect(documentation.urls.length).toBeGreaterThan(0);
      for (const url of documentation.urls) {
        expect(url).toMatch(/^https:\/\//u);
      }
    }
  });

  it('keeps unmapped recipient fields visible as NOT_MAPPED, never silently dropped', () => {
    for (const output of ['GOOGLE_MERCHANT', 'HEUREKA', 'ZBOZI'] as const) {
      const rows = formatOf(output).fieldMatrix;
      expect(rows.some((row) => row.requirement === 'NOT_MAPPED')).toBe(true);
      expect(new Set(rows.map((row) => row.tag)).size).toBe(rows.length);
    }
  });
});

describe('Namespace names and the independent XML check (#1732)', () => {
  it('emits exactly the namespace names the recipients define, checked against an independent pattern', () => {
    expect(GOOGLE_NAMESPACE).toMatch(GOOGLE_NS);
    expect(ZBOZI_NAMESPACE).toMatch(ZBOZI_NS);
  });

  it.effect.skipIf(!hasXmllint)('has every generated document accepted by xmllint (NOT_RUN without xmllint)', () =>
    Effect.gen(function* lint() {
      const awkward = offer(selectionOf({ variantId: uuid(70) }), {
        description: { brandName: 'Acme & Syn', description: 'Pevná věc & <ta> "x" \'y\' 🐎', name: 'Věc <A> & "B"' },
      });
      for (const output of ['GOOGLE_MERCHANT', 'HEUREKA', 'ZBOZI'] as const) {
        const document = documentOf(yield* build(output, [awkward, fine]));
        expect({ output, verdict: xmllintOf(document) }).toEqual({ output, verdict: { ok: true, report: '' } });
      }
    }),
  );

  it.skipIf(!hasXmllint)('has xmllint reject what the tests expect to be broken (the check can fail)', () => {
    expect(xmllintOf('<?xml version="1.0" encoding="UTF-8"?>\n<A>1 & 2</A>').ok).toBe(false);
  });
});

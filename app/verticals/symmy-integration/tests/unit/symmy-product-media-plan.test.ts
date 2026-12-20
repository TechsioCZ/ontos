import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  isAllowedSymmyImageUrl,
  SymmyImageSourcePrefixSchema,
  SymmyProductImagesSchema,
  SymmyProductMediaIntentSchema,
} from '../../shared/domain/symmy-product-media.ts';
import { symmyProductMediaPlan } from '../../src/persistence/symmy-product-media-plan.ts';

const sources = ['https://www.akros.cz/data/'];
const first = 'https://www.akros.cz/data/first.jpg';
const second = 'https://www.akros.cz/data/sub/second.png';
const parent = { effectKey: 'product-create', itemKey: 'product-0' };
const legalEntityId = '10000000-0000-4000-8000-000000000001';
const plan = (changes: Partial<Parameters<typeof symmyProductMediaPlan>[0]> = {}) =>
  symmyProductMediaPlan({ held: false, images: [first, second], legalEntityId, parent, sources, ...changes });
const insecure = (url: string) => url.replace('https:', 'http:');

describe('Symmy product images', () => {
  it('takes at most twenty unique https URLs of five hundred characters', () => {
    const accepts = Schema.is(SymmyProductImagesSchema);
    const many = Array.from({ length: 21 }, (_, index) => `https://www.akros.cz/data/${String(index)}.jpg`);
    expect(accepts([])).toBe(true);
    expect(accepts(many.slice(0, 20))).toBe(true);
    expect(accepts(many)).toBe(false);
    expect(accepts([first, first])).toBe(false);
    expect(accepts([insecure(first)])).toBe(false);
    expect(accepts(['/data/a.jpg'])).toBe(false);
    expect(accepts(['https://user:secret@www.akros.cz/data/a.jpg'])).toBe(false);
    expect(accepts([`https://www.akros.cz/data/${'a'.repeat(480)}.jpg`])).toBe(false);
  });

  it('configures only normalized https prefixes ending with a slash', () => {
    const accepts = Schema.is(SymmyImageSourcePrefixSchema);
    expect(accepts('https://www.akros.cz/data/')).toBe(true);
    for (const refused of [
      'https://www.akros.cz/data',
      insecure('https://www.akros.cz/data/'),
      'https://www.akros.cz/data/?token=1',
      'https://www.akros.cz/data/../',
      'https://user@www.akros.cz/data/',
    ]) {
      expect(accepts(refused)).toBe(false);
    }
  });

  it('allows a URL only on the exact host and below the path of a prefix', () => {
    expect(isAllowedSymmyImageUrl(first, sources)).toBe(true);
    for (const refused of [
      'https://www.akros.cz.evil.example/data/a.jpg',
      'https://akros.cz/data/a.jpg',
      'https://www.akros.cz:8443/data/a.jpg',
      'https://www.akros.cz/datax/a.jpg',
      'https://www.akros.cz/data/../admin/a.jpg',
      'https://www.akros.cz/data/%2e%2e/admin/a.jpg',
      'https://www.akros.cz@evil.example/data/a.jpg',
    ]) {
      expect(isAllowedSymmyImageUrl(refused, sources)).toBe(false);
    }
  });
});

describe('Symmy gallery effect of a product', () => {
  it('leaves the images alone when the row names none', () => {
    expect(symmyProductMediaPlan({ held: true, legalEntityId, parent, sources })).toEqual({
      effects: [],
      unsupported: false,
    });
  });

  it('plans one effect after the product root for the whole list, in order', () => {
    const { effects, unsupported } = plan();
    expect(unsupported).toBe(false);
    expect(effects).toEqual([
      {
        dependsOn: [parent],
        effectKey: 'product-gallery',
        intent: { _tag: 'CatalogProductGallery', images: [first, second], parent, sources },
        operation: {
          entrypointKey: 'commerce.catalog.assign-catalog-media',
          moduleId: 'commerce.catalog',
          schemaVersion: '1',
        },
      },
    ]);
    expect(Schema.is(SymmyProductMediaIntentSchema)(effects[0]?.intent)).toBe(true);
  });

  it('keeps the allowed images and reports the others', () => {
    const { effects, unsupported } = plan({ images: ['https://elsewhere.example/a.jpg', second] });
    expect(unsupported).toBe(true);
    expect(effects[0]?.intent.images).toEqual([second]);
  });

  it('writes no gallery when nothing it names may be fetched, so none is emptied', () => {
    expect(plan({ held: true, sources: [] })).toEqual({ effects: [], unsupported: true });
  });

  it('empties the gallery of a held product only, also on a route without a source', () => {
    expect(plan({ images: [] })).toEqual({ effects: [], unsupported: false });
    const emptied = plan({ held: true, images: [], sources: [] });
    expect(emptied.unsupported).toBe(false);
    expect(emptied.effects[0]?.intent.images).toEqual([]);
  });

  it('reports the images of a route without a company, which cannot read a gallery', () => {
    expect(symmyProductMediaPlan({ held: false, images: [first], parent, sources })).toEqual({
      effects: [],
      unsupported: true,
    });
  });
});

import { Effect, Option, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { ContentInternalNameSchema, ContentKindSchema } from '../../src/domain/content.ts';
import { ContentLanguageSchema } from '../../src/domain/language.ts';
import { ContentScopeSchema, RequestContextSchema, targetOfContext } from '../../src/domain/scope.ts';
import { SelectionChoiceSchema, selectionScopeKey } from '../../src/domain/selection.ts';
import {
  ProductCategoryRefSchema,
  ProductSubjectSchema,
  SubjectKeySchema,
  subjectKeyOf,
  subjectOfKey,
} from '../../src/domain/subject.ts';
import { ContentUseSchema, UseKeySchema } from '../../src/domain/use.ts';
import { ContentRevisionRefSchema } from '../../src/resources/content-revision.ts';
import { ContentVariantRefSchema } from '../../src/resources/content-variant.ts';
import { ContentRefSchema } from '../../src/resources/content.ts';

const strict = { onExcessProperty: 'error' } as const;
/** Core decodes Action payloads and Read inputs closed, so the schemas are judged the same way. */
const accepts = <S extends Schema.ConstraintDecoder<unknown>, Input>(schema: S, input: Input): boolean =>
  Option.isSome(Schema.decodeUnknownOption(schema, strict)(input));

const tenantId = '11111111-1111-4111-8111-111111111111';
const resourceId = '22222222-2222-4222-8222-222222222222';
const catalogRef = (type: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: `commerce.catalog.${type}`,
  tenantId,
});

describe('content language', () => {
  it.each(['cs', 'en-GB', 'zh-Hant-TW', 'sr-Latn', 'de-CH-u-co-phonebk'])('accepts the canonical tag %s', (tag) => {
    expect(accepts(ContentLanguageSchema, tag)).toBe(true);
  });

  it.each(['', 'c', 'CS', 'en-gb', 'en_GB', 'iw', 'česky', 'cs ', 'x-private', `en-x-${'abcdefgh-'.repeat(7)}a`])(
    'rejects %j',
    (tag) => {
      expect(accepts(ContentLanguageSchema, tag)).toBe(false);
    },
  );
});

describe('content kind and internal name', () => {
  it('has exactly the eight kinds', () => {
    expect(ContentKindSchema.literals).toEqual([
      'PAGE',
      'ARTICLE',
      'SERVICE_PAGE',
      'LEGAL_PAGE',
      'NAMED_BLOCK',
      'BANNER',
      'MARKETING_COPY',
      'COLLECTION',
    ]);
  });

  it('bounds the internal name like the database does', () => {
    expect(accepts(ContentInternalNameSchema, 'a'.repeat(300))).toBe(true);
    for (const name of ['', ' ', ' a', 'a ', 'a'.repeat(301), 'a\u0000b', 'a\u202Eb']) {
      expect(accepts(ContentInternalNameSchema, name), name).toBe(false);
    }
  });
});

describe('variant scope and selection target', () => {
  it.each([
    { kind: 'TENANT' },
    { channel: 'B2C', kind: 'CHANNEL' },
    { channel: 'B2B', kind: 'STOREFRONT', storefrontAppId: 'shop-cz' },
  ])('accepts $kind', (scope) => {
    expect(Schema.decodeUnknownSync(ContentScopeSchema)(scope)).toEqual(scope);
  });

  it.each([
    {},
    { channel: 'B2C', kind: 'TENANT' },
    { kind: 'CHANNEL' },
    { channel: 'RETAIL', kind: 'CHANNEL' },
    { channel: 'B2C', kind: 'CHANNEL', storefrontAppId: 'shop-cz' },
    { channel: 'B2C', kind: 'STOREFRONT' },
    { kind: 'STOREFRONT', storefrontAppId: 'shop-cz' },
    { channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: 'Shop CZ' },
    { channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: 'a'.repeat(101) },
    { kind: 'MARKET', market: 'cz' },
  ])('rejects %j without dropping anything', (scope) => {
    expect(accepts(ContentScopeSchema, scope)).toBe(false);
  });
});

describe('request context', () => {
  const decode = Schema.decodeUnknownOption(RequestContextSchema, strict);

  it.each([
    [{}, { kind: 'TENANT' }],
    [{ channel: 'B2C' }, { channel: 'B2C', kind: 'CHANNEL' }],
    [
      { channel: 'B2B', storefrontAppId: 'shop-cz' },
      { channel: 'B2B', kind: 'STOREFRONT', storefrontAppId: 'shop-cz' },
    ],
  ])('reads exactly the target of %j', (context, target) => {
    expect(Option.getOrUndefined(Option.map(decode(context), targetOfContext))).toEqual(target);
  });

  // Fail closed: nothing a caller sends may be silently ignored and so widen the context to the Tenant one.
  it.each([
    { storefrontAppId: 'shop-cz' },
    { hostname: 'shop.example' },
    { locale: 'cs' },
    { channel: 'B2C', market: 'cz' },
  ])('rejects %j', (context) => {
    expect(Option.isNone(decode(context))).toBe(true);
  });
});

describe('use and subject', () => {
  it('takes a Tenant-chosen kebab slug as use key', () => {
    expect(accepts(UseKeySchema, 'delivery-and-payment')).toBe(true);
    expect(accepts(UseKeySchema, 'a'.repeat(120))).toBe(true);
    for (const useKey of ['', 'About', 'about_us', 'about--us', '-about', 'about-', 'a|b', 'a'.repeat(121)]) {
      expect(accepts(UseKeySchema, useKey), useKey).toBe(false);
    }
  });

  it.each(['product', 'variant', 'product-category'])('takes a Catalog %s reference as subject', (type) => {
    expect(accepts(ProductSubjectSchema, catalogRef(type))).toBe(true);
    expect(accepts(ContentUseSchema, { subject: catalogRef(type), useKey: 'product-marketing' })).toBe(true);
  });

  it('rejects another Catalog resource, another module and a non-canonical identity', () => {
    for (const subject of [
      catalogRef('brand'),
      { ...catalogRef('product'), moduleId: 'commerce.content' },
      { ...catalogRef('product'), resourceId: 'SKU-1' },
      { ...catalogRef('product'), resourceId: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' },
      { ...catalogRef('product'), tenantId: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' },
    ]) {
      expect(accepts(ProductSubjectSchema, subject), subject.resourceId).toBe(false);
    }
  });

  it('narrows the published Catalog reference to a Product Category', () => {
    expect(accepts(ProductCategoryRefSchema, catalogRef('product-category'))).toBe(true);
    expect(accepts(ProductCategoryRefSchema, catalogRef('product'))).toBe(false);
  });

  it.effect.each(['product', 'variant', 'product-category'])('encodes a %s subject key reversibly', (type) =>
    Effect.gen(function* reversible() {
      const subject = Schema.decodeUnknownSync(ProductSubjectSchema)(catalogRef(type));
      const key = subjectKeyOf(subject);
      expect(key).toBe(`commerce.catalog.${type}|${resourceId}`);
      expect(yield* subjectOfKey(tenantId, key)).toEqual(Option.some(subject));
    }),
  );

  it('takes as a subject key only what a subject can have as its key', () => {
    expect(accepts(SubjectKeySchema, '')).toBe(true);
    for (const type of ['product', 'variant', 'product-category']) {
      expect(accepts(SubjectKeySchema, `commerce.catalog.${type}|${resourceId}`), type).toBe(true);
    }
    const product = `commerce.catalog.product|${resourceId}`;
    for (const key of [
      'a|b',
      `commerce.catalog.brand|${resourceId}`,
      'commerce.catalog.product|SKU-1',
      'commerce.catalog.product|AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA',
      `${product}|x`,
      // A character PostgreSQL cannot hold, and ill-formed text, never reach a query.
      `${product}${String.fromCodePoint(0)}`,
      `commerce.catalog.product${String.fromCodePoint(0)}|${resourceId}`,
      `a${String.fromCodePoint(0)}|b`,
      `${product}\n`,
      `${product}${String.fromCodePoint(0xd8_00)}`,
    ]) {
      expect(accepts(SubjectKeySchema, key), JSON.stringify(key)).toBe(false);
    }
  });

  it.effect('uses the empty key for no subject and refuses a malformed one', () =>
    Effect.gen(function* emptyKey() {
      expect(subjectKeyOf(Schema.decodeUnknownSync(ContentUseSchema)({ useKey: 'home' }).subject)).toBe('');
      expect(yield* subjectOfKey(tenantId, '')).toEqual(Option.none());
      for (const key of ['commerce.catalog.brand|x', `commerce.catalog.product|${resourceId}|x`, 'x']) {
        expect(Result.isFailure(yield* Effect.result(subjectOfKey(tenantId, key))), key).toBe(true);
      }
    }),
  );
});

const SelectionKeyInputSchema = Schema.Struct({
  language: ContentLanguageSchema,
  target: ContentScopeSchema,
  use: ContentUseSchema,
});
const key = <Input>(input: Input) => selectionScopeKey(Schema.decodeUnknownSync(SelectionKeyInputSchema)(input));

describe('selection', () => {
  const base = { language: 'cs', target: { kind: 'TENANT' }, use: { useKey: 'home' } };

  it('has exactly the three choices', () => {
    expect(SelectionChoiceSchema.literals).toEqual(['VARIANT', 'NONE', 'UNSET']);
  });

  it('gives every (use, subject, language, target) its own key', () => {
    const inputs = [
      base,
      { ...base, language: 'cs-CZ' },
      { ...base, use: { useKey: 'home-cs' } },
      { ...base, use: { subject: catalogRef('product'), useKey: 'home' } },
      { ...base, use: { subject: catalogRef('variant'), useKey: 'home' } },
      { ...base, target: { channel: 'B2C', kind: 'CHANNEL' } },
      { ...base, target: { channel: 'B2B', kind: 'CHANNEL' } },
      { ...base, target: { channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: 'b2c' } },
      { ...base, target: { channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: 'shop' } },
    ];
    expect(new Set(inputs.map(key)).size).toBe(inputs.length);
  });

  it('names no Tenant', () => {
    expect(key({ ...base, use: { subject: catalogRef('product'), useKey: 'home' } })).not.toContain(tenantId);
  });

  it('stays under the 500 characters Core allows for a record key at its longest', () => {
    const language = `en-x-${'abcdefgh-'.repeat(6)}abcde`;
    expect(language).toHaveLength(64);
    const longest = key({
      language,
      target: { channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: 'a'.repeat(100) },
      use: { subject: catalogRef('product-category'), useKey: 'a'.repeat(120) },
    });
    // 120 + 33 + 36 + 64 + 10 + 3 + 100 and six delimiters.
    expect(longest).toHaveLength(372);
  });
});

describe('Content resource references', () => {
  const refs = [
    [ContentRefSchema, 'commerce.content.content'],
    [ContentVariantRefSchema, 'commerce.content.content-variant'],
    [ContentRevisionRefSchema, 'commerce.content.content-revision'],
  ] as const;

  it.each(refs)('accepts only its own module, type and a canonical identity: %#', (schema, resourceType) => {
    const ref = { moduleId: 'commerce.content', resourceId, resourceType, tenantId };
    expect(accepts(schema, ref)).toBe(true);
    for (const other of [
      { ...ref, moduleId: 'commerce.catalog' },
      { ...ref, resourceType: 'commerce.catalog.product' },
      { ...ref, resourceId: 'about-us' },
      { ...ref, resourceId: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' },
      { ...ref, tenantId: 'tenant' },
    ]) {
      expect(accepts(schema, other), other.resourceId).toBe(false);
    }
    expect(Schema.decodeUnknownSync(schema, strict)(ref)).toEqual(ref);
  });
});

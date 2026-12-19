import { Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { LanguageTagSchema, PublicHttpsUrlSchema } from '../../../src/domain/identifiers.ts';

const accepts = (schema: Schema.Decoder<unknown>, values: readonly string[]) =>
  values.filter((value) => Result.isFailure(Schema.decodeUnknownResult(schema)(value)));
const refuses = (schema: Schema.Decoder<unknown>, values: readonly string[]) =>
  values.filter((value) => Result.isSuccess(Schema.decodeUnknownResult(schema)(value)));

describe('Language tag (#1720)', () => {
  it('accepts only the canonical spelling of a language, so one language has one identity', () => {
    expect(accepts(LanguageTagSchema, ['cs', 'sk', 'en', 'cs-CZ', 'zh-Hant-TW'])).toEqual([]);
    expect(
      refuses(LanguageTagSchema, ['CS', 'cs-cz', 'Cs-CZ', '12', 'c', 'cs_CZ', ' cs', 'cs-', 'x'.repeat(65)]),
    ).toEqual([]);
  });
});

describe('Public https URL (#1722)', () => {
  it('accepts a credential-free canonical https address of a public host', () => {
    expect(
      accepts(PublicHttpsUrlSchema, [
        'https://obchod.cz/',
        'https://www.obchod.cz/produkt/zidle?varianta=2',
        'https://cdn.obchod.cz/img/a%20b.jpg',
      ]),
    ).toEqual([]);
  });

  it('refuses credentials, fragments, ports, address literals, local hosts and anything not canonical', () => {
    expect(
      refuses(PublicHttpsUrlSchema, [
        'https://user:pw@obchod.cz/x',
        'https://user@obchod.cz/x',
        'https://obchod.cz/x#top',
        'https://obchod.cz:8443/x',
        'wss://obchod.cz/x',
        'mailto:shop@obchod.cz',
        'https://localhost/x',
        'https://shop.localhost/x',
        'https://intranet/x',
        'https://printer.local/x',
        'https://127.0.0.1/x',
        'https://2130706433/x',
        'https://[::1]/x',
        'https://obchod.cz/a b',
        String.raw`https://obchod.cz/a\b`,
        'https://OBCHOD.cz/x',
        'https://obchod.cz',
        '//obchod.cz/x',
        'https://obchod.cz/\u0000',
        `https://obchod.cz/${'a'.repeat(2048)}`,
      ]),
    ).toEqual([]);
  });
});

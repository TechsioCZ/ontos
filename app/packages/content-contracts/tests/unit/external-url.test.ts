import { Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { ExternalHostSchema, ExternalUrlSchema } from '../../src/domain/external-url.ts';

const decodeUrl = Schema.decodeUnknownOption(ExternalUrlSchema);
const decodeHost = Schema.decodeUnknownOption(ExternalHostSchema);
const urlOf = (input: string) => Option.getOrUndefined(decodeUrl(input));

describe('canonical navigation links', () => {
  it.each([
    ['https://example.org', 'https://example.org/'],
    ['HTTPS://EXAMPLE.Org/Path?Q=1#Frag', 'https://example.org/Path?Q=1#Frag'],
    ['https://example.org.:443/a', 'https://example.org/a'],
    ['https://bücher.example/ä', 'https://xn--bcher-kva.example/%C3%A4'],
    ['http://shop.example.org:8080/a/../b', 'http://shop.example.org:8080/b'],
    ['https://127.0.0.1', 'https://127.0.0.1/'],
    ['http://[::1]:8080', 'http://[::1]:8080/'],
    ['https://example.org/a b', 'https://example.org/a%20b'],
    ['https://www.google.com/maps/search/?api=1&query=50,14', 'https://www.google.com/maps/search/?api=1&query=50,14'],
    ['mailto:a@example.org?subject=AKROS', 'mailto:a@example.org?subject=AKROS'],
    ['tel:+420123456789', 'tel:+420123456789'],
  ])('canonicalises %s independently of host administration', (input, href) => {
    expect(urlOf(input)).toBe(href);
    expect(urlOf(href)).toBe(href);
  });

  it.each([
    'ftp://example.org',
    ['javascript', 'alert(1)'].join(':'),
    'vbscript:msgbox(1)',
    'data:text/html,hello',
    'file:///etc/hosts',
    'blob:https://example.org/id',
    '//example.org',
    'example.org',
    '/relative',
    '',
    'mailto:',
    'tel:',
    'https://',
    'https:///example.org',
    'https://?host=example.org',
    'https://#example.org',
    String.raw`https://example.org\@evil.example`,
    'https://example.org:65536/',
    'https://[example.org]/',
    'https://exa mple.org',
    'https://example.org/\n',
    'https://exam\tple.org',
    'https://example.org/\u0000',
    'https://example.org/\u007F',
    'https://example.org/\u0085',
    'https://example.org/\uD800',
    `https://example.org/${'ä'.repeat(400)}`,
  ])('rejects %j', (input) => {
    expect(urlOf(input)).toBeUndefined();
  });

  it('bounds the URL at 2048 characters', () => {
    const exact = `https://example.org/${'a'.repeat(2048 - 'https://example.org/'.length)}`;
    expect(urlOf(exact)).toBe(exact);
    expect(urlOf(`${exact}a`)).toBeUndefined();
  });
});

describe('canonical external host', () => {
  it.each([
    ['example.org', 'example.org'],
    ['Example.ORG.', 'example.org'],
    ['bücher.example', 'xn--bcher-kva.example'],
    ['under_score.example', 'under_score.example'],
  ])('canonicalises %s like the link host', (input, host) => {
    expect(Option.getOrUndefined(decodeHost(input))).toBe(host);
    expect(Option.getOrUndefined(decodeHost(host))).toBe(host);
  });

  it.each([
    '',
    'https://example.org',
    'example.org/',
    'example.org?x',
    'example.org#x',
    'example.org:443',
    'a@example.org',
    '@example.org',
    String.raw`example.org\x`,
    '127.0.0.1',
    '[::1]',
    'example..org',
    'example.org..',
    '*.example.org',
    'exa mple.org',
    'example%2Eorg',
    `${'a.'.repeat(127)}org`,
  ])('rejects %j', (input) => {
    expect(Option.isNone(decodeHost(input))).toBe(true);
  });
});

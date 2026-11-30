import { Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { ExternalHostSchema, ExternalUrlSchema, hostOfExternalUrl } from '../../src/domain/external-url.ts';

const decodeUrl = Schema.decodeUnknownOption(ExternalUrlSchema);
const decodeHost = Schema.decodeUnknownOption(ExternalHostSchema);
/** Assembled: source may not spell a script URL, even as hostile input. */
const SCRIPT_URL = ['javascript', 'alert(1)'].join(':');
const urlOf = (input: string) => Option.getOrUndefined(decodeUrl(input));

/** The Content schema's host constraint (`external_host.host`); every canonical host must satisfy it. */
const DATABASE_HOST = /^[a-z0-9_-]+(?:[.][a-z0-9_-]+)*$/u;

const longLabel = `${'a'.repeat(63)}.`;
const longHost = `${longLabel.repeat(3)}${'b'.repeat(61)}`;

describe('canonical external URL', () => {
  it.each([
    ['https://example.org', 'https://example.org/', 'example.org'],
    ['https://EXAMPLE.Org/Path?Q=1#Frag', 'https://example.org/Path?Q=1#Frag', 'example.org'],
    ['https://example.org./a', 'https://example.org/a', 'example.org'],
    ['https://example.org:443/a', 'https://example.org/a', 'example.org'],
    ['https://example.org.:443', 'https://example.org/', 'example.org'],
    ['https://bücher.example/ä', 'https://xn--bcher-kva.example/%C3%A4', 'xn--bcher-kva.example'],
    ['https://ＥＸＡＭＰＬＥ。org', 'https://example.org/', 'example.org'],
    ['https://shop.example.org/a/../b', 'https://shop.example.org/b', 'shop.example.org'],
    ['https://example.org/user@evil.example', 'https://example.org/user@evil.example', 'example.org'],
    ['https://example.org?mail=a@b.example', 'https://example.org/?mail=a@b.example', 'example.org'],
    // A suffix or subdomain keeps its own host: an allow list compares the exact host, so neither is `example.org`.
    ['https://example.org.evil.example/', 'https://example.org.evil.example/', 'example.org.evil.example'],
    ['https://evil.example/example.org', 'https://evil.example/example.org', 'evil.example'],
    ['https://notexample.org', 'https://notexample.org/', 'notexample.org'],
    [`https://${longHost}`, `https://${longHost}/`, longHost],
  ])('canonicalises %s', (input, href, host) => {
    const url = urlOf(input);
    expect(url).toBe(href);
    expect(url === undefined ? undefined : hostOfExternalUrl(url)).toBe(host);
    expect(host).toMatch(DATABASE_HOST);
    // The stored value is judged again later, so canonicalising it must change nothing.
    expect(urlOf(href)).toBe(href);
  });

  it.each([
    'http://example.org',
    'HTTPS://example.org',
    'ftp://example.org',
    SCRIPT_URL,
    'data:text/html,hello',
    '//example.org',
    'example.org',
    '/relative',
    '',
    // userinfo and @ tricks
    'https://user@example.org',
    'https://user:secret@example.org',
    'https://@example.org',
    'https://@host',
    'https://:@example.org',
    'https://example.org@evil.example',
    'https://example.org%40evil.example',
    'https://example.org＠evil.example',
    // backslash tricks
    String.raw`https:\\example.org`,
    String.raw`https:/\example.org`,
    String.raw`https://\example.org`,
    String.raw`https://example.org\@evil.example`,
    String.raw`https://evil.example\@example.org`,
    String.raw`https://example.org/a\b`,
    // empty authority: a URL parser would otherwise read the path as the host
    'https://',
    'https:///example.org',
    'https:////example.org',
    'https://?host=example.org',
    'https://#example.org',
    // ports
    'https://example.org:8443',
    'https://example.org:80',
    'https://example.org:',
    'https://example.org:0443',
    'https://example.org:443:443',
    // IP literals in every spelling a parser accepts
    'https://127.0.0.1',
    'https://127.1',
    'https://2130706433',
    'https://0x7f000001',
    'https://0177.0.0.1',
    'https://１２７.０.０.１',
    'https://[::1]',
    'https://[2001:db8::1]/path',
    // empty labels and dots
    'https://.',
    'https://.example.org',
    'https://example..org',
    'https://example.org..',
    // percent-encoding and characters no host may carry
    'https://exa%6Dple.org',
    'https://example%2Eorg',
    'https://a*b.example',
    'https://a!b.example',
    'https://example.org／@evil.example',
    // whitespace, control and ill-formed text anywhere
    ' https://example.org',
    'https://example.org ',
    'https://exa mple.org',
    'https://example.org/a b',
    'https://example.org/\n',
    'https://exam\tple.org',
    'https://example.org/\u0000',
    'https://example.org/\u007F',
    'https://example.org/\u0085',
    'https://example.org/\u00A0',
    'https://example.org/\u2028',
    'https://example.org/\uD800',
    // too long: as written, as canonicalised, or its host
    `https://example.org/${'a'.repeat(2048)}`,
    `https://example.org/${'ä'.repeat(400)}`,
    `https://${'a.'.repeat(127)}org`,
  ])('rejects %j', (input) => {
    expect(urlOf(input)).toBeUndefined();
  });

  it('bounds the URL at 2048 characters', () => {
    const exact = `https://example.org/${'a'.repeat(2048 - 'https://example.org/'.length)}`;
    expect(urlOf(exact)).toBe(exact);
    expect(urlOf(`${exact}a`)).toBeUndefined();
  });
});

/** An allow list holds exact canonical hosts, so a link is allowed only when its canonical host is one of them. */
const hostOf = (url: string) => Option.getOrUndefined(Option.map(decodeUrl(url), hostOfExternalUrl));
const entry = (input: string) => Option.getOrUndefined(decodeHost(input));

describe('the one host a link is judged by', () => {
  it.each([
    ['example.org', 'https://EXAMPLE.ORG/'],
    ['EXAMPLE.org.', 'https://example.org./path'],
    ['example.org', 'https://example.org:443/path'],
    ['example.org', 'https://ｅｘａｍｐｌｅ．ｏｒｇ/'],
    ['bücher.example', 'https://xn--bcher-kva.example/'],
    ['xn--bcher-kva.example', 'https://BÜCHER.example/'],
    ['example.org', 'https://example.org?@evil.example'],
    ['example.org', 'https://example.org#@evil.example'],
    ['example.org', 'https://example.org/%2F@evil.example'],
  ])('lets the entry %s cover %j', (allowed, url) => {
    expect(hostOf(url)).toBe(entry(allowed));
    expect(entry(allowed)).toBeDefined();
  });

  it.each([
    ['example.org', 'https://www.example.org/'],
    ['www.example.org', 'https://example.org/'],
    ['example.org', 'https://a.b.example.org/'],
    ['example.org', 'https://example.org.evil.example/'],
    ['example.org', 'https://example.org-evil.example/'],
    ['example.org', 'https://notexample.org/'],
    ['example.org', 'https://example.or/'],
    ['example.org', 'https://example.orga/'],
    ['org', 'https://example.org/'],
    ['example.org', 'https://evil.example/example.org'],
    ['example.org', 'https://evil.example?host=example.org'],
    ['example.org', 'https://evil.example#example.org'],
    ['example.org', 'https://еxample.org/'],
    ['bücher.example', 'https://bucher.example/'],
    ['faß.example', 'https://fass.example/'],
    ['under_score.example', 'https://under-score.example/'],
  ])('does not let the entry %s cover %j', (allowed, url) => {
    expect(hostOf(url)).toBeDefined();
    expect(entry(allowed)).toBeDefined();
    expect(hostOf(url)).not.toBe(entry(allowed));
  });

  it.each([
    'https://example.org%2F@evil.example/',
    'https://example.org%00.evil.example/',
    'https://example.org:@evil.example/',
    'https://[example.org]/',
    'https://example.org:65536/',
    'https://example.org:443@evil.example/',
    'https://example.123/',
  ])('gives %j no host at all', (url) => {
    expect(hostOf(url)).toBeUndefined();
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

import { expect, it } from 'effect-rstest';

import { gateFindingsOf, publicLeaksOf } from '../../../src/lifecycle/public-gate.ts';

const bytes = (text: string) => new TextEncoder().encode(text);
const sitemap = { output: 'SITEMAP', siteHost: 'obchod.cz' } as const;
const part = (document: string) => ({ bytes: bytes(document), kind: 'SITEMAP_PART' as const });
const kindsOf = (leaks: ReturnType<typeof publicLeaksOf>) => leaks.map(({ kind }) => kind).toSorted();
const listing = (...listedAddresses: readonly string[]) => ({ listedAddresses });
const PAGE = 'https://obchod.cz/a';

const entryOf = (address: string) => `<sitemap><loc>${address}</loc></sitemap>`;
const indexOf = (...addresses: readonly string[]) => ({
  bytes: bytes(`<sitemapindex>${addresses.map((address) => entryOf(address)).join('')}</sitemapindex>`),
  kind: 'SITEMAP_INDEX' as const,
});

const itemOf = (link: string) => `<item><link>${link}</link></item>`;
const googleFeed = (...links: readonly string[]) => ({
  bytes: bytes(
    `<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0"><channel><title>t</title><link>https://obchod.cz/</link><description>d</description>${links.map((link) => itemOf(link)).join('')}</channel></rss>`,
  ),
  kind: 'FEED' as const,
});

it('finds nothing in a sitemap part that lists addresses of the target host', () => {
  expect(
    publicLeaksOf(
      sitemap,
      [part(`<urlset><url><loc>${PAGE}</loc><lastmod>2026-01-01</lastmod></url></urlset>`)],
      listing(PAGE),
    ),
  ).toEqual([]);
});

it('finds an element, an attribute, a foreign host, a credential and a comment in the finished bytes', () => {
  expect(
    kindsOf(
      publicLeaksOf(sitemap, [part(`<urlset><url><loc>${PAGE}</loc><cost>1</cost></url></urlset>`)], listing(PAGE)),
    ),
  ).toEqual(['ELEMENT_NOT_ALLOWED']);
  expect(kindsOf(publicLeaksOf(sitemap, [part('<urlset internal="1"/>')], listing()))).toEqual([
    'ATTRIBUTE_NOT_ALLOWED',
  ]);
  expect(
    kindsOf(
      publicLeaksOf(
        sitemap,
        [part('<urlset><url><loc>https://other.cz/a</loc></url></urlset>')],
        listing('https://other.cz/a'),
      ),
    ),
  ).toEqual(['ADDRESS_REFUSED']);
  expect(
    kindsOf(
      publicLeaksOf(
        sitemap,
        [part('<urlset><url><loc>https://obchod.cz/a?token=1</loc></url></urlset>')],
        listing('https://obchod.cz/a?token=1'),
      ),
    ),
  ).toEqual(['ADDRESS_REFUSED']);
  expect(kindsOf(publicLeaksOf(sitemap, [part('<urlset><!-- staff note --></urlset>')], listing()))).toEqual([
    'CONSTRUCT_NOT_ALLOWED',
  ]);
});

it('reads bytes that are not UTF-8, or that start with a byte order mark, as not well formed', () => {
  expect(
    kindsOf(publicLeaksOf(sitemap, [{ bytes: new Uint8Array([0x3c, 0xff, 0x3e]), kind: 'SITEMAP_PART' }], listing())),
  ).toEqual(['DOCUMENT_NOT_WELL_FORMED']);
  expect(
    kindsOf(
      publicLeaksOf(
        sitemap,
        [{ bytes: new Uint8Array([0xef, 0xbb, 0xbf, ...bytes('<urlset/>')]), kind: 'SITEMAP_PART' }],
        listing(),
      ),
    ),
  ).toEqual(['DOCUMENT_NOT_WELL_FORMED']);
});

it('judges the index against the sitemap allowlist, and a feed against its own', () => {
  const partAddress = 'https://api.example/p/part-1.xml';
  expect(publicLeaksOf(sitemap, [indexOf(partAddress)], { listedAddresses: [], partAddresses: [partAddress] })).toEqual(
    [],
  );
  const feed = {
    bytes: bytes(
      '<SHOP><SHOPITEM><ITEM_ID>1</ITEM_ID><PRODUCTNAME>x</PRODUCTNAME><CUSTOMER_PRICE>1</CUSTOMER_PRICE></SHOPITEM></SHOP>',
    ),
    kind: 'FEED' as const,
  };
  expect(kindsOf(publicLeaksOf({ output: 'HEUREKA', siteHost: null }, [feed], listing()))).toEqual([
    'ELEMENT_NOT_ALLOWED',
  ]);
  expect(
    kindsOf(
      publicLeaksOf({ output: 'HEUREKA', siteHost: null }, [{ bytes: bytes('<SHOP/>'), kind: 'FEED' }], listing()),
    ),
  ).toEqual([]);
});

it('refuses an output it does not know rather than judging it by another list', () => {
  expect(kindsOf(publicLeaksOf({ output: 'UNKNOWN', siteHost: null }, [part('<urlset/>')], listing()))).toEqual([
    'DOCUMENT_NOT_WELL_FORMED',
  ]);
});

it('refuses a hidden alias: an address of the page host that the builder did not list', () => {
  const alias = 'https://obchod.cz/skryty-alias';
  const document = part(`<urlset><url><loc>${PAGE}</loc></url><url><loc>${alias}</loc></url></urlset>`);
  expect(publicLeaksOf(sitemap, [document], listing(PAGE, alias))).toEqual([]);
  expect(kindsOf(publicLeaksOf(sitemap, [document], listing(PAGE)))).toEqual(['ADDRESS_NOT_APPROVED']);
});

it('refuses a part address in the index that the builder did not state, and a page address in the index', () => {
  const stated = 'https://obchod.cz/sitemaps/part-1.xml';
  const approved = { listedAddresses: [PAGE], partAddresses: [stated] };
  expect(publicLeaksOf(sitemap, [indexOf(stated)], approved)).toEqual([]);
  expect(kindsOf(publicLeaksOf(sitemap, [indexOf(stated, PAGE)], approved))).toEqual(['ADDRESS_NOT_APPROVED']);
  expect(kindsOf(publicLeaksOf(sitemap, [indexOf(stated)], listing()))).toEqual(['ADDRESS_NOT_APPROVED']);
});

it('refuses a feed link the builder did not list, and approves the root page of a listed host as the channel link', () => {
  const item = 'https://obchod.cz/produkt';
  const target = { output: 'GOOGLE_MERCHANT', siteHost: null } as const;
  expect(publicLeaksOf(target, [googleFeed(item)], listing(item))).toEqual([]);
  expect(kindsOf(publicLeaksOf(target, [googleFeed(item, 'https://obchod.cz/alias')], listing(item)))).toEqual([
    'ADDRESS_NOT_APPROVED',
  ]);
});

it('names the artifact, the item and its key of a finding, and never the refused value', () => {
  const feed = {
    bytes: bytes(
      '<SHOP><SHOPITEM><ITEM_ID>sku-1</ITEM_ID></SHOPITEM><SHOPITEM><DESCRIPTION>password: hunter2</DESCRIPTION><ITEM_ID>sku-2</ITEM_ID></SHOPITEM></SHOP>',
    ),
    kind: 'FEED' as const,
    name: 'feed.xml',
  };
  const findings = gateFindingsOf(publicLeaksOf({ output: 'HEUREKA', siteHost: null }, [feed], listing()));
  expect(findings).toEqual([
    { artifact: 'feed.xml', element: 'DESCRIPTION', item: 2, key: 'sku-2', kind: 'CREDENTIAL_IN_TEXT' },
  ]);
  expect(JSON.stringify(findings)).not.toContain('hunter2');
});

it('keys a page finding by its address without the query, and not at all when the path carries the secret', () => {
  const opaque = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4';
  const addresses = [
    'https://obchod.cz/p/1?token=tajny123',
    'https://obchod.cz/token=tajny123/p',
    `https://obchod.cz/s/${opaque}`,
  ];
  const urls = addresses.map((address) => `<url><loc>${address}</loc></url>`).join('');
  const document = { ...part(`<urlset>${urls}</urlset>`), name: 'part-1.xml' };
  const findings = gateFindingsOf(publicLeaksOf(sitemap, [document], listing()));
  expect(findings.map(({ item, key }) => [item, key])).toEqual([
    [1, 'https://obchod.cz/p/1'],
    [2, undefined],
    [3, undefined],
  ]);
  expect(JSON.stringify(findings)).not.toMatch(/tajny123|a1b2c3d4/u);
});

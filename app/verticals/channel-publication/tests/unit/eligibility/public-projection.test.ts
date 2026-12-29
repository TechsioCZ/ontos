import { Effect, Layer, Predicate, Result } from 'effect';
import { Digest } from 'effect/crypto';
import { describe, expect, it } from 'effect-rstest';

import { epoch, invalidations, sitemapContext, target, version } from '../domain/fixtures.ts';
import { GenerationAttemptIdSchema, PublicationTenantIdSchema } from '../../../src/domain/identifiers.ts';
import { buildSitemapWith } from '../../../src/sitemap/build.ts';
import { PROTOCOL_LIMITS, SITEMAP_NAMESPACE } from '../../../src/sitemap/document.ts';
import { GOOGLE_NAMESPACE } from '../../../src/feeds/google.ts';
import { ZBOZI_NAMESPACE } from '../../../src/feeds/zbozi.ts';
import {
  PUBLIC_ATTRIBUTES,
  PUBLIC_ELEMENTS,
  PUBLIC_STRUCTURE,
  publicDocumentLeaks,
} from '../../../src/eligibility/public-allowlist.ts';
import { publicLinkVerdict } from '../../../src/eligibility/public-links.ts';
import { publicProblemOf } from '../../../src/eligibility/public-surface.ts';
import type { InternalProblemCause } from '../../../src/eligibility/public-surface.ts';
import { answerFor } from '../../../src/serving/answer.ts';
import { contextOf, documentOf, offer, runFeed, selectionOf, uuid } from '../../support/feed-world.fixture.ts';
import {
  category,
  contentPage,
  homepage,
  keyOf,
  product,
  sitemapChangePort,
  sitemapLocationPort,
  sitemapWorldPorts,
} from '../../support/sitemap-world.fixture.ts';
import type { SitemapWorld } from '../../support/sitemap-world.fixture.ts';

const world = (count: number) =>
  Array.from({ length: count }, (_unused, index) => offer(selectionOf({ variantId: uuid(300 + index) })));

const ok = (value: string) => Result.isSuccess(publicLinkVerdict(value));

// The scheme is the datum under test (a link that is not https is refused), so the address is assembled from its parts.
const PLAIN_HTTP_ADDRESS = ['http:', '', 'obchod.cz', 'p'].join('/');

const approvedAddressesOf = (offers: ReturnType<typeof world>) =>
  new Set(offers.flatMap(({ address }) => (Predicate.isString(address) ? [address] : [])));

describe('Public links (#1725)', () => {
  it('admits a public canonical https address and nothing that carries access', () => {
    expect(ok('https://obchod.cz/p/kolo')).toBe(true);
    expect(publicLinkVerdict(PLAIN_HTTP_ADDRESS)).toEqual(Result.fail('NOT_PUBLIC_HTTPS'));
    expect(publicLinkVerdict('https://user:pw@obchod.cz/p')).toEqual(Result.fail('NOT_PUBLIC_HTTPS'));
    expect(publicLinkVerdict('https://localhost/p')).toEqual(Result.fail('NOT_PUBLIC_HTTPS'));
  });

  it('refuses a signed or tokened address, whatever the key is called, and never strips it', () => {
    for (const query of [
      'token=abc',
      'X-Amz-Signature=1',
      'sig=1',
      'access_token=1',
      'apikey=1',
      'session=1',
      'expires=17',
      'jwt=a.b.c',
      'key=1',
    ]) {
      expect(publicLinkVerdict(`https://cdn.obchod.cz/doc.pdf?${query}`)).toEqual(Result.fail('CREDENTIAL_IN_QUERY'));
    }
  });

  it('refuses a preview, a draft and an internal path', () => {
    for (const value of [
      'https://obchod.cz/preview/p/1',
      'https://obchod.cz/p/1?preview=1',
      'https://obchod.cz/draft/x',
      'https://obchod.cz/admin/x',
    ]) {
      expect(publicLinkVerdict(value)).toEqual(Result.fail('PREVIEW_OR_INTERNAL_PATH'));
    }
  });

  it('does not take a category, a language or a content parameter for a protected area or a credential', () => {
    for (const value of [
      'https://obchod.cz/napoje/draft/pivo',
      'https://obchod.cz/kurzy/admin/prirucka',
      'https://obchod.cz/blog?author=1',
      'https://obchod.cz/blog?authorId=1&authors=2',
      'https://obchod.cz/blog?authority=cuzk',
      'https://obchod.cz/akce?expires=',
    ]) {
      expect(Result.isSuccess(publicLinkVerdict(value))).toBe(true);
    }
    for (const value of ['https://obchod.cz/cs/preview/p/1', 'https://obchod.cz/en-gb/draft/x']) {
      expect(publicLinkVerdict(value)).toEqual(Result.fail('PREVIEW_OR_INTERNAL_PATH'));
    }
    for (const query of ['auth=1', 'oauth_state=1', 'Authorization=x', 'authorisation=x', 'authToken=x']) {
      expect(publicLinkVerdict(`https://obchod.cz/p?${query}`)).toEqual(Result.fail('CREDENTIAL_IN_QUERY'));
    }
  });

  it('refuses a page host that is not the target application', () => {
    expect(publicLinkVerdict('https://jiny-obchod.cz/p', { hosts: ['obchod.cz'] })).toEqual(
      Result.fail('HOST_NOT_OF_THIS_APPLICATION'),
    );
    expect(Result.isSuccess(publicLinkVerdict('https://obchod.cz/p', { hosts: ['obchod.cz'] }))).toBe(true);
  });
});

describe('Field allowlist (#1725)', () => {
  it('never lists a field that carries individual commercial data, identity, a credential or a staff value', () => {
    for (const elements of Object.values(PUBLIC_ELEMENTS)) {
      for (const name of elements.keys()) {
        expect(name).not.toMatch(/b2b|customer|token|secret|credential|preview|draft|staff|internal|margin|cost/iu);
      }
    }
    for (const attributes of Object.values(PUBLIC_ATTRIBUTES)) {
      expect([...attributes.keys()].join(' ')).not.toMatch(/token|key|secret/iu);
    }
    // Every element a format places somewhere is one that format lists, so a position cannot admit an unlisted name.
    for (const output of ['GOOGLE_MERCHANT', 'HEUREKA', 'SITEMAP', 'ZBOZI'] as const) {
      const listed = PUBLIC_ELEMENTS[output];
      for (const children of PUBLIC_STRUCTURE[output].values()) {
        for (const child of children) {
          expect(listed.has(child)).toBe(true);
        }
      }
    }
  });
});

describe('The real feed documents contain only the allowlist (#1725)', () => {
  for (const output of ['GOOGLE_MERCHANT', 'HEUREKA', 'ZBOZI'] as const) {
    it.effect(`${output}: elements, attributes and addresses of a built feed are all allowed`, () =>
      Effect.gen(function* build() {
        const offers = world(3);
        const document = documentOf(yield* runFeed(contextOf(output), offers));
        expect(document.length).toBeGreaterThan(200);
        const approved = approvedAddressesOf(offers);
        expect(
          publicDocumentLeaks(output, document, { approvedAddresses: approved, pageHosts: ['obchod.cz'] }),
        ).toEqual([]);
      }),
    );
  }

  it.effect('allows what Google is told of a used item, a multipack and a bundle', () =>
    Effect.gen(function* itemKinds() {
      const offers = [
        { kind: { condition: 'USED' as const }, selection: selectionOf({ variantId: uuid(1) }) },
        {
          kind: { packDefinedBy: 'MERCHANT' as const, packItemCount: 5 },
          selection: selectionOf({ packageOptionRevisionId: uuid(21), variantId: uuid(2) }),
        },
        {
          kind: { setDefinedBy: 'MERCHANT' as const },
          selection: selectionOf({ setCompositionRevisionId: uuid(31), variantId: uuid(3) }),
        },
      ].map(({ kind, selection }, index) =>
        offer(selection, { description: { brandName: 'Acme', description: 'd', name: `Thing ${index}`, ...kind } }),
      );
      const document = documentOf(yield* runFeed(contextOf('GOOGLE_MERCHANT'), offers));
      expect(document).toMatch(/<g:condition>.*<g:multipack>.*<g:is_bundle>/su);
      expect(
        publicDocumentLeaks('GOOGLE_MERCHANT', document, {
          approvedAddresses: approvedAddressesOf(offers),
          pageHosts: ['obchod.cz'],
        }),
      ).toEqual([]);
    }),
  );

  it.effect('flags an element, an attribute, a signed image and a hidden address added to a real document', () =>
    Effect.gen(function* tampered() {
      const offers = world(1);
      const document = documentOf(yield* runFeed(contextOf('HEUREKA'), offers));
      const approved = approvedAddressesOf(offers);
      const bad = document
        .replace(
          '</SHOPITEM>',
          '<CUSTOMER_PRICE>90.00</CUSTOMER_PRICE><URL>https://obchod.cz/hidden-alias</URL><IMGURL>https://cdn.obchod.cz/i.jpg?token=abc</IMGURL></SHOPITEM>',
        )
        .replace('<SHOPITEM>', '<SHOPITEM internalId="7">');
      const kinds = publicDocumentLeaks('HEUREKA', bad, { approvedAddresses: approved, pageHosts: ['obchod.cz'] }).map(
        ({ kind, name }) => `${kind}:${name}`,
      );
      expect(kinds).toEqual(
        expect.arrayContaining([
          'ELEMENT_NOT_ALLOWED:CUSTOMER_PRICE',
          'ADDRESS_NOT_APPROVED:URL',
          'ADDRESS_REFUSED:IMGURL',
          'ATTRIBUTE_NOT_ALLOWED:SHOPITEM@internalId',
        ]),
      );
    }),
  );

  it.effect('the real sitemap documents of the builder hold only the allowlist, and tampering with them is found', () =>
    Effect.gen(function* sitemap() {
      const base = 'https://obchod.cz';
      const state: SitemapWorld = {
        content: [{ language: 'cs', route: contentPage(7) }],
        disclosed: new Set([keyOf(product(1), 'cs'), keyOf(category(1), 'cs')]),
        inventory: [
          { language: 'cs', route: homepage, url: `${base}/` },
          { language: 'cs', route: product(1), url: `${base}/p/kettle` },
          { language: 'cs', route: category(1), url: `${base}/c/kitchen` },
          { language: 'cs', route: contentPage(7), url: `${base}/terms` },
        ],
        scopes: [{ host: 'obchod.cz', languages: ['cs'], pathPrefix: '/' }],
      };
      const { outcome } = yield* buildSitemapWith(PROTOCOL_LIMITS)({
        activationEpoch: epoch(1),
        attemptId: GenerationAttemptIdSchema.make('aaaaaaaa-aaaa-4aaa-8aaa-000000000001'),
        configurationVersion: version(1),
        context: sitemapContext(),
        invalidationSequenceSeen: invalidations(0),
        targetId: target,
        tenantId: PublicationTenantIdSchema.make('99999999-9999-4999-8999-999999999999'),
      }).pipe(
        Effect.provideContext(
          yield* Layer.build(
            Layer.mergeAll(
              sitemapWorldPorts(state),
              sitemapChangePort(new Map()),
              sitemapLocationPort(),
              Digest.layerWebCrypto,
            ),
          ),
        ),
      );
      expect(outcome.artifacts.length).toBeGreaterThanOrEqual(2);
      const documents = outcome.artifacts.map(({ bytes }) => new TextDecoder().decode(bytes));
      for (const document of documents) {
        expect(document).toContain('<loc>');
        expect(publicDocumentLeaks('SITEMAP', document, { pageHosts: ['obchod.cz'] })).toEqual([]);
      }
      const [, part = ''] = documents;
      const bad = part
        .replace('</url>', '<priceCount>3</priceCount></url>')
        .replace('/terms', '/terms?token=abc')
        .replace('<urlset ', '<urlset internal="1" ');
      expect(
        publicDocumentLeaks('SITEMAP', bad, { pageHosts: ['obchod.cz'] })
          .map(({ kind }) => kind)
          .toSorted(),
      ).toEqual(['ADDRESS_REFUSED', 'ATTRIBUTE_NOT_ALLOWED', 'ELEMENT_NOT_ALLOWED']);
    }),
  );
});

/*
 * The scanner is fail-closed (#1725 review, defect 7): a leak hidden in a form of XML the reader does not interpret must
 * still be a finding. Each probe below is one that passed unflagged before the strict reader.
 */

const frame = (inner: string, open = '<SHOP>', close = '</SHOP>') =>
  `<?xml version="1.0" encoding="UTF-8"?>\n${open}<SHOPITEM>${inner}</SHOPITEM>${close}`;
const kinds = (document: string) => publicDocumentLeaks('HEUREKA', document).map(({ kind }) => kind);

describe('The allowlist scanner does not fail open (#1725)', () => {
  it('admits the plain frame and the five named and the numeric references', () => {
    expect(
      kinds(frame('<PRODUCTNAME>A &amp; B &lt;x&gt; &quot;q&quot; &apos;s&apos; &#233; &#xE9;</PRODUCTNAME>')),
    ).toEqual([]);
  });

  it('flags an attribute in single quotes exactly like one in double quotes', () => {
    expect(kinds(frame("<PRODUCTNAME secret='x'>A</PRODUCTNAME>"))).toEqual(['ATTRIBUTE_NOT_ALLOWED']);
    expect(kinds(frame('<PRODUCTNAME secret="x">A</PRODUCTNAME>'))).toEqual(['ATTRIBUTE_NOT_ALLOWED']);
    expect(kinds(frame('<PRODUCTNAME a=\'1\' b="2">A</PRODUCTNAME>'))).toEqual([
      'ATTRIBUTE_NOT_ALLOWED',
      'ATTRIBUTE_NOT_ALLOWED',
    ]);
  });

  it('refuses a comment, CDATA, a processing instruction and a DOCTYPE, even around a credential', () => {
    expect(kinds(frame('<!-- Bearer abc.def --><PRODUCTNAME>A</PRODUCTNAME>'))).toEqual(['CONSTRUCT_NOT_ALLOWED']);
    expect(kinds(frame('<DESCRIPTION><![CDATA[Bearer abcdefgh]]></DESCRIPTION>'))).toEqual(['CONSTRUCT_NOT_ALLOWED']);
    expect(kinds(frame('<?php echo 1 ?><PRODUCTNAME>A</PRODUCTNAME>'))).toEqual(['CONSTRUCT_NOT_ALLOWED']);
    expect(kinds(`<!DOCTYPE SHOP [<!ENTITY x "Bearer abcdefgh">]>${frame('<DESCRIPTION>&x;</DESCRIPTION>')}`)).toEqual([
      'CONSTRUCT_NOT_ALLOWED',
    ]);
    // A declaration anywhere but at the very start is a processing instruction like any other.
    expect(kinds(`${frame('<PRODUCTNAME>A</PRODUCTNAME>')}<?xml version="1.0" encoding="UTF-8"?>`)).toContain(
      'CONSTRUCT_NOT_ALLOWED',
    );
  });

  it('decodes numeric references before judging a credential and refuses an unknown entity', () => {
    expect(kinds(frame('<DESCRIPTION>Bear&#101;r abc123def</DESCRIPTION>'))).toEqual(['CREDENTIAL_IN_TEXT']);
    expect(kinds(frame('<DESCRIPTION>Bear&#x65;r abc123def</DESCRIPTION>'))).toEqual(['CREDENTIAL_IN_TEXT']);
    expect(kinds(frame('<DESCRIPTION>A &nbsp; B</DESCRIPTION>'))).toEqual(['DOCUMENT_NOT_WELL_FORMED']);
    expect(kinds(frame('<DESCRIPTION>A &#0; B</DESCRIPTION>'))).toEqual(['DOCUMENT_NOT_WELL_FORMED']);
    expect(kinds(frame('<DESCRIPTION>A & B</DESCRIPTION>'))).toEqual(['DOCUMENT_NOT_WELL_FORMED']);
  });

  it('checks the credential text of an attribute value and of the text next to a child element', () => {
    expect(kinds(frame('<PRODUCTNAME xmlns="Bearer abc123def">A</PRODUCTNAME>'))).toContain('CREDENTIAL_IN_TEXT');
    expect(kinds(frame('<DESCRIPTION>Bearer abc123def<EAN>1</EAN></DESCRIPTION>'))).toContain('CREDENTIAL_IN_TEXT');
  });

  it('refuses a document it cannot read instead of skipping the unreadable part', () => {
    for (const broken of [
      frame('<PRODUCTNAME>A</PRODUCTNAME'),
      frame('<PRODUCTNAME>A</OTHER>'),
      frame('<PRODUCTNAME a=1>A</PRODUCTNAME>'),
      frame('<PRODUCTNAME a="1" a="2">A</PRODUCTNAME>'),
      frame('<PRODUCTNAME>A</PRODUCTNAME>', '<SHOP>', ''),
      frame('<PRODUCTNAME>A</PRODUCTNAME>', '<SHOP>', '</SHOP><SHOP></SHOP>'),
      `${frame('<PRODUCTNAME>A</PRODUCTNAME>')}trailing text`,
      frame('<PRODUCTNAME>A</PRODUCTNAME><'),
      frame('<!-- never closed'),
    ]) {
      expect(kinds(broken)).toContain(broken.includes('<!--') ? 'CONSTRUCT_NOT_ALLOWED' : 'DOCUMENT_NOT_WELL_FORMED');
    }
  });

  it('keeps the allowlist and the other checks on a self-closing element', () => {
    expect(kinds(frame('<PRODUCTNAME/>'))).toEqual([]);
    expect(kinds(frame('<SECRET/>'))).toEqual(['ELEMENT_NOT_ALLOWED']);
    expect(kinds(frame('<URL/>'))).toEqual(['ADDRESS_REFUSED']);
  });
});

/*
 * Probes that hide a value in a position, a text, an attribute value or a shape. A finding is the only admissible answer to
 * every one of them, and ordinary words are not a finding.
 */
const feedKinds = (output: 'GOOGLE_MERCHANT' | 'ZBOZI', document: string) =>
  publicDocumentLeaks(output, document).map(({ kind }) => kind);
const DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>\n';
const sitemapKinds = (body: string, root = 'urlset') =>
  publicDocumentLeaks('SITEMAP', `${DECLARATION}<${root} xmlns="${SITEMAP_NAMESPACE}">${body}</${root}>`, {
    pageHosts: ['obchod.cz'],
  }).map(({ kind }) => kind);

describe('The allowlist scanner judges text, value, position and shape (#1725 re-check)', () => {
  it('flags text directly inside a frame element, and admits the white space between elements', () => {
    expect(sitemapKinds('<url>secret<loc>https://obchod.cz/a</loc></url>')).toEqual(['TEXT_NOT_ALLOWED']);
    expect(kinds(frame('jan@firma.cz<ITEM_ID>1</ITEM_ID>'))).toEqual(['TEXT_NOT_ALLOWED']);
    expect(kinds(frame('&#160;<ITEM_ID>1</ITEM_ID>'))).toEqual(['TEXT_NOT_ALLOWED']);
    expect(sitemapKinds('\n  <url>\n    <loc>https://obchod.cz/a</loc>\n  </url>\n')).toEqual([]);
  });

  it('flags a namespace or a version that is not the one the format states, and an attribute below the root', () => {
    const urlset = (open: string) =>
      publicDocumentLeaks('SITEMAP', `${DECLARATION}<${open}><url><loc>https://obchod.cz/a</loc></url></urlset>`, {
        pageHosts: ['obchod.cz'],
      }).map(({ kind }) => kind);
    expect(urlset('urlset xmlns="http://evil.example/?x=1"')).toEqual(['ATTRIBUTE_VALUE_NOT_ALLOWED']);
    expect(urlset('urlset xmlns="https://www.sitemaps.org/schemas/sitemap/0.9"')).toEqual([
      'ATTRIBUTE_VALUE_NOT_ALLOWED',
    ]);
    expect(urlset(`urlset xmlns="${SITEMAP_NAMESPACE}"`)).toEqual([]);
    expect(sitemapKinds(`<url xmlns="${SITEMAP_NAMESPACE}"><loc>https://obchod.cz/a</loc></url>`)).toEqual([
      'ATTRIBUTE_NOT_ALLOWED',
    ]);
    const rss = (rssVersion: string, namespace: string) =>
      `${DECLARATION}<rss version="${rssVersion}" xmlns:g="${namespace}"><channel></channel></rss>`;
    expect(feedKinds('GOOGLE_MERCHANT', rss('2.0', GOOGLE_NAMESPACE))).toEqual([]);
    expect(feedKinds('GOOGLE_MERCHANT', rss('3.0', GOOGLE_NAMESPACE))).toEqual(['ATTRIBUTE_VALUE_NOT_ALLOWED']);
    expect(feedKinds('GOOGLE_MERCHANT', rss('2.0', 'http://other.example/ns'))).toEqual([
      'ATTRIBUTE_VALUE_NOT_ALLOWED',
    ]);
    expect(feedKinds('ZBOZI', `${DECLARATION}<SHOP xmlns="${ZBOZI_NAMESPACE}x"></SHOP>`)).toEqual([
      'ATTRIBUTE_VALUE_NOT_ALLOWED',
    ]);
  });

  it('flags a listed element in a place its format does not give it', () => {
    expect(kinds(`${DECLARATION}<SHOP><IMGURL>https://cdn.obchod.cz/i.jpg</IMGURL></SHOP>`)).toEqual([
      'ELEMENT_OUT_OF_PLACE',
    ]);
    expect(kinds(`${DECLARATION}<SHOP><PRICE_VAT>1.00</PRICE_VAT></SHOP>`)).toEqual(['ELEMENT_OUT_OF_PLACE']);
    expect(kinds(frame('<SHOPITEM><ITEM_ID>1</ITEM_ID></SHOPITEM>'))).toEqual(['ELEMENT_OUT_OF_PLACE']);
    expect(kinds(frame('<DESCRIPTION>A<EAN>1</EAN></DESCRIPTION>'))).toEqual(['ELEMENT_OUT_OF_PLACE']);
    expect(kinds(`${DECLARATION}<SHOPITEM><ITEM_ID>1</ITEM_ID></SHOPITEM>`)).toEqual(['ELEMENT_OUT_OF_PLACE']);
    expect(sitemapKinds('<loc>https://obchod.cz/a</loc>')).toEqual(['ELEMENT_OUT_OF_PLACE']);
    expect(sitemapKinds('<sitemap><loc>https://obchod.cz/a</loc></sitemap>')).toEqual(['ELEMENT_OUT_OF_PLACE']);
    expect(sitemapKinds('<sitemap><loc>https://obchod.cz/a</loc></sitemap>', 'sitemapindex')).toEqual([]);
  });

  it('flags the credential shapes of a text and of an attribute that the first heuristics missed', () => {
    for (const secret of [
      '?token=abc123def',
      'password: hunter2',
      ['sk', 'live', '4eC39HqLyjWDarjtT1zdp7dc'].join('_'),
      'AKIAIOSFODNN7EXAMPLE',
      'Bearer\tabc123def456',
      'Bearer&#160;abc123def456',
      'Bearer&#9;abc123def456',
      'jsessionid=ABC123',
      'x-amz-signature',
    ]) {
      expect(kinds(frame(`<DESCRIPTION>Taška ${secret}</DESCRIPTION>`))).toEqual(['CREDENTIAL_IN_TEXT']);
    }
    expect(kinds(frame('<DESCRIPTION>Bearer abcdefghijklmnopqrstuvwxyz</DESCRIPTION>'))).toEqual([
      'CREDENTIAL_IN_TEXT',
    ]);
  });

  it('does not take ordinary words for a credential', () => {
    for (const text of [
      'Taška pro standard bearer team',
      'The bearer of good news',
      'Bearer bag, 5 pieces',
      'Tokens and keys for the board game',
      'Password manager hardware key',
      'Session of five films',
      "Victoria's Secret: Bombshell parfem",
      'Signature: edition 2024',
      'Token: collector coin',
      'Secret = garden',
    ]) {
      expect(kinds(frame(`<DESCRIPTION>${text}</DESCRIPTION>`))).toEqual([]);
    }
  });

  it('flags a credential in the path or the query of an address, not only in its query keys', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';
    for (const address of [
      `https://obchod.cz/dl/${jwt}`,
      'https://obchod.cz/a;jsessionid=ABC123',
      'https://obchod.cz/a%3Bjsessionid%3DABC123',
      'https://obchod.cz/token=abc123def/page',
      `https://obchod.cz/p?x=${jwt}`,
    ]) {
      expect(sitemapKinds(`<url><loc>${address}</loc></url>`)).toEqual(['ADDRESS_REFUSED']);
    }
    expect(publicLinkVerdict(`https://obchod.cz/dl/${jwt}`)).toEqual(Result.fail('CREDENTIAL_IN_PATH'));
    expect(publicLinkVerdict(`https://obchod.cz/p?x=${jwt}`)).toEqual(Result.fail('CREDENTIAL_IN_QUERY'));
    expect(ok('https://obchod.cz/p/kettle-1-5-l?variant=12')).toBe(true);
  });

  it('enforces the approved addresses: a hidden alias on the page host is not published, and only the channel link of a feed may be a root', () => {
    const rules = { approvedAddresses: new Set(['https://obchod.cz/p/kettle']), pageHosts: ['obchod.cz'] };
    const sitemap = (loc: string) =>
      publicDocumentLeaks(
        'SITEMAP',
        `${DECLARATION}<urlset xmlns="${SITEMAP_NAMESPACE}"><url><loc>${loc}</loc></url></urlset>`,
        rules,
      ).map(({ kind }) => kind);
    expect(sitemap('https://obchod.cz/p/kettle')).toEqual([]);
    expect(sitemap('https://obchod.cz/hidden-alias')).toEqual(['ADDRESS_NOT_APPROVED']);
    // A sitemap lists no root page unless the builder approved it: only a feed's channel link is public by being a root.
    expect(sitemap('https://obchod.cz/')).toEqual(['ADDRESS_NOT_APPROVED']);
    const feed = (channel: string, item: string) =>
      publicDocumentLeaks(
        'GOOGLE_MERCHANT',
        `${DECLARATION}<rss version="2.0" xmlns:g="${GOOGLE_NAMESPACE}"><channel><link>${channel}</link><item><link>${item}</link></item></channel></rss>`,
        rules,
      ).map(({ kind, name }) => `${kind}:${name}`);
    expect(feed('https://obchod.cz/', 'https://obchod.cz/p/kettle')).toEqual([]);
    expect(feed('https://obchod.cz/', 'https://obchod.cz/')).toEqual(['ADDRESS_NOT_APPROVED:link']);
    expect(feed('https://jiny.cz/', 'https://obchod.cz/p/kettle')).toEqual(['ADDRESS_REFUSED:link']);
  });
});

describe('Public errors (#1725)', () => {
  it('gives a reader one of two answers and the same one for every protected cause', () => {
    const causes: readonly InternalProblemCause[] = [
      'UNKNOWN_KEY',
      'MALFORMED_KEY',
      'WITHDRAWN',
      'OTHER_TENANT',
      'OTHER_APPLICATION',
      'NOT_PERMITTED',
      'PRODUCT_NOT_DISCLOSED',
      'ITEM_EXCLUDED',
      'OWNER_UNAVAILABLE',
      'OWNER_REFUSED_CONTEXT',
      'COVERAGE_GAP',
      'MANDATORY_FACT_UNVERIFIABLE',
      'HELD_COPY_NOT_CONFIRMED',
      'VALIDITY_BOUND_PASSED',
      'DATABASE_UNAVAILABLE',
    ];
    const answers = causes.map((cause) => {
      const answer = answerFor(
        publicProblemOf(cause) === 'NotFound'
          ? ({ _tag: 'NotFound' } as const)
          : ({ _tag: 'NotIssued', reason: 'NOT_ISSUED' } as const),
      );
      return JSON.stringify(answer);
    });
    expect(new Set(answers).size).toBe(2);
    expect(causes.filter((cause) => publicProblemOf(cause) === 'NotFound')).toEqual([
      'UNKNOWN_KEY',
      'MALFORMED_KEY',
      'WITHDRAWN',
      'OTHER_TENANT',
      'OTHER_APPLICATION',
      'NOT_PERMITTED',
      'PRODUCT_NOT_DISCLOSED',
      'ITEM_EXCLUDED',
    ]);
    for (const answer of answers) {
      expect(answer).not.toMatch(/tenant|disclos|exclud|owner|coverage|withdrawn/iu);
    }
  });

  it('keeps the serving answer of every not-issued reason the same, so the reason is not observable', () => {
    const reasons = ['EVIDENCE_EXPIRED', 'INVALIDATED', 'NOT_ACTIVE', 'NOT_ISSUED'] as const;
    expect(new Set(reasons.map((reason) => JSON.stringify(answerFor({ _tag: 'NotIssued', reason })))).size).toBe(1);
  });
});

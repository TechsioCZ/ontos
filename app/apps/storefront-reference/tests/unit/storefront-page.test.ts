import head from '@modern-js/runtime/head';
import { expect, it } from 'effect-rstest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';

import { keyed } from '../../src/storefront/keyed.ts';
import { hasOwnWords, labelsOf } from '../../src/storefront/labels.ts';
import { StorefrontPage } from '../../src/storefront/storefront-page.tsx';
import { productView } from '../support/page-fixtures.ts';

const render = (view: Parameters<typeof StorefrontPage>[0]['view']): string =>
  renderToString(createElement(head.HelmetProvider, {}, createElement(StorefrontPage, { view })));

const section = (id: string) => ({
  blocks: [{ id, kind: 'paragraph' as const, spans: [{ kind: 'text' as const, text: id }] }],
  title: 'Stejný nadpis',
});

/** The tag of the Variant link with this address, as written in the HTML. */
const variantLink = (html: string, variantId: string): string =>
  new RegExp(`<a[^>]*href="\\?variant=${variantId}"[^>]*>`, 'u').exec(html)?.[0] ?? '';

it('shows the Variant a valid link named as current, with its facts, in the first HTML', () => {
  const html = render(productView());
  expect(html).toContain('<h1>Kladivo</h1>');
  expect(variantLink(html, 'variant-2')).toContain('aria-current="true"');
  expect(variantLink(html, 'variant-1')).not.toContain('aria-current="true"');
  expect(html).toContain('120');
  expect(html).toContain('Dostupnost není jistá');
});

it('lets a page that runs no script choose a Variant: each one is a link to the page with the Variant named', () => {
  const html = render(productView());
  expect(variantLink(html, 'variant-1')).toContain('href="?variant=variant-1"');
});

it('says what is true when no Variant was named, and asks nothing', () => {
  const view = productView();
  const { product } = view;
  const {
    preselectedVariantId: _named,
    purchase: _facts,
    ...unnamed
  } = product ?? { name: '', purchaseScope: 'PUBLIC:-', variantParameter: '', variants: [] };
  const html = render({ ...view, product: unnamed });
  expect(html).toContain('Vyberte variantu');
  expect(html).not.toContain('120');
  expect(html).not.toContain('aria-current="true"');
});

it('says a Product with no Variants has none, in its own words', () => {
  const html = render({
    ...productView(),
    product: { name: 'Kladivo', purchaseScope: 'PUBLIC:-', variantParameter: 'variant', variants: [] },
  });
  expect(html).toContain('Tento produkt nemá žádné varianty');
});

it('writes the head from the verified view: title, canonical, reciprocal alternates, x-default and structured data without an Offer', () => {
  const html = render(productView());
  const written = html.slice(0, html.indexOf('<main'));
  expect(written).toContain('<title>Kladivo</title>');
  expect(written).toContain('rel="canonical"');
  expect(written).toMatch(/hrefLang="en-GB"/iu);
  expect(written).toMatch(/hrefLang="x-default"/iu);
  expect(written).toContain('content="index,follow"');
  expect(written).toContain('application/ld+json');
  expect(written).not.toContain('Offer');
});

it('writes an editor’s text as text, never as markup', () => {
  const view = productView({
    contents: [
      {
        blocks: [
          {
            id: 'p',
            kind: 'paragraph',
            spans: [{ kind: 'text', text: '<img src=x onerror=alert(1)><script>alert(2)</script>' }],
          },
        ],
        title: 'Popis',
      },
    ],
  });
  const html = render(view);
  expect(html).not.toContain('<img src=x');
  expect(html).not.toContain('<script>alert');
  expect(html).toContain('&lt;img src=x');
});

it('has its own words for Czech and English, and says it has none for another language instead of passing English off as it', () => {
  expect(hasOwnWords('cs-CZ')).toBe(true);
  expect(hasOwnWords('en')).toBe(true);
  expect(hasOwnWords('sk-SK')).toBe(false);
  expect(hasOwnWords('csb')).toBe(false);
  expect(labelsOf('csb').page.homeLabel).toBe(labelsOf('en').page.homeLabel);
});

it('gives two items of the same words a key of their own each, in an order that never changes', () => {
  const keys = keyed(['Totéž', 'Totéž', 'Kladivo', 'Totéž'], (words) => words).map(({ key }) => key);
  expect(new Set(keys).size).toBe(keys.length);
  expect(keyed(['Totéž', 'Totéž'], (words) => words).map(({ key }) => key)).toEqual(keys.slice(0, 2));
});

it('renders two crumbs and two sections of the same words', () => {
  const crumb = { href: 'https://shop.example.test/cs', name: 'Totéž' };
  const html = render(
    productView({ breadcrumb: [crumb, crumb, { name: 'Kladivo' }], contents: [section('a'), section('b')] }),
  );
  expect(html.split('Stejný nadpis')).toHaveLength(3);
});

it('ties the cells of a comparison table to their row and their column', () => {
  const html = render(
    productView({
      contents: [
        {
          blocks: [
            {
              columns: [{ header: 'Příkon', key: 'power', unit: 'W' }],
              id: 'c',
              kind: 'comparisonTable',
              rows: [{ cells: { power: [{ kind: 'text', text: '800' }] }, id: 'a', label: 'Model A' }],
            },
          ],
          title: 'Srovnání',
        },
      ],
    }),
  );
  expect(html).toMatch(/<th[^>]*scope="row"[^>]*>Model A<\/th>/u);
  expect(html).toMatch(/<th[^>]*scope="col"[^>]*>Položka<\/th>/u);
  expect(html).toMatch(/<th[^>]*scope="col"[^>]*>Příkon \(W\)<\/th>/u);
});

it('shows a delivered image at its address with its alt, and only the words of a blocked one', () => {
  const src = 'https://api.example.test/core/media/public/public-1';
  const placement = { decorative: false, kind: 'mediaPlacement' as const };
  const html = render(
    productView({
      contents: [
        {
          blocks: [
            { ...placement, alt: 'Vrtačka', id: 'a', media: { kind: 'DELIVERED', src } },
            { ...placement, alt: 'Kufr', id: 'b', media: { kind: 'BLOCKED_UPSTREAM' } },
          ],
          title: 'Obrázky',
        },
      ],
    }),
  );
  expect(html).toContain(`<img alt="Vrtačka" src="${src}"/>`);
  expect(html.match(/<img /gu)).toHaveLength(1);
  expect(html).toContain('Kufr');
});

it('shows a delivered decorative image with an empty alt, and nothing of a blocked one', () => {
  const src = 'https://api.example.test/core/media/public/public-2';
  const placement = { decorative: true, kind: 'mediaPlacement' as const };
  const html = render(
    productView({
      contents: [
        {
          blocks: [
            { ...placement, id: 'a', media: { kind: 'DELIVERED', src } },
            { ...placement, id: 'b', media: { kind: 'BLOCKED_UPSTREAM' } },
          ],
          title: 'Ozdoby',
        },
      ],
    }),
  );
  expect(html).toContain(`<img alt="" src="${src}"/>`);
  expect(html.match(/<img /gu)).toHaveLength(1);
});

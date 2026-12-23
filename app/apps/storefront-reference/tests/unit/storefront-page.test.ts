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

const axisKey = (name: string) => name.padEnd(64, '0');

/** The Product of the fixture with a colour and a size axis: red comes small and large, blue only large. */
const optionsView = (preselectedVariantId?: string) => {
  const view = productView();
  const {
    preselectedVariantId: _named,
    purchase: _facts,
    ...product
  } = view.product ?? {
    name: '',
    purchaseScope: 'PUBLIC:-',
    variantParameter: 'variant',
    variants: [],
  };
  const of = (id: string, colour: string, size: string) => ({
    axisValues: [
      { axisId: 'axis-colour', key: axisKey(colour) },
      { axisId: 'axis-size', key: axisKey(size) },
    ],
    id,
    label: id,
    unitId: 'unit-1',
  });
  return {
    ...view,
    product: {
      ...product,
      preselectedVariantId,
      variantAxes: [
        {
          id: 'axis-colour',
          label: 'Barva',
          values: [
            { items: [{ kind: 'controlled' as const, label: 'Červená', valueId: 'red' }], key: axisKey('a1') },
            { items: [{ kind: 'controlled' as const, valueId: 'value-blue' }], key: axisKey('a2') },
          ],
        },
        {
          id: 'axis-size',
          values: [
            {
              items: [{ amount: '10', kind: 'measurement' as const, unitId: 'unit-cm', unitLabel: 'cm' }],
              key: axisKey('b1'),
            },
            { items: [{ kind: 'special' as const, state: 'NOT_APPLICABLE' as const }], key: axisKey('b2') },
          ],
        },
      ],
      variants: [of('red-small', 'a1', 'b1'), of('red-large', 'a1', 'b2'), of('blue-large', 'a2', 'b2')],
    },
  };
};

/** The tag of the option whose words are these, as written in the HTML. */
const optionTag = (html: string, words: string): string =>
  new RegExp(`<(?:a|span)[^>]*>${words}</(?:a|span)>`, 'u').exec(html)?.[0] ?? '';

it('offers one choice per Variant Axis in the page model order, starting on the values of the Variant the page arrived with', () => {
  const html = render(optionsView('blue-large'));
  // Each axis is named by its label, or by its identity where it has none; no Variant is offered whole.
  expect(html.indexOf('<legend>Barva</legend>')).toBeLessThan(html.indexOf('<legend>axis-size</legend>'));
  expect(html).not.toContain('>red-small<');
  // A value is named by its label, a controlled one with none by its identity, a measurement in its Unit's label, a state in the page's words.
  expect(optionTag(html, 'value-blue')).toContain('aria-current="true"');
  expect(optionTag(html, 'Neuplatňuje se')).toContain('aria-current="true"');
  // A chosen value's link names no Variant, so it leaves the choice open again; another value's names the Variant it leads to.
  expect(optionTag(html, 'value-blue')).toContain('href="?"');
  expect(optionTag(html, 'Červená')).toContain('href="?variant=red-large"');
  // Blue comes only large: a small size is shown but cannot be chosen.
  expect(optionTag(html, '10 cm')).toMatch(/^<span[^>]*aria-disabled="true"/u);
  expect(optionTag(html, '10 cm')).not.toContain('href');
});

it('offers a material Catalog axis as an exact choice, and in the Variant choice nothing but the Catalog axes: no price or material filter', () => {
  const view = optionsView('red-large');
  const { product } = view;
  if (product === undefined) {
    throw new Error('the fixture has no Product');
  }
  const facts = productView().product?.purchase;
  const material = {
    ...view,
    product: {
      ...product,
      purchase: facts === undefined ? undefined : { ...facts, variantId: 'red-large' },
      variantAxes: (product.variantAxes ?? []).map((axis) =>
        axis.id === 'axis-colour'
          ? {
              ...axis,
              label: 'Materiál',
              values: [
                { items: [{ kind: 'controlled' as const, label: 'Dub', valueId: 'oak' }], key: axisKey('a1') },
                { items: [{ kind: 'controlled' as const, label: 'Buk', valueId: 'beech' }], key: axisKey('a2') },
              ],
            }
          : axis,
      ),
    },
  };
  const html = render(material);
  const choice = /<nav[^>]*aria-label="Varianta"[^>]*>[\s\S]*?<\/nav>/u.exec(html)?.[0] ?? '';
  const productSection = /<section>[\s\S]*?<\/section>/u.exec(html)?.[0] ?? '';
  expect(choice).not.toBe('');
  expect(productSection).toContain(choice);
  // One fieldset per Catalog axis, and no other control: no price or material filter widget in the choice or beside it.
  expect(choice.match(/<fieldset/gu)?.length).toBe(2);
  expect(choice.match(/<ul/gu)?.length).toBe(2);
  expect(choice).toContain('<legend>Materiál</legend>');
  expect(choice).not.toMatch(/Cena|price/iu);
  for (const control of ['<input', '<select', '<button', 'type="range"']) {
    expect(choice).not.toContain(control);
  }
  // The Product detail holds only the four Catalog axis values as links, and no form control of its own.
  expect(productSection.match(/<a[ >]/gu)?.length).toBe(4);
  expect(productSection.match(/<fieldset/gu)?.length).toBe(2);
  expect(productSection).not.toMatch(/<form|<input|<select|<button|type="range"/iu);
  // The material is chosen exactly, like any axis.
  expect(optionTag(html, 'Dub')).toContain('aria-current="true"');
  expect(optionTag(html, 'Buk')).toContain('href="?variant=blue-large"');
  // The chosen Variant's safe Price stays beside the choice; only the filter controls are gone.
  expect(productSection.slice(productSection.indexOf('</nav>'))).toContain('120');
});

it('offers every value a listed Variant has when no Variant was named, and asks nothing', () => {
  const html = render(optionsView());
  expect(html).not.toContain('aria-current="true"');
  expect(html).not.toContain('aria-disabled');
  expect(optionTag(html, 'Červená')).toContain('href="?variant=red-small"');
  expect(optionTag(html, 'Neuplatňuje se')).toContain('href="?variant=red-large"');
  expect(html).toContain('Vyberte variantu');
});

it('keeps the whole-Variant choice when two listed Variants have the same value on every axis', () => {
  const view = optionsView('red-small');
  const { product } = view;
  const twin = { ...product.variants[0], id: 'red-small-twin', label: 'red-small-twin' };
  const html = render({ ...view, product: { ...product, variants: [...product.variants, twin] } });
  expect(html).not.toContain('<legend>');
  expect(variantLink(html, 'red-small')).toContain('aria-current="true"');
  expect(variantLink(html, 'red-small-twin')).toContain('aria-current="false"');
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

it('shows no header or row label a published table leaves out, and its first row as the header when published so', () => {
  const html = render(
    productView({
      contents: [
        {
          blocks: [
            {
              columns: [{ key: 'power' }],
              firstRowIsHeader: true,
              id: 'c',
              kind: 'comparisonTable',
              rows: [
                { cells: { power: [{ kind: 'text', text: 'Příkon' }] }, id: 'h' },
                { cells: { power: [{ kind: 'text', text: '800' }] }, id: 'a' },
              ],
            },
          ],
          title: 'Srovnání',
        },
      ],
    }),
  );
  expect(html).not.toContain('Položka');
  expect(html).not.toMatch(/scope="row"/u);
  expect(html).toMatch(/<thead[^>]*>.*Příkon.*<\/thead>/su);
  expect(html).not.toMatch(/<tbody[^>]*>.*Příkon.*<\/tbody>/su);
  expect(html).toMatch(/<tbody[^>]*>.*800.*<\/tbody>/su);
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

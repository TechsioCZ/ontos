import type { PageView } from '@app/storefront-foundation/render/view';

const address = (path: string) => `https://shop.example.test${path}`;
const PRODUCT_PATH = address('/cs/produkt');
const UNIT = 'unit-1';
const PIECE = 'ks';
export const SCOPE = 'PUBLIC:-';

/** A Product page as the builder makes it: two Variants, one named by a valid link, with the facts read for it. */
export const productView = (overrides: Partial<PageView> = {}): PageView => ({
  breadcrumb: [
    { href: address('/cs'), name: 'Domů' },
    { href: PRODUCT_PATH, name: 'Kladivo' },
  ],
  contents: [],
  head: {
    alternates: [
      { href: PRODUCT_PATH, hreflang: 'cs-CZ' },
      { href: address('/en/product'), hreflang: 'en-GB' },
    ],
    canonical: PRODUCT_PATH,
    description: 'Popis kladiva',
    jsonLd: [{ '@context': 'https://schema.org', '@type': 'Product', name: 'Kladivo' }],
    language: 'cs-CZ',
    openGraph: { locale: 'cs_CZ', title: 'Kladivo', type: 'website', url: PRODUCT_PATH },
    robots: 'index,follow',
    title: 'Kladivo',
    xDefault: PRODUCT_PATH,
  },
  heading: 'Kladivo',
  kind: 'PRODUCT',
  language: 'cs-CZ',
  product: {
    description: 'Popis kladiva',
    name: 'Kladivo',
    preselectedVariantId: 'variant-2',
    purchase: {
      availability: { kind: 'INDETERMINATE' },
      price: { amount: '120', currencyCode: 'CZK', kind: 'PRICED' },
      quantity: '1',
      scope: SCOPE,
      unitId: UNIT,
      variantId: 'variant-2',
    },
    purchaseScope: SCOPE,
    variantParameter: 'variant',
    variants: [
      { id: 'variant-1', label: 'Malé', unitId: UNIT, unitLabel: PIECE },
      { id: 'variant-2', label: 'Velké', unitId: UNIT, unitLabel: PIECE },
    ],
  },
  revision: 7,
  ...overrides,
});

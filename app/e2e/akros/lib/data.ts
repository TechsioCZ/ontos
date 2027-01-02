/**
 * The catalogue records and rules the tests rely on: the inputs every expected value is computed from. A change here
 * is a decision; a change on the page that breaks one of these is a regression (or a catalogue edit to follow).
 */
export const CATALOG = {
  /** A top-level category with subcategories and many products. */
  category: { slug: 'srouby' },
  /** A query that matches a handful of products of that category and is not a product code. */
  filter: { query: 'DIN 933', matches: /DIN 933/iu },
  /** A query nothing matches. */
  filterNoMatch: 'zzzz-no-such-product',
  /**
   * A product with 350 variants, stocked in quantity. The variant table lists 20 per page, so the variant is one on the
   * first page (šroub M 2 x 5,(6hr.cz), DIN 933/A2, the first row), where it can be found without paging.
   */
  product: { slug: 'srouby-se-sestihrannou-hlavou-din-933-a2', variantCode: '10093300020005' },
} as const;

/**
 * The AKROS_B2B_TEST_* buyer's company: ABRA price class 3 and 45 % dealer discount, as for the first client. The cards'
 * amounts are their class 3 prices in ABRA; when ABRA reprices one of them, this fixture follows.
 */
export const COMPANY = {
  discountBps: 4_500,
  /** nýt 5 x12, base price 1,63 Kč. The discounted price is 0,5775 Kč: shown 0,58, charged unrounded. */
  card: { slug: 'nyty-trhaci-iso-15983-a2', code: '10733700050012', classNetMinor: 105, shownNetMinor: 58 },
  /** ABRA excludes this card from discounts (`discountsexcluded`), base price 108,58 Kč. */
  excludedCard: {
    slug: 'kotvy-friulsider-jednokonusove-pruvlakove-typ-fm-a4',
    code: '15FMNER4120160',
    classNetMinor: 9_531,
  },
  /** 100 pieces of `card`: 100 x 1,05 x 0,55 rounded once. */
  order: { quantity: 100, goodsNetMinor: 5_775 },
} as const;

export const CZ_MARKET = {
  vatRate: 21,
  minimumGoodsNetMinor: 5_000,
  freeShippingGoodsGrossMinor: 300_000,
  /** AKROS §15, DOP-11: address delivery below the free-shipping threshold, COD charged once. */
  shipping: { id: 'PPL', grossMinor: 13_000, vatRate: 21, codMinor: 4_000 },
  dpdShipping: { id: 'DPD', grossMinor: 15_000, vatRate: 21, codMinor: 5_000 },
  /** Bank transfer in advance: no fee. */
  payment: { id: 'BANK_TRANSFER_ADVANCE', feeMinor: 0 },
} as const;

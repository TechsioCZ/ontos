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

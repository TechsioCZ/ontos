export const PRODUCT_TITLE_PROJECTION_KEY = 'commerce.search.product-title';

/** A producer and query both use the exact Current Catalog locale tag, not a language family. */
export const productTitleProjection = (locale: string) => ({
  projectionKey: PRODUCT_TITLE_PROJECTION_KEY,
  sliceKey: locale,
  writerModuleKey: 'commerce.search',
});

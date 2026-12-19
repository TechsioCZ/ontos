/** The part of the render module a browser may run: plain data, its encodings and the selection state. */
export { publicRecordOf } from './public-record.ts';
export type { PublicPageRecord } from './public-record.ts';
export { isSafeHref, jsonForScript, safeHref } from './encoding.ts';
export {
  changeQuantity,
  INITIAL_QUANTITY,
  initialSelection,
  openChoice,
  PurchaseStatusSchema,
  purchaseStatus,
  receive,
  selectVariant,
} from './interaction.ts';
export type { PurchaseAsk, PurchaseStatus, SelectionState, Transition } from './interaction.ts';
export {
  PageViewKindSchema,
  RenderAvailabilityFactSchema,
  RenderNotReadReasonSchema,
  RenderPurchaseFactsSchema,
  RenderRobotsSchema,
  RenderStockKindSchema,
  RenderUnpricedOutcomeSchema,
} from './page-view.ts';
export {
  StorefrontProductSearchResponseSchema,
  StorefrontSearchFiltersSchema,
  StorefrontSearchResponseSchema,
  StorefrontSearchSortSchema,
  StorefrontSearchSuggestionsResponseSchema,
} from './search.ts';
export type {
  StorefrontProductSearchResponse,
  StorefrontSearchCategory,
  StorefrontSearchContent,
  StorefrontSearchLink,
  StorefrontSearchProduct,
  StorefrontSearchFacet,
  StorefrontSearchFacets,
  StorefrontSearchFacetKey,
  StorefrontSearchFacetValue,
  StorefrontSearchFilters,
  StorefrontSearchResponse,
  StorefrontSearchSort,
  StorefrontSearchSuggestionsResponse,
} from './search.ts';
export type {
  JsonLdValue,
  MediaState,
  PageView,
  RenderAlternate,
  RenderAttribution,
  RenderBlock,
  RenderBreadcrumb,
  RenderContentSection,
  RenderGeneralBlock,
  RenderHead,
  RenderJsonLd,
  RenderLegal,
  RenderOpenGraph,
  RenderProduct,
  RenderPriceFact,
  PageViewKind,
  RenderAvailabilityFact,
  RenderNotReadReason,
  RenderPurchaseFacts,
  RenderStockKind,
  RenderUnpricedOutcome,
  RenderRobots,
  RenderSource,
  RenderSpan,
  RenderSpans,
  RenderTableColumn,
  RenderTableRow,
  RenderVariant,
  RenderVariantAxis,
  RenderVariantAxisItem,
  RenderVariantAxisValue,
} from './page-view.ts';

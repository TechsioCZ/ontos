/** Renders server-side pages. */
export const STOREFRONT_RENDER_ENTRY = '@app/storefront-foundation/render' as const;

export { homepageAlternateLimit } from '../address/links.ts';
export { verifyAlternates } from './alternates.ts';
export type { AlternatesAsk, VerifiedAlternates } from './alternates.ts';
export { linkKey, linkTargetsOf, MAXIMUM_CHECKED_LINKS, resolveContentLinks } from './content-links.ts';
export type { LinkIndex, LinkResolution, PublishedLinkTarget } from './content-links.ts';
export { contentSectionOf } from './content-section.ts';
export type { MediaIndex } from './content-section.ts';
export { AlternateUnverifiedError } from './alternate-unverified-error.ts';
export { PageRevisionChangedError } from './page-revision-changed-error.ts';
export { RenderCapabilityMissingError } from './render-capability-missing-error.ts';
export { buildPageView } from './page-builder.ts';
export type { PageBuild, PagePresentation } from './page-builder.ts';
export { CategoryPageRenderer, categoryPageUnavailable } from './category-page-renderer.ts';
export type { CategoryPage, CategoryPageRendererService } from './category-page-renderer.ts';
export { coreMediaDelivery, MediaDelivery, mediaDeliveryBlocked } from './media-delivery.ts';
export type { MediaDeliveryService, PlacedMedia } from './media-delivery.ts';
export { routeRequestOf } from './route-request.ts';
export type { RouteRequestBase } from './route-request.ts';
export { audienceOf, isQuantity, purchaseScopeOf, readPurchaseFacts } from './purchase-facts.ts';
export type { PurchaseAsk as PurchaseRead, PurchaseAudience } from './purchase-facts.ts';
export { guardRenderFailure, MAXIMUM_PAGE_BYTES } from './render-failure-guard.ts';
export type { RenderContext, RenderGuardOptions } from './render-failure-guard.ts';
export {
  articleJsonLd,
  breadcrumbJsonLd,
  headOf,
  openGraphLocale,
  productJsonLd,
  publisherNameOf,
  seoTextOf,
} from './seo.ts';
export type { HeadInput, SeoField } from './seo.ts';
export {
  changeQuantity,
  initialSelection,
  isSafeHref,
  jsonForScript,
  openChoice,
  PageViewKindSchema,
  PurchaseStatusSchema,
  publicRecordOf,
  purchaseStatus,
  receive,
  RenderAvailabilityFactSchema,
  RenderNotReadReasonSchema,
  RenderPurchaseFactsSchema,
  RenderRobotsSchema,
  safeHref,
  selectVariant,
} from './view/index.ts';
export type {
  PublicPageRecord,
  JsonLdValue,
  MediaState,
  PageView,
  PageViewKind,
  PurchaseAsk as SelectionAsk,
  PurchaseStatus,
  RenderAvailabilityFact,
  RenderNotReadReason,
  RenderStockKind,
  RenderUnpricedOutcome,
  RenderRobots,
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
  RenderPriceFact,
  RenderProduct,
  RenderPurchaseFacts,
  RenderSource,
  RenderSpan,
  RenderSpans,
  RenderTableColumn,
  RenderTableRow,
  RenderVariant,
  RenderVariantAxis,
  RenderVariantAxisItem,
  RenderVariantAxisValue,
  SelectionState,
  Transition,
} from './view/index.ts';
export type { StorefrontLinks } from '../address/links.ts';

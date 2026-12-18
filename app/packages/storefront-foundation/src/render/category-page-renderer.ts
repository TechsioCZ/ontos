import '../d24/server-only.ts';
import { Context, Effect, Layer } from 'effect';

import type { PublicProductCategory } from '../resolution/category-facts.ts';
import { RenderCapabilityMissingError } from './render-capability-missing-error.ts';
import type { RenderBreadcrumb, RenderContentSection } from './view/page-view.ts';

export interface CategoryPage {
  readonly breadcrumb: readonly RenderBreadcrumb[];
  readonly contents: readonly RenderContentSection[];
  readonly heading: string;
}

export interface CategoryPageRendererService {
  readonly render: (category: PublicProductCategory) => Effect.Effect<CategoryPage, RenderCapabilityMissingError>;
}

/**
 * The renderer of a Product Category page. A Category page needs a public Category read and a listing no owner publishes,
 * so the one renderer there is fails with the missing capability: a Category is never built from a Product list, a slug
 * or Search, and never answered as a page (issues 451, 700 and 1422).
 */
export class CategoryPageRenderer extends Context.Service<CategoryPageRenderer, CategoryPageRendererService>()(
  '@app/storefront-foundation/render/category-page-renderer/CategoryPageRenderer',
) {}

export const categoryPageUnavailable = Layer.succeed(CategoryPageRenderer, {
  render: () =>
    Effect.fail(new RenderCapabilityMissingError({ capability: 'PRODUCT_CATEGORY_LISTING', owners: [451, 700, 1422] })),
});

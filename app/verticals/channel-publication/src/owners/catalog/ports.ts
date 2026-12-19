import { Layer } from 'effect';

import { CatalogCategoriesPort } from '../../feeds/categories.ts';
import { CatalogCategoryConfirmationPort } from '../../operations/category-confirmation.ts';
import { CatalogOffersPort } from '../../ports/catalog-offers.ts';
import { catalogCategoriesWith, catalogCategoryConfirmationWith } from './categories.ts';
import { catalogOffersWith } from './offers.ts';
import type { CatalogSourceAsk } from './source.ts';

/* The Catalog ports over the one governed Read; a composition that has no `ask` keeps the unavailable bindings. */
export const catalogOwnerPortsWith = (ask: CatalogSourceAsk) =>
  Layer.mergeAll(
    Layer.succeed(CatalogOffersPort, catalogOffersWith(ask)),
    Layer.succeed(CatalogCategoriesPort, catalogCategoriesWith(ask)),
    Layer.succeed(CatalogCategoryConfirmationPort, catalogCategoryConfirmationWith(ask)),
  );

import { defineScopedRoutine } from '@app/core-runtime';
import { Schema } from 'effect';

import { ProductCategoryRefSchema } from '../resources/product-category.ts';
import { CatalogSearchLocaleSchema } from './catalog-search-basis.ts';

/** Most Categories one Search answer names: the largest Full Search page a storefront asks for. */
export const PUBLIC_CATEGORY_SEARCH_LIMIT = 24;

/**
 * The public Categories a storefront visitor may find in one exact locale. Catalog decides only which Categories and
 * labels are public; Search matches the typed query against them with Core's lexical matching (the storefront's word
 * prefix, typo, synonym and Czech word-form settings). Decode a question with it before running the routine.
 */
export const PublicCategorySearchRequestSchema = Schema.Struct({
  locale: CatalogSearchLocaleSchema,
});

/**
 * Catalog's owner-published SQL read `catalog.public_category_search`, run by the caller inside its own scoped
 * transaction (DATABASE_TRUST_BOUNDARIES, "Owner-published read functions"). Argument after the verified Tenant: a
 * decoded `PublicCategorySearchRequestSchema`'s locale. Rows, by Category: every ACTIVE Category while Catalog's public
 * discovery profile grants the Category identity DISPLAY and its label in the locale both DISPLAY and MATCH, and
 * `title` is that approved label. A hidden Category, or one without a granted label in the locale, is never a row.
 */
export const publicCategorySearchRoutine = defineScopedRoutine({
  name: 'public_category_search',
  ownerModuleKey: 'commerce.catalog',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'text' },
  ],
  resultSchema: Schema.Struct({
    categoryId: ProductCategoryRefSchema.fields.resourceId,
    title: Schema.String.check(Schema.isMinLength(1), Schema.isTrimmed()),
  }),
  routineKey: 'commerce.catalog.public-category-search',
  schema: 'catalog',
});

import { defineScopedRoutine } from '@app/core-runtime';
import { Schema } from 'effect';

import { ProductCategoryRefSchema } from '../resources/product-category.ts';
import { CatalogSearchLocaleSchema } from './catalog-search-basis.ts';

/** Most Categories one answer names: the largest Full Search page a storefront asks for. */
export const PUBLIC_CATEGORY_SEARCH_LIMIT = 24;

/**
 * Product Categories a storefront visitor may find by a typed query in one exact locale. The query is matched by folded
 * tokens against the Category's public label in `locale`; with `wordPrefix` a query token may be a prefix of a label
 * token, as the storefront's word-prefix matching allows. Decode a question with it before running the routine.
 */
export const PublicCategorySearchRequestSchema = Schema.Struct({
  limit: Schema.Int.check(Schema.isBetween({ maximum: PUBLIC_CATEGORY_SEARCH_LIMIT, minimum: 1 })),
  locale: CatalogSearchLocaleSchema,
  query: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  wordPrefix: Schema.Boolean,
});

/**
 * Catalog's owner-published SQL read `catalog.public_category_search`, run by the caller inside its own scoped
 * transaction (DATABASE_TRUST_BOUNDARIES, "Owner-published read functions"). Arguments after the verified Tenant: a
 * decoded `PublicCategorySearchRequestSchema`'s locale, query, word prefix and limit. Rows are best first: the ACTIVE
 * Categories answered only while Catalog's public discovery profile grants the Category identity and its label in the
 * locale both DISPLAY and MATCH, and `title` is that approved label.
 */
export const publicCategorySearchRoutine = defineScopedRoutine({
  name: 'public_category_search',
  ownerModuleKey: 'commerce.catalog',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'boolean' },
    { source: 'input', type: 'integer' },
  ],
  resultSchema: Schema.Struct({
    categoryId: ProductCategoryRefSchema.fields.resourceId,
    title: Schema.String.check(Schema.isMinLength(1), Schema.isTrimmed()),
  }),
  routineKey: 'commerce.catalog.public-category-search',
  schema: 'catalog',
});

import { defineScopedRoutine } from '@app/core-runtime';
import { Schema } from 'effect';

import { ProductCategoryRefSchema } from '../resources/product-category.ts';

/**
 * Catalog's owner-published SQL read `catalog.public_category_search`: the public Category search of
 * `public-category-search`, run by the caller inside its own scoped transaction. Arguments after the verified Tenant:
 * locale, query, word prefix, limit (1 to `PUBLIC_CATEGORY_SEARCH_LIMIT`). Rows are best first; a row is answered only
 * while Catalog's public discovery profile grants the Category identity and its label in the locale both DISPLAY and
 * MATCH, and `title` is that approved label.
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

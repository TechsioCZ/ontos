import { Context } from 'effect';

import type { catalogRelations } from '../../../../verticals/catalog/tests/support/cart-world-owner-services.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';

/** Catalog's tables through a test database client (its own file: one service class per file). */
export class CatalogDatabase extends Context.Service<
  CatalogDatabase,
  TestDatabaseFromClient<typeof catalogRelations>
>()('@app/shell-super-app/tests/support/commerce-storefront-cart-catalog-database/CatalogDatabase') {}

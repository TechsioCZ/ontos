import type { SQL } from 'drizzle-orm';
import { sql } from 'drizzle-orm';

import { productCategories } from '../database/schema.ts';

/**
 * Every Category customers must not see: the hidden ones and everything below them. `union` keeps each Category once,
 * so the walk reaches any depth and stops on a cycle.
 */
export const hiddenCategorySubtree = (tenantId: string): SQL => sql`
  with recursive hidden_categories (category_id) as (
    select h.category_id from ${productCategories} h where h.tenant_id = ${tenantId}::uuid and h.hidden
    union
    select child.category_id from hidden_categories parent
    join ${productCategories} child
      on child.tenant_id = ${tenantId}::uuid and child.parent_category_id = parent.category_id
  )
  select category_id from hidden_categories`;

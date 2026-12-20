import { categoryReferenceId } from '../../packages/merchandise-storefront-contracts/src/category-reference.ts';
import { Effect, Schema, Option } from 'effect';
import { RecordsRequestSchema, RecordsResponseSchema } from '../../verticals/merchandise/shared/apis/records.ts';
import { ContentLinkTargetSchema } from '../../packages/content-contracts/src/document/inline.ts';
import type { ContentLinkTarget } from '../../packages/content-contracts/src/document/inline.ts';
import type { SeedClient } from './seed-client.mts';
import { DemoSeedError } from './seed-client.mts';

/**
 * The catalog destinations an imported text may link to. Only categories: Content shows a text that names a Product
 * only after Assortment decides the Product's visibility, and the AKROS Tenants do not run Assortment, so one
 * product link made the Storefront API refuse the whole article (STOREFRONT_NOT_PERMITTED). A product link stays
 * plain text.
 */
export const blogCatalog = (client: SeedClient, tenantId: string, legalEntityId: string) =>
  Effect.gen(function* catalog() {
    const targets = new Map<string, ContentLinkTarget>();
    const ambiguous = new Set<string>();
    const index = (slug: string | undefined, resourceId: string) => {
      if (
        slug === undefined ||
        slug === '' ||
        ambiguous.has(slug) ||
        !Schema.is(Schema.String.check(Schema.isUUID()))(resourceId)
      ) {
        return;
      }
      const ref = { moduleId: 'commerce.catalog', resourceId, tenantId };
      const target = Schema.decodeUnknownOption(ContentLinkTargetSchema)({
        productCategoryRef: { ...ref, resourceType: 'commerce.catalog.product-category' },
        type: 'productCategory',
      });
      if (Option.isNone(target)) {
        return;
      }
      if (targets.has(slug)) {
        ambiguous.add(slug);
        targets.delete(slug);
      } else {
        targets.set(slug, target.value);
      }
    };
    const page = yield* client.call(
      'merchandise',
      '/reads/records',
      Schema.toEncoded(RecordsRequestSchema),
      { view: { includeCategories: true, limit: 1, offset: 0, ordersLimit: 0, summary: true } },
      Schema.toEncoded(RecordsResponseSchema),
    );
    if (page.categories === undefined) {
      return yield* new DemoSeedError({ reason: 'Incomplete catalog' });
    }
    for (const category of page.categories) {
      index(category.slug, categoryReferenceId(legalEntityId, category.id));
    }
    return targets;
  });

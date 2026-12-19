import { categoryReferenceId } from '../../packages/merchandise-storefront-contracts/src/category-reference.ts';
import { Effect, Schema, Option } from 'effect';
import { RecordsRequestSchema, RecordsResponseSchema } from '../../verticals/merchandise/shared/apis/records.ts';
import { ContentLinkTargetSchema } from '../../packages/content-contracts/src/document/inline.ts';
import type { ContentLinkTarget } from '../../packages/content-contracts/src/document/inline.ts';
import type { SeedClient } from './seed-client.mts';
import { DemoSeedError } from './seed-client.mts';

export const blogCatalog = (client: SeedClient, tenantId: string, legalEntityId: string) =>
  Effect.gen(function* catalog() {
    const targets = new Map<string, ContentLinkTarget>();
    const ambiguous = new Set<string>();
    const index = (slug: string | undefined, resourceId: string, category: boolean) => {
      if (
        slug === undefined ||
        slug === '' ||
        ambiguous.has(slug) ||
        !Schema.is(Schema.String.check(Schema.isUUID()))(resourceId)
      ) {
        return;
      }
      const ref = { moduleId: 'commerce.catalog', resourceId, tenantId };
      const target = Schema.decodeUnknownOption(ContentLinkTargetSchema)(
        category
          ? {
              productCategoryRef: { ...ref, resourceType: 'commerce.catalog.product-category' },
              type: 'productCategory',
            }
          : { productRef: { ...ref, resourceType: 'commerce.catalog.product' }, type: 'product' },
      );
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
    let offset = 0;
    let revision: number | undefined;
    do {
      const page = yield* client.call(
        'merchandise',
        '/reads/records',
        Schema.toEncoded(RecordsRequestSchema),
        { view: { includeCategories: offset === 0, limit: 250, offset, ordersLimit: 0, summary: true } },
        Schema.toEncoded(RecordsResponseSchema),
      );
      if (page.totalProducts === undefined || (revision !== undefined && revision !== page.revision)) {
        return yield* new DemoSeedError({ reason: 'Incomplete or changing catalog' });
      }
      ({ revision } = page);
      for (const category of page.categories ?? []) {
        index(category.slug, categoryReferenceId(legalEntityId, category.id), true);
      }
      for (const product of page.products) {
        index(product.slug, product.id, false);
        if (product.sku !== product.slug) {
          index(product.sku, product.id, false);
        }
      }
      offset += page.products.length;
      if (offset >= page.totalProducts) {
        break;
      }
      if (!page.products.length) {
        return yield* new DemoSeedError({ reason: 'Incomplete catalog page' });
      }
    } while (true);
    return targets;
  });

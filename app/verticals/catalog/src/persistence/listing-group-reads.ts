import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { and, asc, eq, exists, gt, inArray, or, sql } from 'drizzle-orm';
import { Effect } from 'effect';
import type { ListingGroupsRequest, ListingGroupsResponse } from '../../shared/apis/listing-groups.ts';
import {
  listingGroupCategories as categories,
  listingGroupMembers as members,
  listingGroups as groups,
  listingGroupTexts as texts,
  productVariants,
  products,
} from '../database/schema.ts';
import { listingPersistenceForScope, listingUnavailable } from './listing-group-persistence.ts';
import { productPageServicesForScope } from './product-page-reads.ts';

type Branch = ListingGroupsResponse['branches'][number];
/** Missing DISPLAY approval, hidden nodes and broken ancestry all withhold the whole path. */
export const listingPaths = (branches: readonly Branch[]) => {
  const nodes = new Map(branches.map((node) => [node.categoryId, node]));
  const paths = new Map<string, readonly string[]>();
  for (const node of branches) {
    const path = new Set<string>();
    let next: string | undefined = node.categoryId;
    while (next !== undefined && !path.has(next)) {
      const ancestor = nodes.get(next);
      if (ancestor === undefined) {
        break;
      }
      path.add(next);
      next = ancestor.parentId;
    }
    if (next === undefined) {
      paths.set(node.categoryId, [...path]);
    }
  }
  return paths;
};

/** Protected candidates only. The Storefront API must additionally intersect exact members with Assortment. */
export const listingReadsForScope = (transaction: Parameters<ReadServiceFactory<void>>[0], scope: OperationalScope) => {
  const { tenantId } = scope;
  const service = listingPersistenceForScope(transaction, scope);
  return Effect.fn('ListingGroup.candidates')(function* listCandidates(input: ListingGroupsRequest) {
    const { locale } = input;
    const { page } = yield* productPageServicesForScope(transaction, scope);
    const tree = yield* page.hierarchy(locale);
    const branches = tree.map(({ categoryId, name, parentId }) =>
      parentId === null ? { categoryId, name } : { categoryId, name, parentId },
    );
    const paths = listingPaths(branches);
    const filter = input.operation === 'PAGE' ? input.categoryId : undefined;
    const eligible = [...paths].flatMap(([id, path]) => (filter === undefined || path.includes(filter) ? [id] : []));
    const limit = input.operation === 'PAGE' ? input.limit : 24;
    const order = sql<string>`${groups.groupId} collate "C"`;
    const found = yield* transaction
      .select({ id: groups.groupId, revision: groups.revision })
      .from(groups)
      .innerJoin(
        texts,
        and(eq(texts.tenantId, groups.tenantId), eq(texts.groupId, groups.groupId), eq(texts.locale, locale)),
      )
      .where(
        and(
          eq(groups.tenantId, tenantId),
          eq(groups.retired, false),
          input.operation === 'PAGE' && input.afterGroupId !== undefined ? gt(order, input.afterGroupId) : undefined,
          input.operation === 'IDS' ? inArray(groups.groupId, [...input.groupIds]) : undefined,
          input.operation === 'SLUGS' ? inArray(texts.slug, [...input.slugs]) : undefined,
          exists(
            transaction
              .select({ id: members.memberId })
              .from(members)
              .innerJoin(
                productVariants,
                and(
                  eq(productVariants.tenantId, members.tenantId),
                  eq(productVariants.variantId, members.variantId),
                  eq(productVariants.productId, members.productId),
                ),
              )
              .innerJoin(
                products,
                and(eq(products.tenantId, members.tenantId), eq(products.productId, members.productId)),
              )
              .where(
                and(
                  eq(members.tenantId, tenantId),
                  eq(members.groupId, groups.groupId),
                  eq(products.lifecycleState, 'ACTIVE'),
                  eq(productVariants.lifecycleState, 'ACTIVE'),
                  input.operation === 'MEMBERS'
                    ? or(
                        ...input.selections.map((row) =>
                          and(eq(members.productId, row.productId), eq(members.variantId, row.variantId)),
                        ),
                      )
                    : undefined,
                ),
              ),
          ),
          filter === undefined
            ? undefined
            : exists(
                transaction
                  .select({ id: categories.groupId })
                  .from(categories)
                  .where(
                    and(
                      eq(categories.tenantId, tenantId),
                      eq(categories.groupId, groups.groupId),
                      inArray(categories.categoryId, eligible),
                    ),
                  ),
              ),
        ),
      )
      .orderBy(asc(order))
      .limit(limit + 1)
      .pipe(Effect.mapError(listingUnavailable));
    const heads = found.slice(0, limit);
    const rows = yield* service.load(
      heads.map((row) => row.id),
      true,
    );
    if (heads.some((head) => !rows.some((row) => row.groupId === head.id && row.revision === head.revision))) {
      return yield* listingUnavailable('Concurrent listing update');
    }
    const assets = yield* service.assets(rows);
    const included = new Set<string>();
    const candidates: ListingGroupsResponse['groups'][number][] = [];
    for (const row of rows) {
      const localized = row.localized.find((item) => item.locale === locale);
      if (
        localized === undefined ||
        row.members.length === 0 ||
        (input.operation === 'MEMBERS' &&
          !row.members.some((member) =>
            input.selections.some(
              (query) => query.productId === member.productId && query.variantId === member.variantId,
            ),
          ))
      ) {
        continue;
      }
      const categoryIds = row.categoryIds.filter((id) => paths.has(id));
      for (const id of categoryIds) {
        for (const ancestor of paths.get(id) ?? []) {
          included.add(ancestor);
        }
      }
      candidates.push({
        categoryIds,
        groupId: row.groupId,
        members: row.members.map(({ imageAssignmentIds, memberId, productId, variantId }) => ({
          imageAssetIds: imageAssignmentIds.flatMap((id) => assets.get(`${productId}:${id}`) ?? []),
          memberId,
          productId,
          variantId,
        })),
        name: localized.name,
        revision: row.revision,
        slug: localized.slug,
      });
    }
    const last = heads.at(-1);
    const result = {
      branches: branches.filter((node) => included.has(node.categoryId)),
      groups: candidates,
    };
    return last !== undefined && found.length > limit ? { ...result, nextGroupId: last.id } : result;
  });
};

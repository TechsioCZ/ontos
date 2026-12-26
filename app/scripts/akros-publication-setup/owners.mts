import { computeCanonicalValueHash } from '../../packages/core-runtime/src/actions/canonical-value-hash.ts';
import { Effect, Schema } from 'effect';
import type { OperatorSession } from '../inventory-sharing-setup/operator.mts';
import type { AkrosManifest } from '../akros-catalog-import/manifest.mts';
import { executeListProductCategoriesWithAuthorization } from '../../verticals/catalog/src/api/list-product-categories-client.ts';
import { executeListingGroupStateWithAuthorization } from '../../verticals/catalog/src/api/listing-group-state-client.ts';
import { executeListingGroupsWithAuthorization } from '../../verticals/catalog/src/api/listing-groups-client.ts';
import { executeProductPageWithAuthorization } from '../../verticals/catalog/src/api/product-page-client.ts';
import { ListingGroupsRequestSchema } from '../../verticals/catalog/shared/apis/listing-groups.ts';
import { ProductPageRequestSchema } from '../../verticals/catalog/shared/apis/product-page.ts';
import type {
  ListProductCategoriesRequest,
  ListProductCategoriesResponseSchema,
} from '../../verticals/catalog/shared/apis/list-product-categories.ts';
import type { ListingGroup } from '../../verticals/catalog/shared/domain/listing-group-contract.ts';
import type { ListingGroupsResponse } from '../../verticals/catalog/shared/apis/listing-groups.ts';
import type { ProductPageItem } from '../../verticals/catalog/shared/apis/product-page.ts';
import { failure } from './plan.mts';
import type { Selection, Snapshot } from './plan.mts';

export const owners = (issue: OperatorSession, tenantId: string) => {
  let writes = 0;
  const write = <Input, Response, ClientError, Result>(
    name: string,
    payload: Input,
    execute: (
      input: Input,
      authorization: Effect.Success<ReturnType<OperatorSession>>['authorization'],
      correlation: string,
      options: { baseUrl: URL; compositionRevision: string; idempotencyKey: string },
    ) => Effect.Effect<Response, ClientError>,
    result: Schema.Schema<Result>,
    slots = 1,
  ) =>
    Effect.gen(function* action() {
      if (writes + slots > 100) {
        return yield* failure('Reached the 100-Action budget. Repeat the dry run and apply the remaining targets.');
      }
      if (writes > 0) {
        yield* Effect.sleep('500 millis');
      }
      const { authorization, correlation, options } = yield* issue(
        name === 'discovery' ? 'catalog' : 'storefront-registry',
        'tenant',
      );
      // There is no operator read of a different client's binding. Ask the owner anew (its registration
      // is a semantic no-op for the same scope), never replay a receipt from before a revocation.
      const idempotencyKey =
        name === 'client' ? correlation : `publication-${computeCanonicalValueHash([tenantId, name, payload])}`;
      writes += 1;
      const answer = yield* execute(payload, authorization, correlation, { ...options, idempotencyKey }).pipe(
        Effect.mapError(() =>
          failure(
            `${name} Action refused or unavailable. Check current revisions, grants and permissions; no automatic retry.`,
          ),
        ),
      );
      if (!Schema.is(result)(answer)) {
        return yield* failure(`${name} has no committed owner result; check pending approvals`);
      }
      return answer;
    });
  return { issue, write };
};
export type Owners = ReturnType<typeof owners>;

export const snapshot = Effect.fn('Publication.catalogSnapshot')(function* snapshot(
  manifest: AkrosManifest,
  selection: Selection,
  issue: OperatorSession,
) {
  const groups = new Map<string, ListingGroup>();
  const products = new Map<string, ProductPageItem>();
  const categories = new Map<string, (typeof ListProductCategoriesResponseSchema.Type.categories)[number]>();
  const branches = new Map<string, ListingGroupsResponse['branches'][number]>();
  const knownIdentities = new Set<string>();
  const catalog = issue('catalog', 'tenant');
  const groupIds = manifest.groups.map((group) => group.groupId);
  const productIds = [...new Set(manifest.groups.flatMap((group) => group.members.map((member) => member.productId)))];
  const locales = new Set(manifest.groups.flatMap((group) => group.localized.map((text) => text.locale)));
  if (!locales.has(selection.catalogLocale) || locales.size > 3) {
    return yield* failure('No matching listing locale, or inconsistent manifest locales');
  }
  for (let index = 0; index < groupIds.length; index += 24) {
    const ids = groupIds.slice(index, index + 24);
    const { authorization, correlation, options } = yield* catalog;
    const state = yield* executeListingGroupStateWithAuthorization(
      { groupIds: ids, operation: 'STATE' },
      authorization,
      correlation,
      options,
    ).pipe(Effect.mapError(() => failure('Cannot verify current listing membership')));
    if (state.operation !== 'STATE') {
      return yield* failure('Unexpected listing state response');
    }
    for (const group of state.groups) {
      groups.set(group.groupId, group);
    }
    // An approved path in another language proves the non-linguistic identity grant, not this label.
    for (const locale of locales) {
      const input = yield* Schema.decodeUnknownEffect(ListingGroupsRequestSchema)({
        groupIds: ids,
        locale,
        operation: 'IDS',
      });
      const ctx = yield* catalog;
      const response = yield* executeListingGroupsWithAuthorization(
        input,
        ctx.authorization,
        ctx.correlation,
        ctx.options,
      ).pipe(Effect.mapError(() => failure('Cannot verify displayed category paths')));
      for (const node of response.branches) {
        knownIdentities.add(node.categoryId);
        if (locale === selection.catalogLocale) {
          branches.set(node.categoryId, node);
        }
      }
    }
  }
  for (let index = 0; index < productIds.length; index += 50) {
    const input = yield* Schema.decodeUnknownEffect(ProductPageRequestSchema)({
      lifecycles: ['ACTIVE'],
      limit: 50,
      locale: selection.catalogLocale,
      offset: 0,
      productIds: productIds.slice(index, index + 50),
    });
    const { authorization, correlation, options } = yield* catalog;
    const page = yield* executeProductPageWithAuthorization(input, authorization, correlation, options).pipe(
      Effect.mapError(() => failure('Cannot verify active Products and display decisions')),
    );
    for (const item of page.items) {
      products.set(item.productRef.resourceId, item);
    }
  }
  let request: ListProductCategoriesRequest = { limit: 200 };
  while (true) {
    const { authorization, correlation, options } = yield* catalog;
    const page = yield* executeListProductCategoriesWithAuthorization(
      request,
      authorization,
      correlation,
      options,
    ).pipe(Effect.mapError(() => failure('Cannot read current category hierarchy')));
    let last = request.afterCategoryId;
    for (const row of page.categories) {
      if (last !== undefined && row.categoryId <= last) {
        return yield* failure('Inconsistent category order');
      }
      categories.set(row.categoryId, row);
      last = row.categoryId;
    }
    if (page.nextAfterCategoryId === undefined) {
      break;
    }
    if (page.categories.length === 0 || last !== page.nextAfterCategoryId) {
      return yield* failure('Invalid category cursor');
    }
    request = { afterCategoryId: page.nextAfterCategoryId, limit: 200 };
  }
  return { branches, categories, groups, knownIdentities, products } satisfies Snapshot;
});

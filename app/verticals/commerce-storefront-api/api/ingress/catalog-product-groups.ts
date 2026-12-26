import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import {
  STOREFRONT_PRODUCT_FACTS_MAXIMUM,
  StorefrontProductGroupsSchema,
} from '@app/commerce-storefront-api-contracts/storefront-catalog-reads';
import type {
  StorefrontProductFacts,
  StorefrontProductGroups,
  StorefrontProductGroupsQuestion,
} from '@app/commerce-storefront-api-contracts/storefront-catalog-reads';
import { Effect, Match, Schema } from 'effect';
import { includePaths, readDisclosedProducts } from './catalog-product-facts.ts';
import { groupBinding, openGroupPosition, sealGroupPosition } from './catalog-product-group-cursor.ts';
import type { GroupPosition } from './catalog-product-group-cursor.ts';
import { callStorefrontOwner } from './channel-gateway.ts';
import { ownerJson, ownerReadCause } from './owner-json.ts';
import { productCursorKey } from './product-cursor.ts';

const unavailable = { code: 'PRODUCT_DATA_UNAVAILABLE' } as const;
const changed = { code: 'SEARCH_RESTART_REQUIRED' } as const;
// Catalog's listing-group invariant, not a public batch size.
const maximumMembers = 400;
const batch = STOREFRONT_PRODUCT_FACTS_MAXIMUM;
const { fields } = StorefrontProductGroupsSchema.fields.groups.value;
const member = Schema.Struct(fields.members.value.fields);
const sourceGroup = Schema.Struct({
  ...fields,
  members: Schema.Array(member).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(maximumMembers),
    Schema.makeFilter(
      (rows) =>
        new Set(rows.map((row) => row.memberId)).size === rows.length &&
        new Set(rows.map((row) => row.variantId)).size === rows.length,
    ),
  ),
});
const ownerSchema = Schema.Struct({
  branches: StorefrontProductGroupsSchema.fields.categories,
  groups: Schema.Array(sourceGroup).check(
    Schema.isMaxLength(batch),
    Schema.makeFilter((rows) => new Set(rows.map((row) => row.groupId)).size === rows.length),
  ),
  nextGroupId: Schema.optionalKey(fields.groupId),
});
type Source = typeof ownerSchema.Type;
type Group = typeof sourceGroup.Type;
type Selector = StorefrontProductGroupsQuestion['selector'];
type Selection = Pick<typeof member.Type, 'productId' | 'variantId'>;
const pair = ({ productId, variantId }: Selection) => `${productId}:${variantId}`;
const ownerQuestion = ({ locale, selector }: StorefrontProductGroupsQuestion, { afterGroupId }: GroupPosition) =>
  Match.value(selector).pipe(
    Match.discriminatorsExhaustive('operation')({
      ID: ({ groupId }) => ({ groupIds: [groupId], locale, operation: 'IDS' }),
      MEMBERS: (question) => ({ ...question, locale }),
      PAGE: (question) =>
        afterGroupId === undefined ? { ...question, locale } : { ...question, afterGroupId, locale },
      SLUG: ({ slug }) => ({ locale, operation: 'SLUGS', slugs: [slug] }),
    }),
  );

const validPage = ({ groups, nextGroupId }: Source, selector: Selector, position: GroupPosition) => {
  const [first] = groups;
  if (selector.operation === 'PAGE') {
    let last = position.afterGroupId;
    for (const group of groups) {
      if (last !== undefined && group.groupId <= last) {
        return false;
      }
      last = group.groupId;
    }
    return (
      groups.length <= selector.limit &&
      (nextGroupId === undefined ||
        ((last === undefined || nextGroupId >= last) && nextGroupId !== position.afterGroupId))
    );
  }
  if (nextGroupId !== undefined) {
    return false;
  }
  if (selector.operation === 'MEMBERS') {
    return true;
  }
  return (
    first === undefined ||
    (groups.length === 1 &&
      (selector.operation === 'ID' ? first.groupId === selector.groupId : first.slug === selector.slug))
  );
};

const samePosition = ({ groups: [first] }: Source, { anchor, offset }: GroupPosition) =>
  anchor === undefined ||
  (first?.groupId === anchor.groupId &&
    first.revision === anchor.revision &&
    first.members[offset - 1]?.memberId === anchor.memberId);
interface Window {
  readonly groups: readonly Group[];
  readonly next?: GroupPosition;
}
const after = (afterGroupId: string | undefined, position: GroupPosition) =>
  afterGroupId === undefined ? position : { ...position, afterGroupId };
/** Do not skip the tail of a group when the selection budget ends. Resume PAGE just before that group. */
const scan = ({ groups, nextGroupId }: Source, position: GroupPosition): Window => {
  let { afterGroupId, offset } = position;
  let available = batch;
  const page: Group[] = [];
  for (const group of groups) {
    if (available === 0) {
      return { groups: page, next: after(afterGroupId, { offset: 0 }) };
    }
    const members = group.members.slice(offset, offset + available);
    const end = offset + members.length;
    const last = members.at(-1);
    if (last !== undefined) {
      page.push({ ...group, members });
      if (end < group.members.length) {
        const anchor = { groupId: group.groupId, memberId: last.memberId, revision: group.revision };
        return { groups: page, next: after(afterGroupId, { anchor, offset: end }) };
      }
    }
    available -= members.length;
    afterGroupId = group.groupId;
    offset = 0;
  }
  return nextGroupId === undefined
    ? { groups: page }
    : { groups: page, next: { afterGroupId: nextGroupId, offset: 0 } };
};

/** A matched Product alone is not a matched Variant. Keep only the exact ranked selections supplied. */
const selected = (groups: readonly Group[], rank: ReadonlyMap<string, number>): Window => ({
  groups: groups.map((group) => ({ ...group, members: group.members.filter((row) => rank.has(pair(row))) })),
});
const visibleGroups = (
  groups: readonly Group[],
  items: StorefrontProductFacts['items'],
  rank: ReadonlyMap<string, number>,
) => {
  const byProduct = new Map(items.map((item) => [item.productId, item]));
  const membersByVariant = new Map(
    items.flatMap((item) =>
      item.variants.map(
        (variant) => [pair({ productId: item.productId, variantId: variant.variantId }), variant] as const,
      ),
    ),
  );
  const order = (row: Selection) => rank.get(pair(row)) ?? batch;
  const visible = groups.flatMap((group) => {
    const members = group.members.flatMap(({ imageAssetIds, memberId, productId, variantId }) => {
      const product = byProduct.get(productId);
      const variant = membersByVariant.get(pair({ productId, variantId }));
      if (product === undefined || variant === undefined) {
        return [];
      }
      const entry = {
        imageAssetIds: imageAssetIds.filter((asset) => product.imageAssetIds.includes(asset)),
        memberId,
        productId,
        variantId,
      };
      return [variant.unit === undefined ? entry : { ...entry, unit: variant.unit }];
    });
    if (rank.size > 0) {
      members.sort((a, b) => order(a) - order(b));
    }
    const [first] = members;
    return first === undefined ? [] : [{ group: { ...group, members }, order: order(first) }];
  });
  if (rank.size > 0) {
    visible.sort((a, b) => a.order - b.order);
  }
  return visible.map((entry) => entry.group);
};

/** Until a detail has a visible witness, even an absent slug gets the same bounded continuation as a hidden one.
 * Pin the revision without signaling a change to an undisclosed group until there is a visible member. */
const continuation = (
  selector: Selector,
  position: GroupPosition,
  window: Window,
  groups: StorefrontProductGroups['groups'],
): GroupPosition | undefined => {
  if (
    (selector.operation === 'ID' || selector.operation === 'SLUG') &&
    (position.anchor === undefined || position.undisclosed === true) &&
    groups.length === 0
  ) {
    const offset = position.offset + batch;
    return offset < maximumMembers ? { ...window.next, offset, undisclosed: true } : undefined;
  }
  return window.next;
};

export const readCatalogProductGroups = Effect.fn('StorefrontCatalog.productGroups')(function* readGroups(
  { payload }: { readonly payload: StorefrontProductGroupsQuestion },
  channel: StorefrontChannelRequestContext,
) {
  const { cursor, locale, marketId, selector } = payload;
  const [key, aad] = yield* Effect.all(
    [
      productCursorKey.pipe(
        Effect.catch((error) =>
          Effect.logError('The group cursor key is unusable', { failure: error._tag }).pipe(
            Effect.andThen(channel.refuse(unavailable)),
          ),
        ),
      ),
      groupBinding(channel, payload),
    ],
    { concurrency: 1 },
  );
  const position: GroupPosition =
    cursor === undefined
      ? { offset: 0 }
      : yield* openGroupPosition(key, aad, cursor).pipe(
          Effect.catchTag('GroupCursorRefused', () => channel.refuse({ code: 'REQUEST_INVALID' })),
        );
  const source = yield* callStorefrontOwner(
    channel,
    ownerJson(channel, {
      answer: ownerSchema,
      body: ownerQuestion(payload, position),
      method: 'POST',
      owner: 'catalog',
      path: '/reads/listing-groups',
    }),
    ownerReadCause({ code: 'STOREFRONT_NOT_PERMITTED' }, unavailable),
  );
  const moved = !samePosition(source, position);
  if (moved && position.undisclosed !== true) {
    return yield* channel.refuse(changed);
  }
  if (!validPage(source, selector, position)) {
    return yield* channel.refuse(unavailable);
  }
  const rank = new Map(
    selector.operation === 'MEMBERS' ? selector.selections.map((row, index) => [pair(row), index] as const) : [],
  );
  const window = rank.size === 0 ? scan(source, position) : selected(source.groups, rank);
  const productIds = [...new Set(window.groups.flatMap((group) => group.members.map((row) => row.productId)))];
  const items =
    productIds.length === 0 ? [] : (yield* readDisclosedProducts({ locale, marketId, productIds }, channel)).items;
  const groups = visibleGroups(window.groups, items, rank);
  if (position.undisclosed === true && groups.length > 0 && (moved || position.anchor === undefined)) {
    return yield* channel.refuse(changed);
  }
  const byId = new Map(source.branches.map((node) => [node.categoryId, node]));
  const include = new Map<string, 'visiting' | 'complete'>();
  if (
    byId.size !== source.branches.length ||
    !includePaths(
      byId,
      groups.flatMap((group) => group.categoryIds),
      include,
    )
  ) {
    return yield* channel.refuse(unavailable);
  }
  const categories = source.branches.filter((node) => include.has(node.categoryId));
  const result = { categories, groups, locale, marketId };
  const next = continuation(selector, position, window, groups);
  return next === undefined ? result : { ...result, nextCursor: yield* sealGroupPosition(key, aad, next) };
});

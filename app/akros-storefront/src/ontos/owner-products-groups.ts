import "server-only";
import {
  StorefrontProductGroupsQuestionSchema,
  StorefrontProductGroupsSchema,
} from "@app/commerce-storefront-api-contracts/storefront-catalog-reads";
import type {
  StorefrontProductGroups,
  StorefrontProductGroupsQuestion,
} from "@app/commerce-storefront-api-contracts/storefront-catalog-reads";
import { Effect, Schema } from "effect";
import { OntosError, storefrontRead } from "./gateway";
import type { OperationOptions } from "./gateway";
import {
  ownerReadFailure,
  ownerReadOperation,
  readOwnerProducts,
  requireRetail,
} from "./owner-products";
import type { OwnerProductMarket, OwnerProductQuery } from "./owner-products";

export type OwnerGroupQuery = Pick<StorefrontProductGroupsQuestion, "selector" | "cursor">;
type Group = StorefrontProductGroups["groups"][number];
export type OwnerGroup = Group & { readonly imageSrc?: string };
export interface OwnerGroups extends Omit<StorefrontProductGroups, "groups"> {
  readonly groups: readonly OwnerGroup[];
}
const invalid = () => new OntosError("Invalid Catalog group answer", 502, "invalid_product_group");
const changed = () =>
  new OntosError("Listing changed; start again", 409, "SEARCH_RESTART_REQUIRED");
const card = (group: Group): OwnerGroup => {
  const picture = group.members.find((member) => member.imageAssetIds.length > 0);
  return picture === undefined
    ? group
    : {
        ...group,
        imageSrc: `/novinky-z-erp/obrazky/${picture.productId}/${picture.imageAssetIds[0]}`,
      };
};
const answers = (selector: OwnerGroupQuery["selector"], page: StorefrontProductGroups) => {
  const ids = new Set(page.groups.map((group) => group.groupId));
  if (ids.size !== page.groups.length) {
    return false;
  }
  if (selector.operation === "ID") {
    return page.groups.every((group) => group.groupId === selector.groupId);
  }
  if (selector.operation === "SLUG") {
    return page.groups.length <= 1 && page.groups.every((group) => group.slug === selector.slug);
  }
  if (selector.operation === "PAGE") {
    return page.groups.length <= selector.limit;
  }
  const asked = new Map(
    selector.selections.map(({ productId, variantId }) => [variantId, productId]),
  );
  return (
    page.nextCursor === undefined &&
    page.groups.every((group) =>
      group.members.every((row) => asked.get(row.variantId) === row.productId),
    )
  );
};

/** One owner window. Even an empty window can have a continuation; only its absence ends the scan. */
export const readOwnerProductGroups = Effect.fn("akros.readOwnerProductGroups")(
  function* readGroups(
    market: OwnerProductMarket,
    query: OwnerGroupQuery,
    options: OperationOptions = {},
  ) {
    yield* requireRetail();
    const question = yield* Schema.decodeUnknownEffect(StorefrontProductGroupsQuestionSchema)(
      { ...query, locale: market.formatLocale, marketId: market.marketId },
      { onExcessProperty: "error" },
    );
    const body = yield* Effect.tryPromise({
      catch: ownerReadFailure,
      try: async (signal) =>
        await storefrontRead(
          "/catalog-reads/product-groups",
          question,
          ownerReadOperation(options, signal),
        ),
    });
    const page = yield* Schema.decodeUnknownEffect(StorefrontProductGroupsSchema)(body, {
      onExcessProperty: "error",
    });
    if (
      page.locale !== question.locale ||
      page.marketId !== question.marketId ||
      !answers(question.selector, page)
    ) {
      return yield* Effect.fail(invalid());
    }
    return { ...page, groups: page.groups.map(card) } satisfies OwnerGroups;
  },
);

/** Search applies brand, attribute and category filters. A broad multi-Variant hit is not a matching selection. */
export const readOwnerSearchGroups = Effect.fn("akros.readOwnerSearchGroups")(
  function* searchGroups(
    market: OwnerProductMarket,
    query: OwnerProductQuery,
    options: OperationOptions = {},
  ) {
    const page = yield* readOwnerProducts(market, query, options);
    const selections = page.products.flatMap((product) => {
      const variantId = product.exactTarget?.variantId ?? product.catalogVariantId;
      return variantId === undefined ? [] : [{ productId: product.catalogProductId, variantId }];
    });
    const empty: OwnerGroups = {
      categories: [],
      groups: [],
      locale: market.formatLocale,
      marketId: market.marketId,
    };
    const result =
      selections.length === 0
        ? empty
        : yield* readOwnerProductGroups(
            market,
            { selector: { operation: "MEMBERS", selections } },
            options,
          );
    return page.nextCursor === undefined ? result : { ...result, nextCursor: page.nextCursor };
  },
);

/** Append only pages of the same question. Preserve first rank and reject a moved group or branch. */
export const mergeOwnerProductGroups = Effect.fn("akros.mergeOwnerProductGroups")(function* merge(
  previous: OwnerGroups,
  page: OwnerGroups,
) {
  if (previous.marketId !== page.marketId || previous.locale !== page.locale) {
    return yield* Effect.fail(invalid());
  }
  const categories = new Map(previous.categories.map((node) => [node.categoryId, node]));
  for (const node of page.categories) {
    const prior = categories.get(node.categoryId);
    if (prior !== undefined && (prior.parentId !== node.parentId || prior.name !== node.name)) {
      return yield* Effect.fail(changed());
    }
    categories.set(node.categoryId, node);
  }
  const groups = new Map(previous.groups.map((row) => [row.groupId, row]));
  for (const group of page.groups) {
    const prior = groups.get(group.groupId);
    if (prior === undefined) {
      groups.set(group.groupId, group);
      continue;
    }
    if (
      prior.revision !== group.revision ||
      prior.slug !== group.slug ||
      prior.name !== group.name ||
      prior.categoryIds.join(",") !== group.categoryIds.join(",")
    ) {
      return yield* Effect.fail(changed());
    }
    const members = new Map(prior.members.map((member) => [member.memberId, member]));
    for (const member of group.members) {
      const held = members.get(member.memberId);
      if (
        held !== undefined &&
        (held.productId !== member.productId || held.variantId !== member.variantId)
      ) {
        return yield* Effect.fail(changed());
      }
      members.set(member.memberId, member);
    }
    groups.set(group.groupId, card({ ...group, members: [...members.values()] }));
  }
  return {
    ...page,
    categories: [...categories.values()],
    groups: [...groups.values()],
  } satisfies OwnerGroups;
});

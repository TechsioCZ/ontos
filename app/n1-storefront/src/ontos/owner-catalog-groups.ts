import "server-only";
import {
  STOREFRONT_PRODUCT_FACTS_MAXIMUM,
  StorefrontProductGroupsQuestionSchema,
  StorefrontProductGroupsSchema,
} from "@app/commerce-storefront-api-contracts/storefront-catalog-reads";
import type {
  StorefrontProductGroupsQuestion,
  StorefrontProductGroups,
  StorefrontProductFacts,
} from "@app/commerce-storefront-api-contracts/storefront-catalog-reads";
import { Array as Arr, Effect, Equal, Schema, Struct } from "effect";
import type { StorefrontConfiguration } from "./config";
import { storefrontRoute } from "./edge";
import { StorefrontReadUnavailable } from "./gateway";

export type Group = StorefrontProductGroups["groups"][number];
type Selector = StorefrontProductGroupsQuestion["selector"];
const contract = () => new StorefrontReadUnavailable({ reason: "contract" });
const limit = STOREFRONT_PRODUCT_FACTS_MAXIMUM;
const matchesGroup = (selector: Selector, group: Group) => {
  if (selector.operation === "ID") {
    return group.groupId === selector.groupId;
  }
  if (selector.operation === "SLUG") {
    return group.slug === selector.slug;
  }
  if (selector.operation === "PAGE") {
    return true;
  }
  return group.members.every((item) =>
    selector.selections.some(
      (entry) => entry.productId === item.productId && entry.variantId === item.variantId,
    ),
  );
};
export const groupSlice = (
  config: StorefrontConfiguration,
  marketId: string,
  locale: string,
  selector: Selector,
  cursor?: string,
) =>
  Effect.gen(function* readSlice() {
    const data = { locale, marketId, selector };
    const body = cursor === undefined ? data : { ...data, cursor };
    const result = yield* storefrontRoute(
      config,
      { body, method: "POST", path: "/catalog-reads/product-groups" },
      StorefrontProductGroupsSchema,
    );
    if (
      result.locale !== locale ||
      result.marketId !== marketId ||
      result.groups.some((group) => !matchesGroup(selector, group))
    ) {
      return yield* contract();
    }
    return result;
  });

/** Catalog can split a listing at the 24-selection boundary. A changed revision invalidates every fragment. */
export const joinGroups = (groups: Map<string, Group>, fragments: readonly Group[]) => {
  for (const row of fragments) {
    const old = groups.get(row.groupId);
    if (old && !Equal.equals(Struct.omit(old, ["members"]), Struct.omit(row, ["members"]))) {
      return false;
    }
    const members = old ? [...old.members, ...row.members] : row.members;
    if (
      new Set(members.map((item) => item.memberId)).size !== members.length ||
      new Set(members.map((item) => item.variantId)).size !== members.length ||
      members.some((item) => item.productId !== members[0]?.productId)
    ) {
      return false;
    }
    groups.set(row.groupId, { ...row, members });
  }
  return true;
};
export const readGroups = (
  config: StorefrontConfiguration,
  marketId: string,
  locale: string,
  selector: Selector,
  page = 1,
) =>
  Effect.gen(function* groupPage() {
    const groups = new Map<string, Group>();
    const seen = new Set<string>();
    let cursor: string | undefined;
    if (!Schema.is(StorefrontProductGroupsQuestionSchema)({ locale, marketId, selector })) {
      return { groups: [], total: 0 };
    }
    do {
      const result = yield* groupSlice(config, marketId, locale, selector, cursor);
      cursor = result.nextCursor;
      if (!joinGroups(groups, result.groups) || (cursor !== undefined && seen.has(cursor))) {
        return yield* contract();
      }
      if (cursor !== undefined) {
        seen.add(cursor);
      }
      // The first member on the following page proves that the last group on this page is complete.
      if (selector.operation === "PAGE" && groups.size > page * limit) {
        break;
      }
    } while (cursor !== undefined);
    if (selector.operation !== "PAGE" && groups.size > 1) {
      return yield* contract();
    }
    return {
      groups: [...groups.values()].slice((page - 1) * limit, page * limit),
      total: groups.size,
    };
  });
export const searchGroups = (
  config: StorefrontConfiguration,
  marketId: string,
  locale: string,
  items: StorefrontProductFacts["items"],
) =>
  Effect.gen(function* searchMatches() {
    const selections = items.flatMap((item) =>
      item.variants.map(({ variantId }) => ({ productId: item.productId, variantId })),
    );
    const groups = new Map<string, Group>();
    for (const batch of Arr.chunksOf(selections, limit)) {
      const result = yield* groupSlice(config, marketId, locale, {
        operation: "MEMBERS",
        selections: batch,
      });
      if (result.nextCursor !== undefined || !joinGroups(groups, result.groups)) {
        return yield* contract();
      }
    }
    return [...groups.values()];
  });

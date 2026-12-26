import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { Effect, Exit, Schema } from "effect";
import {
  mergeOwnerProductGroups,
  readOwnerProductGroups,
  readOwnerSearchGroups,
} from "@/ontos/owner-products-groups";
import { storefrontRuntime } from "@/ontos/runtime";
import { browserAt, serveHttp } from "../support/http";
import { stubStorefrontClient, tokenAnswer } from "../support/owner-relay";

const id = (n: number) => `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`;
const locale = "cs-CZ";
const marketId = id(1);
const market = { formatLocale: locale, locale: "cs", marketId };
const selection = (n: number) => ({ productId: id(n), variantId: id(100 + n) });
const member = (n: number) => ({
  ...selection(n),
  imageAssetIds: [id(200 + n)],
  memberId: `item-${n}`,
});
const group = {
  categoryIds: [],
  groupId: "product-1",
  members: [member(2)],
  name: "Kladiva",
  revision: 1,
  slug: "kladiva",
};
const page = { categories: [], groups: [group], locale, marketId };
let network: Awaited<ReturnType<typeof serveHttp>>;
let owner: (path: string, body: Schema.Json) => Response;
beforeEach(async () => {
  network = await serveHttp(async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === "/shell-super-app-api/auth/oauth2/token") {
      return tokenAnswer();
    }
    return owner(pathname, Schema.decodeUnknownSync(Schema.Json)(await request.json()));
  });
  browserAt(network.origin);
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", id(99));
  stubStorefrontClient();
});
afterEach(async () => {
  rstest.unstubAllEnvs();
  await network.close();
});

describe("B2C listing groups", () => {
  it("keeps the first card and joins only matching revisions of a large group", async () => {
    const selector = { operation: "SLUG", slug: group.slug } as const;
    owner = (path, body) => {
      expect(path.endsWith("/catalog-reads/product-groups")).toBe(true);
      expect(body).toEqual({ cursor: "more", locale, marketId, selector });
      return Response.json({ ...page, groups: [{ ...group, members: [member(3)] }] });
    };
    const next = await storefrontRuntime.runPromise(
      readOwnerProductGroups(market, { cursor: "more", selector }),
    );
    const merged = await storefrontRuntime.runPromise(mergeOwnerProductGroups(page, next));
    expect(merged.groups).toEqual([
      {
        ...group,
        imageSrc: `/novinky-z-erp/obrazky/${id(2)}/${id(202)}`,
        members: [member(2), member(3)],
      },
    ]);
    const error = await storefrontRuntime.runPromise(
      Effect.flip(mergeOwnerProductGroups({ ...page, groups: [{ ...group, revision: 2 }] }, next)),
    );
    expect(error.code).toBe("SEARCH_RESTART_REQUIRED");
  });
  it("passes brand and attribute filters to Search and only verified exact or unambiguous hits to MEMBERS", async () => {
    const filters = {
      attributes: [{ attributeId: id(41), values: [{ kind: "text", text: "ocel" }] }],
      brandIds: [id(40)],
      categoryIds: [id(39)],
    } as const;
    owner = (path, body) => {
      if (path.endsWith("/product-searches")) {
        expect(body).toEqual({ filters, limit: 24, locale });
        const hit = (n: number) => ({
          link: { reason: "NO_ROUTE", state: "unavailable" },
          matches: [],
          name: "Hit",
          productId: id(n),
        });
        return Response.json({
          items: [
            hit(2),
            hit(3),
            { ...hit(4), exactTarget: { kind: "variant", variantId: id(104) } },
          ],
          nextCursor: "ranked",
          sort: "RELEVANCE",
          state: "results",
        });
      }
      if (path.endsWith("/catalog-reads/product-facts")) {
        const item = (n: number, ids: number[]) => ({
          categoryIds: [],
          imageAssetIds: [],
          name: "Hit",
          productId: id(n),
          variants: ids.map((value) => ({ variantId: id(value) })),
        });
        return Response.json({
          categories: [],
          items: [item(2, [102]), item(3, [103, 113]), item(4, [104, 114])],
          locale,
          marketId,
        });
      }
      expect(path.endsWith("/catalog-reads/product-groups")).toBe(true);
      expect(body).toEqual({
        locale,
        marketId,
        selector: { operation: "MEMBERS", selections: [selection(2), selection(4)] },
      });
      return Response.json(page);
    };
    const answer = await storefrontRuntime.runPromise(readOwnerSearchGroups(market, filters));
    expect(answer.nextCursor).toBe("ranked");
    expect(answer.groups).toHaveLength(1);
  });
  it("rejects a group substituted for a requested exact selection", async () => {
    owner = () => Response.json(page);
    const answer = await storefrontRuntime.runPromiseExit(
      readOwnerProductGroups(market, {
        selector: { operation: "MEMBERS", selections: [selection(3)] },
      }),
    );
    expect(Exit.isFailure(answer)).toBe(true);
  });
});

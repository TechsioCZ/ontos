import { describe, expect, it } from "@rstest/core";
import { createCatalog } from "@/ontos/catalog-model";
import type { CatalogCategory } from "@/ontos/catalog-types";
import { projectCategories } from "@/ontos/catalog-projection";

const category = (id: string, parentId: string | null): CatalogCategory => ({
  hasChildren: false,
  id,
  name: id,
  parentId,
  position: 0,
  slug: id,
});
const products = { homepageFeaturedProductIds: [], products: [] };

const project = (id: string) =>
  projectCategories({ categories: [category("child", null), category(id, null)] });

describe("catalog graph boundary", () => {
  it("only constructs a traversable catalog after breaking the cycle", async () => {
    const child = category("a", "b");
    const build = (parent: string | null) =>
      createCatalog(products, { categories: [child, category("b", parent)] });
    const [cyclic, tree] = await Promise.allSettled([
      Promise.try(build, "a"),
      Promise.try(build, null),
    ]);
    expect(cyclic.status).toBe("rejected");
    if (tree.status === "rejected") {
      throw tree.reason;
    }
    expect(tree.value.getCategoryTrail(child).map((node) => node.id)).toEqual(["b", "a"]);
  });
  it("accepts partial projections and preserves actual ancestors", () => {
    const child = category("child", "omitted");
    const model = createCatalog(products, { categories: [child] });
    expect(model.getCategoryTrail(child)).toEqual([child]);
  });
  it("projects two distinct identities but never merges duplicate ids", async () => {
    expect(
      project("other")
        .map((item) => item.id)
        .toSorted(),
    ).toEqual(["child", "other"]);
    const [duplicate] = await Promise.allSettled([Promise.try(project, "child")]);
    expect(duplicate.status).toBe("rejected");
  });
});

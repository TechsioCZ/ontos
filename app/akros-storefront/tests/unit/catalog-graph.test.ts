import { describe, expect, it } from "@rstest/core";
import { createCatalog, withCategoryContent } from "@/ontos/catalog-model";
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

const slugged = (node: CatalogCategory, en: string) => ({
  ...node,
  alternateSlugs: { cs: node.slug, en },
});
const read = (categories: CatalogCategory[]) => {
  const model = createCatalog(products, { categories });
  const ids = [...categories.map((node) => node.id), "omitted"];
  const slugs = ["a", "b", "a-en", "other-en", "shared", "renamed", "root-en", "new"];
  return {
    branches: slugs.map((slug) => model.getSidebarCategories(slug)),
    bySlug: slugs.map((slug) => model.getCategoryBySlug(slug)),
    children: ids.map((id) => model.getChildCategories(id)),
    nodes: ids.map((id) => model.getCategoryById(id)),
    sorted: model.getCategories(),
    trails: categories.map((node) => model.getCategoryTrail(node)),
  };
};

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
  it("adds category content exactly as a freshly indexed tree would", () => {
    const tree = [
      slugged(category("b", "root"), "shared"),
      slugged(category("a", "root"), "a-en"),
      slugged(category("root", null), "root-en"),
      slugged(category("leaf", "a"), "shared"),
      category("orphan", "omitted"),
    ];
    const [b, a] = tree;
    const contents: CatalogCategory[][] = [
      [],
      [{ ...a, description: "text" }],
      [
        { ...b, heading: "shared slug" },
        { ...a, hasChildren: true },
      ],
      [{ ...a, name: "z" }],
      [{ ...a, position: 5 }],
      [{ ...a, parentId: null }],
      [{ ...a, slug: "renamed" }],
      [{ ...a, alternateSlugs: { cs: "a", en: "other-en" } }],
      // Children without a listed product: the navigation tree leaves them out.
      [category("new", "root")],
      [
        { ...a, description: "text" },
        category("aa", "a"),
        { ...category("first", "a"), position: -1 },
      ],
      [
        { ...category("tie-2", "root"), name: "a" },
        { ...category("tie-1", "root"), name: "a" },
      ],
      [category("omitted", "root"), category("lost", "nowhere"), category("top", null)],
      [{ ...category("new", "root"), slug: "shared" }],
      [
        slugged(category("new", "root"), "a"),
        slugged(category("other", "root"), "shared"),
        slugged(category("renamed", "new"), "new"),
      ],
      [{ ...a, name: "z" }, category("new", "a")],
    ];
    const before = read([...tree]);
    for (const content of contents) {
      const merged = withCategoryContent(tree, content);
      const nodes = new Map([...tree, ...content].map((node) => [node.id, node]));
      expect(merged).toEqual([...nodes.values()]);
      // A copied array has no kept index: it is validated, sorted and indexed from nothing.
      expect(read(merged)).toEqual(read([...merged]));
    }
    expect(read(tree)).toEqual(before);
    for (const content of [
      [{ ...a, parentId: "leaf" }],
      [category("omitted", "orphan")],
      [category("new", "new")],
      [category("new", "other"), category("other", "new")],
    ]) {
      const cyclic = withCategoryContent(tree, content);
      expect(() => createCatalog(products, { categories: cyclic })).toThrow("cycle");
    }
  });
});

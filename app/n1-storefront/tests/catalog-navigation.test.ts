import { describe, expect, it } from "effect-rstest";
import {
  categoryTrail,
  categoryTree,
  catalogPage,
  listingCategories,
} from "../src/ontos/catalog-navigation";

const categories = [
  { id: "root", name: "Root", parentId: null, slug: "root" },
  { id: "child", name: "Child", parentId: "root", slug: "child" },
  { id: "leaf", name: "Leaf", parentId: "child", slug: "leaf" },
];

describe("owner category navigation", () => {
  it("preserves the real ancestor chain and owner sibling order", () => {
    expect(categoryTrail(categories, "leaf").map((item) => item.id)).toEqual([
      "root",
      "child",
      "leaf",
    ]);
    expect(categoryTree(categories)).toEqual([
      {
        children: [
          { children: [{ children: [], id: "leaf", name: "Leaf" }], id: "child", name: "Child" },
        ],
        id: "root",
        name: "Root",
      },
    ]);
  });
  it("uses each listing's path and children without changing the persistent shell", () => {
    const added = {
      heading: "New heading",
      id: "added",
      name: "Added",
      parentId: "root",
      slug: "added",
    };
    const moved = { ...categories[2], parentId: added.id };
    const next = listingCategories(categories, [categories[0], added], [moved]);
    expect(categoryTrail(next, moved.slug)).toEqual([categories[0], added, moved]);
    expect(categoryTree(next)[0].children.map((item) => item.id)).toEqual(["child", "added"]);
    expect(listingCategories(categories, categories.slice(0, 2), [])).toEqual(
      categories.slice(0, 2),
    );
    expect(categoryTrail(categories, "leaf")).toEqual(categories);
  });
  it("terminates a malformed cycle and does not invent missing parents", () => {
    const cycle = [{ ...categories[0], parentId: "child" }, categories[1]];
    expect(categoryTrail(cycle, "child")).toHaveLength(2);
    expect(categoryTree(cycle)).toEqual([]);
    expect(categoryTrail(categories, "absent")).toEqual([]);
  });
  it.each([undefined, "0", "-1", "1.5", "abc", "9007199254740992", ["2", "3"]])(
    "uses page one for invalid or ambiguous URL input %j",
    (value) => {
      expect(catalogPage(value)).toBe(1);
    },
  );
  it("passes a real requested page through to the owner", () => {
    expect(catalogPage("12")).toBe(12);
  });
});

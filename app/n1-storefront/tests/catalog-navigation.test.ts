import { describe, expect, it } from "effect-rstest";
import {
  categoryTrail,
  categoryTree,
  catalogPage,
  sidebarCategories,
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
  it("shows renamed siblings and drops deleted ones despite an older layout", () => {
    const deleted = { id: "gone", name: "Gone", parentId: "root", slug: "gone" };
    const sibling = { id: "other", name: "Old", parentId: "root", slug: "old" };
    const layout = [...categories, deleted, sibling];
    const initial = sidebarCategories(layout, categoryTrail(layout, "child"));
    const renamed = { ...sibling, name: "New", slug: "new" };
    const listing = [
      ...layout.slice(0, 3),
      renamed,
      { id: "outside", name: "Outside", parentId: null, slug: "outside" },
    ];
    const sidebar = sidebarCategories(listing, categoryTrail(listing, "child"));
    expect(sidebar).toEqual([...categories, renamed]);
    expect(initial.slice(-2)).toEqual([deleted, sibling]);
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

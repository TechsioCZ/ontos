import { cleanup, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "@rstest/core";

import {
  CatalogHelpNavigation,
  CatalogNavigation,
  CatalogSidebar,
} from "@/components/catalog-sidebar";
import assert from "node:assert/strict";
import { createCatalog } from "@/ontos/catalog-model";
import { projectCategories } from "@/ontos/catalog-projection";
import { renderStorefront } from "../support/storefront";

const category = (slug: string, name: string, parentId: string | null) => ({
  id: slug,
  name,
  parentId,
  slug,
});
const { getSidebarCategories } = createCatalog(
  { homepageFeaturedProductIds: [], products: [] },
  {
    categories: projectCategories({
      categories: [
        category("nerezovy-spojovaci-material", "Nerezový spojovací materiál", null),
        category("vruty", "Vruty", "nerezovy-spojovaci-material"),
        category("vruty-do-dreva", "Vruty do dřeva", "vruty"),
        category("din-7997", "DIN 7997", "vruty-do-dreva"),
        category("a-2-141", "A 2", "din-7997"),
        category("koliky", "Kolíky", "nerezovy-spojovaci-material"),
        category("specialni", "Speciální spojovací materiál", "koliky"),
        category("plechy", "Plechy", null),
        category("plech-a2", "A 2", "plechy"),
        category("naradi", "Nářadí", null),
      ],
    }),
  },
);

afterEach(cleanup);
const catalog = () => {
  const nav = document.querySelector<HTMLElement>("[data-sf-catalog]");
  assert.ok(nav);
  return nav;
};
const branch = (slug?: string) => {
  const row =
    slug === undefined
      ? catalog().querySelector<HTMLElement>('[data-sf-depth="0"]:not(:has(a))')
      : catalog()
          .querySelector(`a[href="/cs/kategorie/${slug}"]`)
          ?.closest<HTMLElement>('[data-part="row"]');
  assert.ok(row);
  return within(row).getByRole("button");
};

describe("CatalogSidebar", () => {
  it("opens the special section and both root branches without expanding deeper branches", () => {
    const categories = getSidebarCategories("a-2-141");
    renderStorefront(<CatalogSidebar categories={categories} />);

    for (const trigger of [branch(), branch("nerezovy-spojovaci-material"), branch("plechy")]) {
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
    }
    expect(branch("vruty").getAttribute("aria-expanded")).toBe("false");
    expect(catalog().querySelector('a[href="https://www.akroscz.cz/"]')).not.toBeNull();
  });

  it("supports compact collapsed roots in the shared mobile navigation", async () => {
    const user = userEvent.setup();
    const categories = getSidebarCategories();
    renderStorefront(
      <>
        <CatalogNavigation
          categories={categories}
          expandRoots={false}
          navigationId="catalog-mobile"
        />
        <CatalogHelpNavigation />
      </>,
    );
    expect(document.querySelector("[data-sf-catalog-help] a")?.getAttribute("href")).toBe(
      "/cs/faq",
    );
    for (const root of [branch(), branch("nerezovy-spojovaci-material"), branch("plechy")]) {
      expect(root.getAttribute("aria-expanded")).toBe("false");
    }
    expect(catalog().querySelector('a[href="/cs/kategorie/naradi"]')).not.toBeNull();
    const trigger = branch("nerezovy-spojovaci-material");
    await user.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
  });

  it("opens the active category trail and marks only its leaf as current", () => {
    renderStorefront(
      <CatalogSidebar activeSlug="a-2-141" categories={getSidebarCategories("a-2-141")} />,
    );

    const desktopNavigation = catalog();
    const currentLink = within(desktopNavigation).getByRole("link", {
      current: "page",
    });
    const expandedBranches = within(desktopNavigation)
      .getAllByRole("button")
      .filter((button) => button.getAttribute("aria-expanded") === "true");

    expect(currentLink.getAttribute("href")).toBe("/cs/kategorie/a-2-141");
    expect(
      desktopNavigation.querySelector(
        'a[href="/cs/kategorie/plech-a2"]:not([aria-current="page"])',
      ),
    ).not.toBeNull();
    expect(expandedBranches).toHaveLength(6);

    expect(desktopNavigation.querySelectorAll('[aria-current="page"]')).toHaveLength(1);
  });

  it("allows a root branch to collapse and reopen", async () => {
    const user = userEvent.setup();
    renderStorefront(<CatalogSidebar categories={getSidebarCategories()} />);

    const desktopNavigation = catalog();
    const rootLink = desktopNavigation.querySelector<HTMLAnchorElement>(
      'a[href="/cs/kategorie/nerezovy-spojovaci-material"]',
    );
    const rootRow = rootLink?.closest<HTMLElement>('[data-part="row"]');
    if (!rootRow) {
      throw new Error("Catalog root row is missing");
    }
    const trigger = within(rootRow).getByRole("button");

    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    await user.click(trigger);
    await waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));

    await user.click(trigger);
    await waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
  });

  it("shows that a collapsed category has children before its branch is loaded", () => {
    renderStorefront(<CatalogSidebar categories={getSidebarCategories()} />);

    const desktopNavigation = catalog();
    const categoryLink = desktopNavigation.querySelector<HTMLAnchorElement>(
      'a[href="/cs/kategorie/koliky"]',
    );
    const categoryRow = categoryLink?.closest<HTMLElement>('[data-part="row"]');

    expect(categoryRow).not.toBeNull();
    if (!categoryRow) {
      throw new Error("Category row is missing");
    }
    expect(categoryRow.querySelector("[data-sf-branch-indicator]")).not.toBeNull();
  });
});

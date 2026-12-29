import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "@rstest/core";

import {
  CatalogHelpNavigation,
  CatalogNavigation,
  CatalogSidebar,
} from "@/components/catalog-sidebar";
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
const catalog = () => screen.getByRole("navigation", { name: "Katalog" });
const branch = (name = "Speciální kategorie") => within(catalog()).getByRole("button", { name });

describe("CatalogSidebar", () => {
  it("expands only the root branches by default and lets a shopper close and reopen one", async () => {
    const categories = getSidebarCategories("a-2-141");
    renderStorefront(<CatalogSidebar categories={categories} />);

    for (const trigger of [branch(), branch("Nerezový spojovací materiál"), branch("Plechy")]) {
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
    }
    expect(branch("Vruty").getAttribute("aria-expanded")).toBe("false");
    expect(catalog().querySelector('a[href="https://www.akroscz.cz/"]')).not.toBeNull();
    const user = userEvent.setup();
    const trigger = branch("Nerezový spojovací materiál");
    await user.click(trigger);
    await waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
    await user.click(trigger);
    await waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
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
    expect(screen.getByRole("link", { name: "První kroky v e-shopu" }).getAttribute("href")).toBe(
      "/cs/faq",
    );
    for (const root of [branch(), branch("Nerezový spojovací materiál"), branch("Plechy")]) {
      expect(root.getAttribute("aria-expanded")).toBe("false");
    }
    expect(catalog().querySelector('a[href="/cs/kategorie/naradi"]')).not.toBeNull();
    const trigger = branch("Nerezový spojovací materiál");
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
  });

  it("links to a category whose children are not loaded yet", () => {
    renderStorefront(<CatalogSidebar categories={getSidebarCategories()} />);
    const link = within(catalog()).getByRole("link", { name: "Kolíky" });
    expect(link.getAttribute("href")).toBe("/cs/kategorie/koliky");
  });
});

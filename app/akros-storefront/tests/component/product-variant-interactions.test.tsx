import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it } from "@rstest/core";
import userEvent from "@testing-library/user-event";
import { ProductVariantDetail } from "@/components/product-variant-detail";
import { CartProvider } from "@/features/cart/cart-provider";
import { ProductPurchaseForm } from "@/features/cart/product-purchase-form";
import { ProductVariantsProvider } from "@/features/cart/product-variants-context";
import { getVariantRangeFilters } from "@app/merchandise-storefront-contracts/variant-ranges";
import { compareVariants, toFilterBounds, VARIANT_PAGE_SIZE } from "@/lib/product-variant-table";
import type { CatalogProductVariant } from "@/ontos/catalog-types";
import { fixtureCatalog, fixtureProducts } from "../support/catalog-fixture";
import { browserAt, serveHttp } from "../support/http";
import { NextRouter } from "../support/router";
import { renderStorefront } from "../support/storefront";

// The 350 sizes of DIN 933/A2, whose M12 × 85 lost a shopper's first click after filtering.
const product = fixtureProducts.find(
  (item) => item.slug === "srouby-se-sestihrannou-hlavou-din-933-a2",
);
if (product === undefined) {
  throw new Error("The seed catalog has no DIN 933/A2");
}
const all = product.detail.variants.toSorted(compareVariants);
const firstPage = all.slice(0, VARIANT_PAGE_SIZE);
const variant = (id: string) => {
  const found = all.find((item) => item.id === id);
  if (found === undefined) {
    throw new Error(`The seed product has no ${id}`);
  }
  return found;
};
const m2x5 = variant("item-10413");
const m3x5 = variant("item-8870");
const m12x85 = variant("item-28");
const m39x150 = variant("item-30111");
const lastPage = Math.ceil(all.length / VARIANT_PAGE_SIZE);
const path = `/cs/produkt/${product.slug}`;

let network: Awaited<ReturnType<typeof serveHttp>> | null = null;
let releaseVariants: (() => void) | null = null;
let observer: MutationObserver | null = null;
afterEach(async () => {
  observer?.disconnect();
  observer = null;
  releaseVariants?.();
  releaseVariants = null;
  cleanup();
  await network?.idle();
  await network?.close();
  network = null;
});

/** The product page's table and detail. The read of all 350 variants stays on its way until released. */
const openProduct = async (search = "", detailVariant?: CatalogProductVariant) => {
  const held = Promise.withResolvers<null>();
  releaseVariants = () => held.resolve(null);
  network = await serveHttp(async (request) => {
    if (new URL(request.url).pathname !== `/api/ontos/product-variants/${product.slug}`) {
      return new Response("Unknown endpoint", { status: 404 });
    }
    await held.promise;
    return Response.json({ product: fixtureCatalog.toProductSummary(product), variants: all });
  });
  browserAt(`${network.origin}${path}${search}`);
  await act(async () => {
    renderStorefront(
      <NextRouter>
        <CartProvider storage={null}>
          <ProductVariantsProvider slug={product.slug}>
            <section id="product-variants" tabIndex={-1}>
              <ProductPurchaseForm
                product={product}
                variantPage={{
                  filters: getVariantRangeFilters(product, all).map(toFilterBounds),
                  matching: all.length,
                  total: all.length,
                }}
                variants={firstPage}
              />
            </section>
            <ProductVariantDetail
              descriptionParagraphs={[]}
              detailVariant={detailVariant}
              product={product}
              variants={firstPage}
            />
          </ProductVariantsProvider>
        </CartProvider>
      </NextRouter>,
    );
  });
};
const release = () => releaseVariants?.();
const variantReads = () =>
  network?.requests.filter((request) => new URL(request.url).pathname.startsWith("/api/ontos/"))
    .length;
/** A route navigation would ask the server for the page again and replace the open table. */
const pageReads = () =>
  network?.requests.filter((request) => new URL(request.url).pathname === path).length;

// An open dialog hides the table from roles, so the rows are read from the document itself.
const findLink = (item: CatalogProductVariant) =>
  document.querySelector<HTMLAnchorElement>(`[data-variant-detail-link="${item.id}"]`);
const linkOf = (item: CatalogProductVariant) => {
  const link = findLink(item);
  if (link === null) {
    throw new Error(`${item.label} is not in the table`);
  }
  return link;
};
const openId = () => new URL(window.location.href).searchParams.get("variantDetail");
const expectDetail = async (item: CatalogProductVariant) => {
  await waitFor(() =>
    expect(document.querySelector("[data-variant-detail-sku]")?.textContent).toBe(item.sku),
  );
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  expect(openId()).toBe(item.id);
};
const expectClosed = async () => {
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(openId()).toBeNull();
};
/** Types the lower limits while the variants are on their way: the first page still stands. */
const filterFrom = async (
  user: ReturnType<typeof userEvent.setup>,
  diameter: string,
  length?: string,
) => {
  const [minimumDiameter, , minimumLength] = within(
    screen.getByRole("form"),
  ).getAllByRole<HTMLInputElement>("spinbutton");
  await user.clear(minimumDiameter);
  await user.type(minimumDiameter, diameter);
  if (length !== undefined) {
    await user.clear(minimumLength);
    await user.type(minimumLength, length);
  }
  await waitFor(() => expect(variantReads()).toBe(1));
  expect(findLink(m2x5)).not.toBeNull();
};
/** One native click in the very commit that brings the row, before anything else can settle. */
const clickOnArrival = (item: CatalogProductVariant) => {
  expect(findLink(item)).toBeNull();
  observer = new MutationObserver(() => {
    const link = findLink(item);
    if (link !== null) {
      observer?.disconnect();
      link.click();
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
};

it.each([
  {
    item: m12x85,
    replace: async (user: ReturnType<typeof userEvent.setup>) => await filterFrom(user, "12", "85"),
    replacedBy: "a filter",
  },
  {
    item: m39x150,
    replace: async (user: ReturnType<typeof userEvent.setup>) =>
      await user.click(screen.getByRole("button", { name: `Strana ${lastPage} z ${lastPage}` })),
    replacedBy: "the last page",
  },
])(
  "opens the clicked variant on the first click as $replacedBy replaces the rows",
  async ({ item, replace }) => {
    const user = userEvent.setup();
    await openProduct();
    await replace(user);
    const entries = window.history.length;
    clickOnArrival(item);
    release();
    await expectDetail(item);
    expect(findLink(m2x5)).toBeNull();
    expect(window.history).toHaveLength(entries + 1);

    await user.keyboard("{Escape}");
    await expectClosed();
    // The same rows are still there, and the closed detail gives the focus back to its own.
    await waitFor(() => expect(document.activeElement).toBe(linkOf(item)));
    expect(variantReads()).toBe(1);
    expect(pageReads()).toBe(0);
  },
);

it("keeps the variant clicked just before a filter takes its row away", async () => {
  const user = userEvent.setup();
  await openProduct();
  await filterFrom(user, "12", "85");
  await user.click(linkOf(m2x5));
  await expectDetail(m2x5);
  release();
  await waitFor(() => expect(findLink(m12x85)).not.toBeNull());
  expect(findLink(m2x5)).toBeNull();
  await expectDetail(m2x5);

  await user.keyboard("{Escape}");
  await expectClosed();
  // Its row is gone: the focus goes to the table, and the first key press still opens a row.
  await waitFor(() =>
    expect(document.activeElement).toBe(document.querySelector("#product-variants")),
  );
  act(() => linkOf(m12x85).focus());
  await user.keyboard("{Enter}");
  await expectDetail(m12x85);
  expect(variantReads()).toBe(1);
});

it("keeps a focused row through the replacement, and Enter opens it", async () => {
  const user = userEvent.setup();
  await openProduct();
  await filterFrom(user, "3");
  const link = linkOf(m3x5);
  act(() => link.focus());
  release();
  await waitFor(() => expect(findLink(m2x5)).toBeNull());
  expect(linkOf(m3x5)).toBe(link);
  expect(document.activeElement).toBe(link);

  await user.keyboard("{Enter}");
  await expectDetail(m3x5);
  await user.keyboard("{Escape}");
  await expectClosed();
  await waitFor(() => expect(document.activeElement).toBe(link));
});

it("closes a deep link in place, then opens a row on the first key press", async () => {
  const user = userEvent.setup();
  await openProduct(`?utm_source=newsletter&variantDetail=${m12x85.id}`, m12x85);
  await expectDetail(m12x85);
  const entries = window.history.length;
  await user.keyboard("{Escape}");
  await expectClosed();
  // No list entry precedes a deep link: going back would leave the shop.
  expect(window.history).toHaveLength(entries);
  expect(window.location.pathname + window.location.search).toBe(`${path}?utm_source=newsletter`);
  await waitFor(() =>
    expect(document.activeElement).toBe(document.querySelector("#product-variants")),
  );

  act(() => linkOf(m3x5).focus());
  await user.keyboard("{Enter}");
  await expectDetail(m3x5);
  expect(window.history).toHaveLength(entries + 1);
  await user.keyboard("{Escape}");
  await expectClosed();
  expect(window.location.search).toBe("?utm_source=newsletter");
  await waitFor(() => expect(document.activeElement).toBe(linkOf(m3x5)));
  // Everything shown was already on the page.
  expect(variantReads()).toBe(0);
  expect(pageReads()).toBe(0);
});

it("returns to the filtered rows with the browser's Back and reopens one on the first click", async () => {
  const user = userEvent.setup();
  await openProduct();
  await filterFrom(user, "12", "85");
  release();
  await waitFor(() => expect(findLink(m12x85)).not.toBeNull());
  await user.click(linkOf(m12x85));
  await expectDetail(m12x85);

  act(() => window.history.back());
  await expectClosed();
  await waitFor(() => expect(document.activeElement).toBe(linkOf(m12x85)));
  expect(findLink(m2x5)).toBeNull();

  const entries = window.history.length;
  await user.click(linkOf(m12x85));
  await expectDetail(m12x85);
  expect(window.history).toHaveLength(entries + 1);
  expect(variantReads()).toBe(1);
  expect(pageReads()).toBe(0);
});

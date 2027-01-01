import { lazy, Suspense, useEffect } from "react";
import type { ReactNode } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, rstest } from "@rstest/core";
import {
  OfferSlot,
  ProductOffers,
  RefusedOffer,
  useOfferGeneration,
} from "@/components/product-offers";
import { VariantSelectionDialog } from "@/components/variant-selection-dialog";
import type { OfferSections } from "@/components/product-offers";
import {
  ProductVariantsProvider,
  useProductVariants,
} from "@/features/cart/product-variants-context";
import { resetCustomerData } from "@/features/cart/reset-customer-data";
import { fixtureCatalog, fixtureProducts } from "../support/catalog-fixture";
import { browserAt, serveHttp } from "../support/http";
import { StorefrontProviders } from "../support/storefront";

afterEach(cleanup);
const product = fixtureProducts.find(({ detail }) => detail.variants.length > 0);
const variant = product?.detail.variants[0];
if (product === undefined || variant === undefined) {
  throw new Error("The offers need a fixture product with variants");
}
const view = (loadAction: () => Promise<OfferSections>) => (
  <ProductOffers loadAction={loadAction}>
    <main>
      <button type="button">Gallery</button>
      <OfferSlot name="variants">Loading</OfferSlot>
    </main>
  </ProductOffers>
);

it("fills only the current offer slots and discards a late answer after sign-out", async () => {
  const first = Promise.withResolvers<OfferSections>();
  const second = Promise.withResolvers<OfferSections>();
  const { rerender } = render(view(async () => await first.promise));
  const gallery = screen.getByRole("button");
  expect(screen.getByText("Loading")).toBeTruthy();
  const sections = {
    buying: null,
    print: null,
    recommendations: null,
    sessionRefused: false,
    variants: "Own price",
  };
  await act(async () => {
    first.resolve(sections);
    await first.promise;
  });
  expect(screen.getByText("Own price")).toBeTruthy();
  rerender(view(async () => await second.promise));
  expect(screen.queryByText("Own price")).toBeNull();
  await act(async () => {
    resetCustomerData(null, null);
    second.resolve(sections);
    await second.promise;
  });
  expect(screen.queryByText("Own price")).toBeNull();
  expect(screen.getByRole("button")).toBe(gallery);
});

it("shows the product's own price while the recommended cards are still on the way", async () => {
  // A server component that has not answered reaches the browser as a lazy one.
  const cards = Promise.withResolvers<{ default: () => ReactNode }>();
  const Cards = lazy(async () => await cards.promise);
  const sections = {
    buying: null,
    print: null,
    recommendations: (
      <Suspense fallback="Cards loading">
        <Cards />
      </Suspense>
    ),
    sessionRefused: false,
    variants: "Own price",
  };
  const loadAction = async () => await Promise.resolve(sections);
  await act(async () => {
    render(
      <ProductOffers loadAction={loadAction}>
        <section>
          <OfferSlot name="variants">Loading</OfferSlot>
        </section>
        <section>
          <OfferSlot name="recommendations">Cards</OfferSlot>
        </section>
      </ProductOffers>,
    );
    await Promise.resolve();
  });
  expect(screen.getByText("Own price")).toBeTruthy();
  expect(screen.getByText("Cards loading")).toBeTruthy();
  await act(async () => {
    cards.resolve({ default: () => "Card prices" });
    await cards.promise;
  });
  expect(screen.getByText("Card prices")).toBeTruthy();
  expect(screen.getByText("Own price")).toBeTruthy();
});

/** A purchase with a choice of its own, as the real one has. */
const Purchase = ({ price }: { price: string }) => (
  <p>
    {`Buy at ${price}`}
    <input aria-label="Chosen at" defaultValue={price} />
  </p>
);
/** Cards that stream in behind the product, and say that the session was refused. */
const lateRefusal = () => {
  const arrived = Promise.withResolvers<{ default: () => ReactNode }>();
  const Cards = lazy(async () => await arrived.promise);
  const sections: OfferSections = {
    buying: <Purchase price="7,07" />,
    print: <p>Print 7,07</p>,
    recommendations: (
      <Suspense fallback="Cards loading">
        <Cards />
      </Suspense>
    ),
    sessionRefused: false,
    variants: <p>Table 7,07</p>,
  };
  return {
    arrive: async () => {
      await act(async () => {
        arrived.resolve({
          default: () => (
            <>
              <RefusedOffer
                buying={<Purchase price="12,10" />}
                print={<p>Print 12,10</p>}
                variants={<p>Table 12,10</p>}
              />
              <p>Guest cards</p>
            </>
          ),
        });
        await arrived.promise;
      });
    },
    fail: async () => {
      await act(async () => {
        arrived.reject(new Error("connection lost"));
        await Promise.allSettled([arrived.promise]);
      });
    },
    sections,
  };
};
const offers = (loadAction: () => Promise<OfferSections>, more?: ReactNode) => (
  <ProductOffers loadAction={loadAction}>
    <OfferSlot name="buying">Loading</OfferSlot>
    <OfferSlot name="variants" />
    <OfferSlot name="recommendations" />
    <OfferSlot name="print" />
    {more}
  </ProductOffers>
);
const shownText = () => document.body.textContent;

it("replaces the price, the purchase and the print together when late cards say the session was refused", async () => {
  const late = lateRefusal();
  const load = async () => await Promise.resolve(late.sections);
  render(offers(load));
  await screen.findByText("Table 7,07");
  await late.arrive();
  expect(screen.getByText("Guest cards")).toBeTruthy();
  expect(screen.getByText("Table 12,10")).toBeTruthy();
  expect(screen.getByText("Print 12,10")).toBeTruthy();
  // Nothing chosen at the customer's price survives.
  expect(screen.getByText("Buy at 12,10")).toBeTruthy();
  expect(screen.getByLabelText("Chosen at")).toHaveProperty("value", "12,10");
  expect(shownText()).not.toContain("7,07");
});

it("never lets a refusal of earlier offers touch the next ones, nor fill a page after sign-out", async () => {
  const late = lateRefusal();
  const load = async () => await Promise.resolve(late.sections);
  const { rerender } = render(offers(load));
  await screen.findByText("Table 7,07");
  const next = { ...late.sections, recommendations: null, variants: <p>Table 9,09</p> };
  const loadNext = async () => await Promise.resolve(next);
  rerender(offers(loadNext));
  await screen.findByText("Table 9,09");
  await late.arrive();
  expect(screen.getByText("Table 9,09")).toBeTruthy();
  expect(shownText()).not.toContain("12,10");
  cleanup();

  const signedOut = lateRefusal();
  const loadSignedOut = async () => await Promise.resolve(signedOut.sections);
  render(offers(loadSignedOut));
  await screen.findByText("Table 7,07");
  act(() => resetCustomerData(null, null));
  await signedOut.arrive();
  expect(shownText()).toBe("Loading");
});

it("loses only the cards when their stream breaks", async () => {
  const logged = rstest.spyOn(console, "error").mockImplementation(() => {});
  const late = lateRefusal();
  const load = async () => await Promise.resolve(late.sections);
  render(offers(load));
  await screen.findByText("Table 7,07");
  await late.fail();
  expect(shownText()).toBe("Buy at 7,07Table 7,07Print 7,07");
  logged.mockRestore();
});

const Rows = () => {
  const { list, load } = useProductVariants();
  return (
    <button onClick={load} type="button">
      {list.status === "ready" ? `Rows ${list.variants[0]?.priceMinor}` : list.status}
    </button>
  );
};
const rows = (priceMinor: number) =>
  Response.json({
    product: fixtureCatalog.toProductSummary(product),
    variants: [{ ...variant, priceMinor }],
  });
/** The table's rows, or the chooser of sharing, watching, asking and favorites: each reads the prices by itself. */
const ends = ["refused", "signed out"].flatMap((end) =>
  ["loaded", "on the way"].map((state) => ({ end, state })),
);
const readTwice = async (
  content: ReactNode,
  { end, state }: (typeof ends)[number],
  steps: { first: () => Promise<void>; second: () => Promise<void> },
  start: () => void = () => {},
) => {
  const first = Promise.withResolvers<Response>();
  const sessions: (string | null)[] = [];
  const network = await serveHttp(async (request) => {
    sessions.push(request.headers.get("cookie"));
    return sessions.length === 1 ? await first.promise : rows(1210);
  });
  browserAt(`${network.origin}/cs/produkt/product`);
  // oxlint-disable-next-line unicorn/no-document-cookie -- The test browser has no Cookie Store API.
  document.cookie = "session=fixture-only";
  try {
    const late = lateRefusal();
    const load = async () => await Promise.resolve(late.sections);
    render(<StorefrontProviders>{offers(load, content)}</StorefrontProviders>);
    await screen.findByText("Table 7,07");
    start();
    await rstest.waitFor(() => expect(sessions).toEqual(["session=fixture-only"]));
    if (state === "loaded") {
      first.resolve(rows(707));
      await steps.first();
    }
    if (end === "signed out") {
      // The refusal of the session before then comes too late to matter.
      act(() => resetCustomerData(null, null));
    }
    await late.arrive();
    expect(shownText()).not.toContain("7,07");
    if (state === "on the way") {
      await network.aborts[0];
      first.resolve(rows(707));
    }
    await steps.second();
    expect(shownText()).not.toContain("7,07");
    // What is read from now on is asked for without the session that has ended.
    expect(sessions).toEqual(["session=fixture-only", null]);
  } finally {
    first.resolve(rows(707));
    cleanup();
    await network.idle();
    await network.close();
  }
};

const openRows = () => act(() => screen.getByText(/^(?:idle|Rows)/u).click());
it.each(ends)(
  "drops the table's rows that are $state when the session is $end, and reads them again as a guest",
  async (order) => {
    await readTwice(
      <ProductVariantsProvider slug="product">
        <Rows />
      </ProductVariantsProvider>,
      order,
      {
        first: async () => {
          await screen.findByText("Rows 707");
        },
        second: async () => {
          expect(screen.getByText("idle")).toBeTruthy();
          openRows();
          await screen.findByText("Rows 1210");
        },
      },
      openRows,
    );
  },
);

it.each(ends)(
  "empties an open variant chooser that is $state when the session is $end, and fills it again as a guest",
  async (order) => {
    await readTwice(
      <VariantSelectionDialog
        confirmLabel="Confirm"
        finalFocusEl={() => null}
        initialSelection={[variant.id]}
        onClose={() => {}}
        onConfirm={() => {}}
        productId={product.id}
        productName={product.name}
        slug="product"
        title="Choose"
      />,
      order,
      {
        first: async () => {
          await screen.findByText(/7,07/u, { selector: ".sf-favorites-price span" });
        },
        second: async () => {
          await screen.findByText(/12,10/u, { selector: ".sf-favorites-price span" });
          // The choice carries no price: it stays.
          expect(
            screen.getByRole("checkbox", { name: new RegExp(variant.sku, "u") }),
          ).toHaveProperty("checked", true);
        },
      },
    );
  },
);

it("keeps the session of a page that is rendered anew after a sign-out", async () => {
  const seen: { asGuest: boolean; id: number }[] = [];
  const Seen = () => {
    const generation = useOfferGeneration();
    useEffect(() => {
      seen.push(generation);
    }, [generation]);
    return null;
  };
  const { sections } = lateRefusal();
  const load = async () => await Promise.resolve(sections);
  const { rerender } = render(offers(load, <Seen />));
  await screen.findByText("Table 7,07");
  act(() => resetCustomerData(null, null));
  const again = async () => await Promise.resolve(sections);
  rerender(offers(again, <Seen />));
  await screen.findByText("Table 7,07");
  expect(seen).toEqual([
    { asGuest: false, id: 0 },
    { asGuest: true, id: 1 },
    { asGuest: false, id: 2 },
  ]);
});

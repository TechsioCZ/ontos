import { CustomerPriceSection } from "@/components/customer-price-section";
import { getDictionary } from "@/ontos/active-market";
import { Effect, Schema } from "effect";
import type { Metadata } from "next";
import { getBrand } from "@/brand";
import Image from "next/image";
import StoreLink from "@/components/store-link";
import { Badge } from "@techsio/ui-kit/atoms/badge";

import { ProductGrid } from "@/components/product-grid";
import { RefusedSession } from "@/components/refused-session";
import { PrimaryLinkButton } from "@/components/primary-link-button";
import { StorefrontWideShell } from "@/components/storefront-shell";
import { contentLocale } from "@/content/locale";
import { newsCopy } from "@/content/pages";
import { getProductStockStatus } from "@/lib/product-stock";
import { readSharedSelection } from "@/ontos/catalog-server";
import { createCatalog } from "@/ontos/catalog-model";
import { renderOperation } from "@/ontos/render-operation";
import { withCustomerPrices } from "@/ontos/customer-prices";

import { storefrontRuntime } from "@/ontos/runtime";

const isError = Schema.is(Schema.instanceOf(Error));

export const generateMetadata = async (): Promise<Metadata> => ({
  title: newsCopy[await contentLocale()].title,
});

const isGenericPromotionGroup = (name: string) => name.trim().toLocaleUpperCase("cs-CZ") === "AKCE";

// One flagged owner page (cards) per section; the model below still filters isNew/isAction/isSale locally.
const flagged = async (flag: "new" | "promotion") => {
  try {
    return await readSharedSelection({ flag, pageSize: 48 }, "card", renderOperation());
  } catch (error) {
    storefrontRuntime.runSync(
      Effect.logError("[AKROS] novinky", flag, isError(error) ? error.message : error),
    );
    return await readSharedSelection({ featured: true, pageSize: 20 }, "card", renderOperation());
  }
};
const NewsProducts = async ({ copy }: { copy: (typeof newsCopy)[keyof typeof newsCopy] }) => {
  const [news, promotions] = await Promise.all([flagged("new"), flagged("promotion")]);
  const newItems = createCatalog(news, { categories: [] }).getNewProducts();
  const offers = createCatalog(promotions, { categories: [] }).getPromotionItems();
  const promotedItems = offers
    .filter(
      ({ product }) =>
        !isGenericPromotionGroup(product.name) &&
        product.priceMinor > 0 &&
        getProductStockStatus(product) === "in-stock",
    )
    .toSorted((left, right) => Number(right.kind === "sale") - Number(left.kind === "sale"))
    .slice(0, 4);
  const promotedProductIds = new Set(promotedItems.map(({ product }) => product.id));
  const selected = newItems
    .filter(
      (product) => !promotedProductIds.has(product.id) && !isGenericPromotionGroup(product.name),
    )
    .slice(0, 4);
  const priced = await withCustomerPrices(
    { ...news, products: [...selected, ...promotedItems.map((item) => item.product)] },
    renderOperation(),
  );
  const { toProductSummary } = createCatalog(priced, { categories: [] });
  const newProducts = priced.products.slice(0, selected.length);
  const promotionProducts = priced.products.slice(selected.length).map(toProductSummary);

  return (
    <>
      <RefusedSession refused={priced.sessionRefused} />
      <section
        aria-labelledby="new-products-title"
        className="sf-news-section sf-product-listing-section"
      >
        <div className="sf-section__heading">
          <h2 id="new-products-title">{copy.newHeading}</h2>
          <StoreLink href="/vyhledavani?q=novinka">{copy.newAll}</StoreLink>
        </div>
        <ProductGrid action="detail" products={newProducts.map(toProductSummary)} />
      </section>
      <section
        aria-labelledby="sale-products-title"
        className="sf-news-section sf-news-section--sale sf-product-listing-section"
        id="action-products"
      >
        <div className="sf-section__heading">
          <h2 id="sale-products-title">{copy.saleHeading}</h2>
          <StoreLink href="/vyhledavani?q=akce">{copy.saleAll}</StoreLink>
        </div>
        <ProductGrid products={promotionProducts} />
      </section>
    </>
  );
};
const NewsPage = async () => {
  const [locale, cs] = await Promise.all([contentLocale(), getDictionary()]);
  const copy = newsCopy[locale];
  return (
    <StorefrontWideShell>
      <article className="sf-news-page">
        <header className="sf-news-hero">
          <Image
            alt={copy.heroAlt}
            fill
            loading="eager"
            priority
            sizes="100vw"
            src={getBrand().pages.newsHero}
          />
          <div className="sf-news-hero__overlay">
            <div>
              <Badge severity="danger" size="sm">
                {copy.badge}
              </Badge>
              <h1>{copy.heading}</h1>
              <p>{copy.intro}</p>
              <PrimaryLinkButton href="#action-products">{copy.heroAction}</PrimaryLinkButton>
            </div>
          </div>
        </header>
        <CustomerPriceSection label={cs.product.priceLoading}>
          <NewsProducts copy={copy} />
        </CustomerPriceSection>
      </article>
    </StorefrontWideShell>
  );
};

export default NewsPage;

import { CustomerPriceSection } from "@/components/customer-price-section";
import { Schema } from "effect";
import { FeaturedProductGrid } from "@/components/featured-product-grid";
import { HomeCarousel } from "@/components/home-carousel";
import { RefusedSession } from "@/components/refused-session";
import { StorefrontShell } from "@/components/storefront-shell";
import { getBrand } from "@/brand";
import { contentLocale } from "@/content/locale";
import { getDictionary } from "@/ontos/active-market";
import { createCatalog } from "@/ontos/catalog-model";
import { readFeaturedSelection } from "@/ontos/catalog-server";
import { withCustomerPrices } from "@/ontos/customer-prices";
import { renderOperation } from "@/ontos/render-operation";

const isText = Schema.is(Schema.String);

const Featured = async () => {
  // Only the shown cards ask for the customer's prices; the cards need no navigation tree.
  const operation = renderOperation();
  const page = await withCustomerPrices(await readFeaturedSelection(operation), operation);
  const { toProductSummary } = createCatalog(page, { categories: [] });
  return (
    <>
      <RefusedSession refused={page.sessionRefused} />
      <FeaturedProductGrid products={page.products.map(toProductSummary)} />
      {/* The page streams with status 200 also when this read fails: the warm-up (instrumentation.ts) looks for this. */}
      <span data-catalog-answered="" hidden />
    </>
  );
};
const HomePage = async () => {
  const [cs, locale] = await Promise.all([getDictionary(), contentLocale()]);
  const brand = getBrand();
  const copy = brand.copy[locale];
  const slides = brand.carousel.map(({ alt, ...slide }) => ({ ...slide, alt: alt[locale] }));
  return (
    <StorefrontShell>
      <HomeCarousel slides={slides} title={copy.companyTitle} />

      <section aria-labelledby="featured-title" className="grid gap-4">
        <div className="flex min-h-(--dimension-48) items-center bg-base-dark px-(--dimension-20) py-(--dimension-8) text-base-light">
          <h2 className="m-0 text-md font-bold leading-(--line-height-30)" id="featured-title">
            {cs.home.featuredTitle}
          </h2>
        </div>
        <CustomerPriceSection label={cs.product.priceLoading}>
          <Featured />
        </CustomerPriceSection>
      </section>

      <section
        aria-label={copy.companyIntro.label}
        className="mt-20 grid gap-3 px-2 text-sm leading-normal max-md:mt-8"
      >
        {copy.companyIntro.paragraphs.map((paragraph) => (
          <p className="m-0" key={paragraph.id}>
            {paragraph.content.map((part) =>
              isText(part) ? part : <strong key={part.strong}>{part.strong}</strong>,
            )}
          </p>
        ))}
      </section>
    </StorefrontShell>
  );
};

export default HomePage;

import type { Metadata } from "next";
import type { ReactNode } from "react";
import { CustomerPriceSection } from "@/components/customer-price-section";
import { Schema } from "effect";
import { FeaturedProductGrid } from "@/components/featured-product-grid";
import { HomeCarousel } from "@/components/home-carousel";
import { ProductGrid } from "@/components/product-grid";
import { RefusedSession } from "@/components/refused-session";
import { StorefrontShell } from "@/components/storefront-shell";
import { StructuredData } from "@/components/structured-data";
import { getBrand } from "@/brand";
import type { Brand } from "@/brand";
import { contentLocale } from "@/content/locale";
import { getDictionary, marketHref } from "@/ontos/active-market";
import { toProductCard } from "@/ontos/catalog-model";
import { readFeaturedSelection } from "@/ontos/catalog-server";
import { requestChannel } from "@/ontos/channel";
import { warmVariantRecords, withCustomerPrices } from "@/ontos/customer-prices";
import { readHomepageSections } from "@/ontos/homepage-sections";
import { absolutePageUrl } from "@/ontos/localized-pages";
import { renderOperation } from "@/ontos/render-operation";

const isText = Schema.is(Schema.String);

const retailHome = async (brand: Brand) => {
  if (brand.id !== "akros" || (await requestChannel()) !== "B2C") {
    return null;
  }
  const [absolute, path] = await Promise.all([absolutePageUrl(), marketHref("/")]);
  return { absolute, url: absolute(path) };
};

export const generateMetadata = async (): Promise<Metadata> => {
  const brand = getBrand();
  const home = await retailHome(brand);
  if (!home) {
    return {};
  }
  const { absolute, url } = home;
  const banner = brand.carousel.find((slide) => slide.id === "assortment");
  const preview = {
    description: brand.metadata.description.cs,
    images: banner ? [{ alt: banner.alt.cs, url: absolute(banner.src) }] : [],
    title: brand.metadata.defaultTitle.cs,
  };
  return {
    openGraph: { ...preview, locale: "cs_CZ", siteName: brand.name, type: "website", url },
    twitter: { ...preview, card: "summary_large_image" },
  };
};

const homeStructuredData = async (brand: Brand) => {
  const home = await retailHome(brand);
  if (!home) {
    return null;
  }
  const { absolute, url } = home;
  const publisher = { "@id": `${url}#organization` };
  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@id": `${url}#website`,
        "@type": "WebSite",
        description: brand.metadata.description.cs,
        inLanguage: "cs",
        name: brand.name,
        publisher,
        url,
      },
      {
        ...publisher,
        "@type": "Organization",
        address: brand.registration?.office,
        email: brand.contact.email,
        identifier: brand.registration?.companyId,
        legalName: brand.legalName,
        logo: brand.logo ? absolute(brand.logo.header) : undefined,
        name: brand.name,
        telephone: brand.contact.phone?.href.replace(/^tel:/u, ""),
        url,
        vatID: brand.registration?.vatId,
      },
    ],
  };
};

const ProductSection = ({
  children,
  id,
  title,
}: {
  children: ReactNode;
  id: string;
  title: string;
}) => (
  <section aria-labelledby={id} className="grid gap-4">
    <div className="flex min-h-(--dimension-48) items-center bg-base-dark px-(--dimension-20) py-(--dimension-8) text-base-light">
      <h2 className="m-0 text-md font-bold leading-(--line-height-30)" id={id}>
        {title}
      </h2>
    </div>
    {children}
  </section>
);

/** The page streams with status 200 also when its products fail: the warm-up (instrumentation.ts) looks for this. */
const CatalogAnswered = () => <span data-catalog-answered="" hidden />;

/** The active sections of stock variants, maybe none now; a shop without an active one keeps its featured products. */
const HomeProducts = async ({ featuredTitle }: { featuredTitle: string }) => {
  const operation = renderOperation();
  // Both at once: sections that are slow or fail must not leave the featured products waiting for their turn.
  const featuredRead = readFeaturedSelection(operation);
  // A failure counts only where the answer is used.
  void Promise.allSettled([featuredRead]);
  const home = await readHomepageSections(operation);
  if (home !== null) {
    return (
      <>
        <RefusedSession refused={home.sessionRefused} />
        {home.sections.length > 0 && (
          <div className="grid gap-12">
            {home.sections.map(({ cards, id, name }, index) => (
              <ProductSection id={`homepage-section-${id}`} key={id} title={name}>
                <ProductGrid
                  action="detail"
                  belowFold={index > 0}
                  columns="featured"
                  products={cards}
                />
              </ProductSection>
            ))}
          </div>
        )}
        <CatalogAnswered />
      </>
    );
  }
  // Only the shown cards ask for the customer's prices; the cards need no navigation tree.
  const featured = await featuredRead;
  const page = await withCustomerPrices(featured, operation);
  await warmVariantRecords(featured);
  return (
    <>
      <RefusedSession refused={page.sessionRefused} />
      <ProductSection id="featured-title" title={featuredTitle}>
        <FeaturedProductGrid products={page.products.map(toProductCard)} />
      </ProductSection>
      <CatalogAnswered />
    </>
  );
};
const HomePage = async () => {
  const brand = getBrand();
  const [cs, locale, data] = await Promise.all([
    getDictionary(),
    contentLocale(),
    homeStructuredData(brand),
  ]);
  const copy = brand.copy[locale];
  const slides = brand.carousel.map(({ alt, ...slide }) => ({ ...slide, alt: alt[locale] }));
  return (
    <StorefrontShell>
      {data && <StructuredData data={data} />}
      <HomeCarousel slides={slides} title={copy.companyTitle} />

      <CustomerPriceSection label={cs.product.priceLoading}>
        <HomeProducts featuredTitle={cs.home.featuredTitle} />
      </CustomerPriceSection>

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

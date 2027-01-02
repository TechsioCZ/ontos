import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cache, Suspense } from "react";
import { ArticleImage, PageBlocks } from "@/components/content-blocks";
import { ContactForm } from "@/components/contact-form";
import { ContactSlot } from "@/components/contact-slot";
import { readDisplayTariffs } from "@/ontos/checkout-options";
import { ShippingSlot } from "@/components/shipping-slot";
import { WithdrawalSection } from "@/components/withdrawal-section";
import { StorefrontBreadcrumbs } from "@/components/storefront-breadcrumbs";
import { StorefrontShell } from "@/components/storefront-shell";
import { getDictionary, marketHref } from "@/ontos/active-market";
import { absolutePageUrl } from "@/ontos/localized-pages";
import { articleLanguage, readPage } from "@/ontos/articles";

interface PageProps {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}
const publishedPage = cache(async (slug: string) => {
  const page = await readPage(slug, await articleLanguage());
  if (!page) {
    notFound();
  }
  return page;
});
export const generateMetadata = async ({ params }: PageProps): Promise<Metadata> => {
  const { slug } = await params;
  const [page, absolute, href] = await Promise.all([
    publishedPage(slug),
    absolutePageUrl(),
    marketHref(`/${slug}`),
  ]);
  return {
    alternates: { canonical: absolute(href) },
    description: page.seoDescription,
    title: page.seoTitle ?? page.title,
  };
};

const PageSlot = ({
  searchParams,
  slug,
}: {
  searchParams: PageProps["searchParams"];
  slug: string;
}) => {
  switch (slug) {
    case "faq": {
      return <ContactForm compact />;
    }
    case "kontakty": {
      return (
        // The product a question names is read now; the page does not wait for it.
        <Suspense fallback={<div aria-busy="true" className="min-h-96" />}>
          <ContactSlot searchParams={searchParams} />
        </Suspense>
      );
    }
    case "reklamace": {
      return (
        <>
          <WithdrawalSection />
          <ContactForm kind="COMPLAINT" />
        </>
      );
    }
    default: {
      return null;
    }
  }
};

const ContentPage = async ({ params, searchParams }: PageProps) => {
  const { slug } = await params;
  // The tariffs start with the text but never hold it back.
  const tariffs =
    slug === "doprava-a-platba" ? Promise.allSettled([readDisplayTariffs()]) : undefined;
  const [page, { header, product }] = await Promise.all([publishedPage(slug), getDictionary()]);
  return (
    <StorefrontShell>
      <StorefrontBreadcrumbs items={[{ href: "/", label: header.home }, { label: page.title }]} />
      <article className="sf-content-page sf-article" lang={page.language}>
        <header className="sf-content-page__heading">
          <h1>{page.title}</h1>
        </header>
        {page.coverImage && <ArticleImage image={page.coverImage} />}
        <PageBlocks blocks={page.blocks} slug={slug} />
        {tariffs ? (
          <Suspense
            fallback={
              <output aria-busy="true" className="block min-h-96">
                {product.priceLoading}
              </output>
            }
          >
            <ShippingSlot tariffs={tariffs} />
          </Suspense>
        ) : (
          <PageSlot searchParams={searchParams} slug={slug} />
        )}
      </article>
    </StorefrontShell>
  );
};

export default ContentPage;

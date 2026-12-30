import Link from "next/link";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cache } from "react";
import { ArticleImage, PageBlocks } from "@/components/content-blocks";
import { ContactForm } from "@/components/contact-form";
import { ContactSlot } from "@/components/contact-slot";
import { readCheckoutOptions } from "@/ontos/checkout-options";
import { ShippingSlot } from "@/components/shipping-slot";
import { WithdrawalSection } from "@/components/withdrawal-section";
import { StorefrontBreadcrumbs } from "@/components/storefront-breadcrumbs";
import { StorefrontShell } from "@/components/storefront-shell";
import { getDictionary, marketHref } from "@/ontos/active-market";
import { absolutePageUrl } from "@/ontos/localized-pages";
import { requestChannel } from "@/ontos/channel";
import { isCompanyInfoPage } from "@/ontos/public-company-pages";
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
      return <ContactSlot searchParams={searchParams} />;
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
  const companyPage = isCompanyInfoPage(`/${slug}`) && (await requestChannel()) === "B2B";
  const [page, { header }, shipping] = await Promise.all([
    publishedPage(slug),
    getDictionary(),
    slug === "doprava-a-platba" && !companyPage ? readCheckoutOptions() : null,
  ]);
  if (companyPage) {
    // No product-question lookup, checkout pricing, catalogue sidebar or account chrome on public pages.
    return (
      <main className="sf-wide-main">
        <Link href="/cs/prihlaseni" prefetch={false}>
          Přihlášení do B2B
        </Link>
        <article className="sf-content-page sf-article" lang={page.language}>
          <h1>{page.title}</h1>
          {page.coverImage && <ArticleImage image={page.coverImage} />}
          <PageBlocks blocks={page.blocks} slug={slug} />
        </article>
      </main>
    );
  }
  return (
    <StorefrontShell>
      <StorefrontBreadcrumbs items={[{ href: "/", label: header.home }, { label: page.title }]} />
      <article className="sf-content-page sf-article" lang={page.language}>
        <header className="sf-content-page__heading">
          <h1>{page.title}</h1>
        </header>
        {page.coverImage && <ArticleImage image={page.coverImage} />}
        <PageBlocks blocks={page.blocks} slug={slug} />
        {shipping ? (
          <ShippingSlot options={shipping} />
        ) : (
          <PageSlot searchParams={searchParams} slug={slug} />
        )}
      </article>
    </StorefrontShell>
  );
};

export default ContentPage;

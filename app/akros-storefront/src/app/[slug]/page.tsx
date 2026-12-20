import Link from "next/link";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cache } from "react";
import { ArticleImage, PageBlocks } from "@/components/content-blocks";
import { ContactForm } from "@/components/contact-form";
import { ContactSlot } from "@/components/contact-slot";
import { ShippingSlot } from "@/components/shipping-slot";
import { StorefrontBreadcrumbs } from "@/components/storefront-breadcrumbs";
import { StorefrontShell } from "@/components/storefront-shell";
import { getDictionary } from "@/ontos/active-market";
import { inChannel, requestChannel } from "@/ontos/channel";
import { isCompanyInfoPage } from "@/ontos/public-company-pages";
import { articleLanguage, readPage } from "@/ontos/articles";

interface PageProps {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}
const publishedPage = cache(async (slug: string) => {
  const shared = isCompanyInfoPage(`/${slug}`) && (await requestChannel()) === "B2B";
  // The public CMS is published on the retail channel. No customer cookie or catalogue request is relayed.
  const page = shared
    ? await inChannel("B2C", async () => await readPage(slug, "cs"))
    : await readPage(slug, await articleLanguage());
  if (!page) {
    notFound();
  }
  return page;
});
export const generateMetadata = async ({ params }: PageProps): Promise<Metadata> => {
  const { slug } = await params;
  const page = await publishedPage(slug);
  return { description: page.seoDescription, title: page.seoTitle ?? page.title };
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
    case "doprava-a-platba": {
      return <ShippingSlot />;
    }
    case "reklamace": {
      return <ContactForm kind="COMPLAINT" />;
    }
    default: {
      return null;
    }
  }
};

const ContentPage = async ({ params, searchParams }: PageProps) => {
  const { slug } = await params;
  const [page, { header }] = await Promise.all([publishedPage(slug), getDictionary()]);
  if (isCompanyInfoPage(`/${slug}`) && (await requestChannel()) === "B2B") {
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
        <PageSlot searchParams={searchParams} slug={slug} />
      </article>
    </StorefrontShell>
  );
};

export default ContentPage;

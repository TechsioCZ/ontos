import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cache } from "react";
import { ArticleImage, ContentBlocks } from "@/components/content-blocks";
import { ContactForm } from "@/components/contact-form";
import { ContactSlot } from "@/components/contact-slot";
import { ShippingSlot } from "@/components/shipping-slot";
import { StorefrontBreadcrumbs } from "@/components/storefront-breadcrumbs";
import { StorefrontShell } from "@/components/storefront-shell";
import { getDictionary } from "@/ontos/active-market";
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
  return (
    <StorefrontShell>
      <StorefrontBreadcrumbs items={[{ href: "/", label: header.home }, { label: page.title }]} />
      <article className="sf-content-page sf-article" lang={page.language}>
        <header className="sf-content-page__heading">
          <h1>{page.title}</h1>
        </header>
        {page.coverImage && <ArticleImage image={page.coverImage} />}
        <ContentBlocks blocks={page.blocks} />
        <PageSlot searchParams={searchParams} slug={slug} />
      </article>
    </StorefrontShell>
  );
};

export default ContentPage;

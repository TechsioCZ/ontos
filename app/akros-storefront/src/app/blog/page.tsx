import type { Metadata } from "next";
import type { ReactNode } from "react";

import { BlogOutage } from "@/components/blog-outage";
import { ArticleImage } from "@/components/content-blocks";
import StoreLink from "@/components/store-link";
import { StorefrontBreadcrumbs } from "@/components/storefront-breadcrumbs";
import { StorefrontShell } from "@/components/storefront-shell";
import { contentLocale } from "@/content/locale";
import { blogCopy } from "@/content/pages";
import { CatalogPagination } from "@/components/catalog-pagination";
import { catalogPageNumber } from "@/lib/catalog-pagination";
import { getDictionary, marketHref } from "@/ontos/active-market";
import { ARTICLE_PAGE_SIZE, articleLanguage, listArticles } from "@/ontos/articles";

interface BlogPageProps {
  searchParams: Promise<{ page?: string | string[] }>;
}

const previewText = (text: string) => {
  const limit = 200;
  if (text.length <= limit) {
    return text;
  }
  const boundary = text.lastIndexOf(" ", limit);
  return `${text.slice(0, boundary > 0 ? boundary : limit).trimEnd()}…`;
};

const pageNumber = async ({ searchParams }: BlogPageProps) => {
  const { page } = await searchParams;
  return catalogPageNumber(String(page ?? "1"));
};

export const generateMetadata = async (props: BlogPageProps): Promise<Metadata> => {
  const page = await pageNumber(props);
  const copy = blogCopy[await contentLocale()];
  return {
    alternates: { canonical: await marketHref(page === 1 ? "/blog" : `/blog?page=${page}`) },
    description: copy.intro,
    title: copy.title,
  };
};

/**
 * The articles staff published in OntOS Content for this market's language, in Content's order. A blog Content cannot
 * be read for is the outage message with a retry: never an empty blog, never the generic error page.
 */
const BlogPage = async (props: BlogPageProps) => {
  const [locale, language, { header }] = await Promise.all([
    contentLocale(),
    articleLanguage(),
    getDictionary(),
  ]);
  const copy = blogCopy[locale];
  const articles = await listArticles(language, await pageNumber(props)).catch(() => null);
  let listing: ReactNode;
  if (articles === null) {
    listing = <BlogOutage />;
  } else if (articles.total === 0) {
    listing = <p>{copy.empty}</p>;
  } else {
    listing = (
      <div className="sf-blog-grid">
        {articles.cards.map((article) => (
          <article className="sf-blog-card" key={article.slug}>
            <StoreLink aria-label={article.title} href={`/blog/${article.slug}`}>
              <h2>{article.title}</h2>
              {article.coverImage && <ArticleImage image={article.coverImage} sizes="100px" />}
              <p>
                {article.perex !== undefined && <span>{previewText(article.perex)} </span>}
                <span className="sf-blog-card__more">{copy.readMore}</span>
              </p>
            </StoreLink>
          </article>
        ))}
      </div>
    );
  }
  return (
    <StorefrontShell>
      <StorefrontBreadcrumbs items={[{ href: "/", label: header.home }, { label: header.blog }]} />
      <article className="sf-blog-page">
        <header className="sf-blog-header">
          <h1>{copy.title}</h1>
        </header>
        <div className="sf-blog-layout">
          <section aria-label={copy.title}>
            {listing}
            {articles && (
              <CatalogPagination
                currentPage={articles.page}
                itemCount={articles.total}
                label={copy.title}
                pageSize={ARTICLE_PAGE_SIZE}
                pathname="/blog"
              />
            )}
          </section>
        </div>
      </article>
    </StorefrontShell>
  );
};

export default BlogPage;

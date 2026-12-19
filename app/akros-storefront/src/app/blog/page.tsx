import type { Metadata } from "next";
import type { ReactNode } from "react";

import { BlogOutage } from "@/components/blog-outage";
import { ArticleImage, ArticleDate } from "@/components/content-blocks";
import { ContentLink } from "@/components/content-link";
import { StorefrontWideShell } from "@/components/storefront-shell";
import { contentLocale } from "@/content/locale";
import { blogCopy } from "@/content/pages";
import { CatalogPagination } from "@/components/catalog-pagination";
import { catalogPageNumber } from "@/lib/catalog-pagination";
import { marketHref } from "@/ontos/active-market";
import { ARTICLE_PAGE_SIZE, articleLanguage, listArticles } from "@/ontos/articles";

interface BlogPageProps {
  searchParams: Promise<{ page?: string | string[] }>;
}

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
  const [locale, language] = await Promise.all([contentLocale(), articleLanguage()]);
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
            <div className="sf-blog-card__content">
              {article.coverImage && <ArticleImage image={article.coverImage} />}
              <h2>{article.title}</h2>
              <ArticleDate date={article.updatedOn} />
              {article.perex === undefined ? null : <p>{article.perex}</p>}
              <ContentLink
                appearance="ghost"
                className="inline"
                href={`/blog/${article.slug}`}
                severity="secondary"
                size="current"
              >
                {copy.readMore}
              </ContentLink>
            </div>
          </article>
        ))}
      </div>
    );
  }
  return (
    <StorefrontWideShell>
      <article className="sf-blog-page">
        <header className="sf-blog-header">
          <h1>{copy.title}</h1>
          <p>{copy.intro}</p>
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
    </StorefrontWideShell>
  );
};

export default BlogPage;

import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cache } from "react";

import { BlogOutage } from "@/components/blog-outage";
import { ArticleImage, ArticleDate, ContentBlocks, Spans } from "@/components/content-blocks";
import { ContentLink } from "@/components/content-link";
import { StorefrontBreadcrumbs } from "@/components/storefront-breadcrumbs";
import { StorefrontShell } from "@/components/storefront-shell";
import { contentLocale } from "@/content/locale";
import { blogCopy } from "@/content/pages";
import { getDictionary, getMarketResolution, marketHref } from "@/ontos/active-market";
import { articleLanguage, articleLanguages, readArticle } from "@/ontos/articles";
import { absolutePageUrl, localizedAlternates } from "@/ontos/localized-pages";

const articlePath = (slug: string) => `/blog/${slug}`;

interface ArticlePageProps {
  params: Promise<{ slug: string }>;
}

/**
 * The one read of this article in the request's language, shared by the page and its metadata: the article (none when
 * it is not published in this language) or `outage` when Content cannot be read.
 */
const getArticle = cache(async (slug: string) => {
  try {
    return { article: await readArticle(slug, await articleLanguage()) };
  } catch {
    return "outage" as const;
  }
});

export const generateMetadata = async ({ params }: ArticlePageProps): Promise<Metadata> => {
  const { slug } = await params;
  const read = await getArticle(slug);
  if (read === "outage" || read.article === undefined) {
    return { title: blogCopy[await contentLocale()].title };
  }
  const { article } = read;
  const [absolute, { live }] = await Promise.all([absolutePageUrl(), getMarketResolution()]);
  // Alternates name only live markets: where this language is the only one, there is nothing to look up.
  const languages = live.some(({ locale }) => locale !== article.language)
    ? await articleLanguages(slug)
    : [article.language];
  const canonical = absolute(await marketHref(articlePath(slug)));
  // Alternates name only the languages the article is published in: a missing translation is no page.
  const alternates = await localizedAlternates(
    articlePath,
    Object.fromEntries(languages.map((language) => [language, slug] as const)),
  );
  const title = article.seoTitle ?? article.title;
  const shareImage = article.ogImage ?? article.coverImage;
  const description = article.seoDescription ?? article.perex;
  return {
    alternates: {
      canonical,
      languages: Object.fromEntries(
        Object.entries(alternates?.languages ?? {}).flatMap(([language, href]) =>
          languages.includes(language) ? [[language, absolute(href)] as const] : [],
        ),
      ),
    },
    description,
    openGraph: {
      ...(shareImage && {
        images: [
          {
            alt: shareImage.alt,
            height: shareImage.height,
            url: absolute(shareImage.path),
            width: shareImage.width,
          },
        ],
      }),
      description: article.shareDescription ?? description,
      modifiedTime: article.updatedOn,
      title: article.shareTitle ?? title,
      type: "article",
      url: canonical,
    },
    title,
  };
};

/** One published article in the market's language; a withdrawn or untranslated one is not found. */
const ArticlePage = async ({ params }: ArticlePageProps) => {
  const { slug } = await params;
  const [read, locale, { header }] = await Promise.all([
    getArticle(slug),
    contentLocale(),
    getDictionary(),
  ]);
  const copy = blogCopy[locale];
  if (read === "outage") {
    return (
      <StorefrontShell>
        <article className="sf-content-page">
          <header className="sf-content-page__heading">
            <h1>{copy.title}</h1>
          </header>
          <BlogOutage />
        </article>
      </StorefrontShell>
    );
  }
  if (read.article === undefined) {
    notFound();
  }
  const { article } = read;
  return (
    <StorefrontShell>
      <StorefrontBreadcrumbs
        items={[
          { href: "/", label: header.home },
          { href: "/blog", label: header.blog },
          { label: article.title },
        ]}
      />
      <article className="sf-content-page sf-article sf-blog-detail" lang={article.language}>
        <header className="sf-content-page__heading">
          <h1>{article.title}</h1>
          <div className="sf-blog-detail__intro">
            {article.coverImage && (
              <ArticleImage image={article.coverImage} sizes="(max-width: 760px) 100vw, 250px" />
            )}
            <div>
              <ArticleDate date={article.updatedOn} />
              {article.lead && (
                <p className="sf-article__perex">
                  <Spans owner="lead" spans={article.lead} />
                </p>
              )}
            </div>
          </div>
        </header>
        <ContentBlocks blocks={article.blocks} />
        <ContentLink
          appearance="ghost"
          className="inline"
          href="/blog"
          severity="secondary"
          size="current"
        >
          {copy.backToBlog}
        </ContentLink>
      </article>
    </StorefrontShell>
  );
};

export default ArticlePage;

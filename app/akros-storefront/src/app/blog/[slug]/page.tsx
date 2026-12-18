import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { cache } from "react";

import { ContentBlocks } from "@/components/content-blocks";
import { ContentLink } from "@/components/content-link";
import { StorefrontBreadcrumbs } from "@/components/storefront-breadcrumbs";
import { StorefrontShell } from "@/components/storefront-shell";
import { contentLocale } from "@/content/locale";
import { blogCopy } from "@/content/pages";
import { getDictionary, marketHref } from "@/ontos/active-market";
import { articleLanguage, articleLanguages, readArticle } from "@/ontos/articles";
import { localizedAlternates } from "@/ontos/localized-pages";

const articlePath = (slug: string) => `/blog/${slug}`;

interface ArticlePageProps {
  params: Promise<{ slug: string }>;
}

/** The one read of this article in the request's language, shared by the page and its metadata. */
const getArticle = cache(async (slug: string) => await readArticle(slug, await articleLanguage()));

const absoluteUrl = async () => {
  const requestHeaders = await headers();
  const host = requestHeaders.get("x-forwarded-host") ?? requestHeaders.get("host");
  const origin =
    host !== null && host !== ""
      ? `${requestHeaders.get("x-forwarded-proto") ?? "https"}://${host}`
      : undefined;
  return (path: string) => (origin === undefined ? path : new URL(path, origin).toString());
};

export const generateMetadata = async ({ params }: ArticlePageProps): Promise<Metadata> => {
  const { slug } = await params;
  const article = await getArticle(slug);
  if (article === undefined) {
    return { title: blogCopy[await contentLocale()].title };
  }
  const [absolute, languages] = await Promise.all([absoluteUrl(), articleLanguages(slug)]);
  const canonical = absolute(await marketHref(articlePath(slug)));
  // Alternates name only the languages the article is published in: a missing translation is no page.
  const alternates = await localizedAlternates(
    articlePath,
    Object.fromEntries(languages.map((language) => [language, slug] as const)),
  );
  const title = article.seoTitle ?? article.title;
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
    openGraph: { description, title, type: "article", url: canonical },
    title,
  };
};

/** One published article in the market's language; a withdrawn or untranslated one is not found. */
const ArticlePage = async ({ params }: ArticlePageProps) => {
  const { slug } = await params;
  const [article, locale, { header }] = await Promise.all([
    getArticle(slug),
    contentLocale(),
    getDictionary(),
  ]);
  if (article === undefined) {
    notFound();
  }
  const copy = blogCopy[locale];
  return (
    <StorefrontShell>
      <StorefrontBreadcrumbs
        items={[
          { href: "/", label: header.home },
          { href: "/blog", label: header.blog },
          { label: article.title },
        ]}
      />
      <article className="sf-content-page sf-article" lang={article.language}>
        <header className="sf-content-page__heading">
          <h1>{article.title}</h1>
          {article.perex === undefined ? null : (
            <p className="sf-article__perex">{article.perex}</p>
          )}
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

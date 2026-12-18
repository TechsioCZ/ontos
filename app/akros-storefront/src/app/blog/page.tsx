import type { Metadata } from "next";

import { ContentLink } from "@/components/content-link";
import { StorefrontWideShell } from "@/components/storefront-shell";
import { contentLocale } from "@/content/locale";
import { blogCopy } from "@/content/pages";
import { articleLanguage, listArticles } from "@/ontos/articles";

export const generateMetadata = async (): Promise<Metadata> => ({
  title: blogCopy[await contentLocale()].title,
});

/** The articles staff published in OntOS Content for this market's language, in Content's order. */
const BlogPage = async () => {
  const [locale, language] = await Promise.all([contentLocale(), articleLanguage()]);
  const copy = blogCopy[locale];
  const articles = await listArticles(language);
  return (
    <StorefrontWideShell>
      <article className="sf-blog-page">
        <header className="sf-blog-header">
          <h1>{copy.title}</h1>
          <p>{copy.intro}</p>
        </header>
        <div className="sf-blog-layout">
          <section aria-label={copy.title}>
            {articles.length === 0 ? (
              <p>{copy.empty}</p>
            ) : (
              <div className="sf-blog-grid">
                {articles.map((article) => (
                  <article className="sf-blog-card" key={article.slug}>
                    <div className="sf-blog-card__content">
                      <h2>{article.title}</h2>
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
            )}
          </section>
        </div>
      </article>
    </StorefrontWideShell>
  );
};

export default BlogPage;

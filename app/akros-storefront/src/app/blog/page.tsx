import type { Metadata } from "next";
import Image from "next/image";
import { Badge } from "@techsio/ui-kit/atoms/badge";
import { Input } from "@techsio/ui-kit/atoms/input";

import { PrimaryLinkButton } from "@/components/primary-link-button";
import { ContentLink } from "@/components/content-link";
import { StorefrontWideShell } from "@/components/storefront-shell";
import { brandLocale, getBrand } from "@/brand";
import { contentLocale } from "@/content/locale";
import { blogCopy } from "@/content/pages";

export const generateMetadata = async (): Promise<Metadata> => ({
  title: blogCopy[await contentLocale()].title,
});

const BlogPage = async () => {
  const locale = await contentLocale();
  const { blog } = getBrand().pages;
  const copy = blogCopy[locale];
  const articles = blog.articles[brandLocale(locale)];
  return (
    <StorefrontWideShell>
      <article className="sf-blog-page">
        <section aria-labelledby="featured-article-title" className="sf-blog-featured">
          <Image
            alt={copy.featuredAlt}
            height={800}
            loading="eager"
            priority
            sizes="(max-width: 760px) 100vw, 46vw"
            src={blog.featuredImage}
            width={1200}
          />
          <div>
            <p className="sf-blog-meta">
              <Badge severity="primary" size="sm">
                {copy.badge}
              </Badge>
              <span>{copy.date}</span>
            </p>
            <h1 id="featured-article-title">{copy.featuredTitle}</h1>
            <p>{copy.featuredExcerpt}</p>
            <div className="sf-blog-featured__actions">
              <PrimaryLinkButton href="#nejnovejsi">{copy.readFull}</PrimaryLinkButton>
              <span>{copy.readingTime}</span>
            </div>
          </div>
        </section>

        <div className="sf-blog-layout" id="nejnovejsi">
          <section aria-labelledby="latest-posts-title">
            <h2 id="latest-posts-title">{copy.latest}</h2>
            <div className="sf-blog-grid">
              {articles.map((article) => (
                <article className="sf-blog-card" key={article.title}>
                  <Image
                    alt=""
                    height={360}
                    loading="lazy"
                    sizes="(max-width: 760px) 100vw, 440px"
                    src={article.imageSrc}
                    width={864}
                  />
                  <div className="sf-blog-card__content">
                    <p className="sf-blog-meta">
                      <Badge severity="primary" size="sm">
                        {article.category.toUpperCase()}
                      </Badge>
                      <span>{article.date}</span>
                    </p>
                    <h3>{article.title}</h3>
                    <p>{article.excerpt}</p>
                    <ContentLink
                      appearance="ghost"
                      className="inline"
                      href="#featured-article-title"
                      severity="secondary"
                      size="current"
                    >
                      {copy.readMore}
                    </ContentLink>
                  </div>
                </article>
              ))}
            </div>
          </section>
          <aside aria-label={copy.toolsLabel} className="sf-blog-sidebar">
            <section>
              <h2>{copy.searchHeading}</h2>
              <Input
                aria-label={copy.searchLabel}
                placeholder={copy.searchPlaceholder}
                type="search"
              />
            </section>
            <section>
              <h2>{copy.popularHeading}</h2>
              <ul>
                {copy.tags.map((tag) => (
                  <li key={tag}>{tag}</li>
                ))}
              </ul>
            </section>
          </aside>
        </div>
      </article>
    </StorefrontWideShell>
  );
};

export default BlogPage;

import "server-only";
import {
  StorefrontContentPageSchema,
  StorefrontContentSchema,
} from "@app/commerce-storefront-api-contracts/product-content";
import type {
  StorefrontContent,
  StorefrontContentPage,
} from "@app/commerce-storefront-api-contracts/product-content";
import type { OperationOptions } from "@ontos/storefront-runtime";
import { Result, Schema } from "effect";

import { getMarketResolution } from "./active-market";
import { OntosError, storefrontRead } from "./gateway";

/**
 * Blog articles are OntOS Content (kind `ARTICLE`) that staff select for a use named `blog-<slug>`, one variant per
 * language. The use key is the article's address on every market (`/blog/<slug>`), so its languages are alternates
 * of one another. Content has no URL of its own (D25): the slug is the storefront's word for the use.
 */
export const ARTICLE_USE_PREFIX = "blog-";

/** The most articles the list shows, and the most discovery pages it walks to find them. */
export const ARTICLE_LIST_MAXIMUM = 24;
const DISCOVERY_PAGE_BUDGET = 5;
const DISCOVERY_PAGE_SIZE = 100;

export type ArticleBlock = StorefrontContent["blocks"][number];

/** One article as the list shows it. */
export interface ArticleCard {
  readonly perex: string | undefined;
  readonly slug: string;
  readonly title: string;
}

/** One article in one language, as its page renders it. */
export interface Article extends ArticleCard {
  readonly blocks: readonly ArticleBlock[];
  readonly language: string;
  readonly seoDescription: string | undefined;
  readonly seoTitle: string | undefined;
}

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

/** The slug of a blog use (`blog-novinky-2026` → `novinky-2026`); none for any other use. */
export const articleSlugOf = (useKey: string): string | undefined => {
  if (!useKey.startsWith(ARTICLE_USE_PREFIX)) {
    return undefined;
  }
  const slug = useKey.slice(ARTICLE_USE_PREFIX.length);
  return SLUG.test(slug) ? slug : undefined;
};

/** The use key of a requested slug; none for a slug no use can carry. */
export const articleUseKey = (slug: string): string | undefined =>
  SLUG.test(slug) && ARTICLE_USE_PREFIX.length + slug.length <= 120
    ? `${ARTICLE_USE_PREFIX}${slug}`
    : undefined;

/** The Content language of this request: the market's own locale, never another language in its place. */
export const articleLanguage = async (): Promise<string> => {
  const resolution = await getMarketResolution();
  return resolution.kind === "live" ? resolution.market.locale : resolution.locale;
};

const decodePage = Schema.decodeUnknownResult(StorefrontContentPageSchema);
const decodeContent = Schema.decodeUnknownResult(StorefrontContentSchema);

/** An answer outside the Storefront API contract is an outage of the edge, never an empty blog. */
const answerOf = <A>(decoded: Result.Result<A, Schema.SchemaError>, route: string): A => {
  if (Result.isFailure(decoded)) {
    throw new Error(
      `OntOS ${route} answer breaks the Storefront API contract: ${decoded.failure.message}`,
    );
  }
  return decoded.success;
};

/** A run of inline text and links, as Content's paragraphs, list items and captions carry it. */
export type ArticleSpans = Extract<ArticleBlock, { type: "paragraph" }>["spans"];

const spanText = (spans: ArticleSpans) =>
  spans
    .map((span) => (span.type === "text" ? span.text : span.link.text))
    .join("")
    .trim();

/** The perex is the article's first paragraph. */
export const perexOf = (blocks: readonly ArticleBlock[]): string | undefined => {
  const paragraph = blocks.find((block) => block.type === "paragraph");
  return paragraph?.type === "paragraph" ? spanText(paragraph.spans) || undefined : undefined;
};

const seoText = (content: StorefrontContent, field: "description" | "title") =>
  content.seo?.entries.find((entry) => entry.field === field)?.text;

/** A published text is an article only when Content calls it one and it sits on a blog use. */
export const articleOf = (content: StorefrontContent): Article | undefined => {
  const slug = articleSlugOf(content.useKey);
  if (slug === undefined || content.kind !== "ARTICLE" || content.subject !== undefined) {
    return undefined;
  }
  // The perex is shown above the body; the body starts after it.
  const perexIndex = content.blocks.findIndex((block) => block.type === "paragraph");
  return {
    blocks: content.blocks.filter((_, index) => index !== perexIndex),
    language: content.language,
    perex: perexOf(content.blocks),
    seoDescription: seoText(content, "description"),
    seoTitle: seoText(content, "title"),
    slug,
    title: content.title,
  };
};

const query = (params: Readonly<Record<string, string | undefined>>) => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      search.set(key, value);
    }
  }
  return search.toString();
};

/** Content that is not there in this language, or is no longer published, is a missing page. */
const MISSING = new Set(["CONTENT_LANGUAGE_MISSING", "CONTENT_NOT_FOUND"]);

/** One article in `language`; none when it is not published there. Any other refusal is thrown. */
export const readArticle = async (
  slug: string,
  language: string,
  options: OperationOptions & { readonly contentId?: string } = {},
): Promise<Article | undefined> => {
  const useKey = articleUseKey(slug);
  if (useKey === undefined) {
    return undefined;
  }
  const { contentId, ...operation } = options;
  try {
    const raw = await storefrontRead(
      `/contents/${useKey}?${query({ contentId, language })}`,
      undefined,
      operation,
    );
    return articleOf(answerOf(decodeContent(raw), "contents.read"));
  } catch (error) {
    if (OntosError.is(error) && error.code !== undefined && MISSING.has(error.code)) {
      return undefined;
    }
    throw error;
  }
};

type PublishedEntry = Extract<StorefrontContentPage["entries"][number], { outcome: "PUBLISHED" }>;

const isPublishedArticleUse = (
  entry: StorefrontContentPage["entries"][number],
): entry is PublishedEntry =>
  entry.outcome === "PUBLISHED" &&
  entry.subject === undefined &&
  articleSlugOf(entry.useKey) !== undefined;

/**
 * The published blog uses the discovery pages name, in their order, at most `ARTICLE_LIST_MAXIMUM`. Each page
 * continues the one before it, so the pages are read one after another within `DISCOVERY_PAGE_BUDGET`.
 */
const publishedArticleUses = async (
  filter: { readonly language?: string; readonly useKey?: string },
  options: OperationOptions,
  cursor?: string,
  pages = 1,
): Promise<readonly PublishedEntry[]> => {
  const answer = answerOf(
    decodePage(
      await storefrontRead(
        `/contents?${query({ ...filter, cursor, limit: String(DISCOVERY_PAGE_SIZE) })}`,
        undefined,
        options,
      ),
    ),
    "contents.list",
  );
  const found = answer.entries.filter(isPublishedArticleUse);
  const next = answer.nextCursor;
  if (
    next === undefined ||
    found.length >= ARTICLE_LIST_MAXIMUM ||
    pages >= DISCOVERY_PAGE_BUDGET
  ) {
    return found.slice(0, ARTICLE_LIST_MAXIMUM);
  }
  const rest = await publishedArticleUses(filter, options, next, pages + 1);
  return [...found, ...rest].slice(0, ARTICLE_LIST_MAXIMUM);
};

/** The articles published in `language`, each read at the Content its discovery entry names. */
export const listArticles = async (
  language: string,
  options: OperationOptions = {},
): Promise<readonly ArticleCard[]> => {
  const uses = await publishedArticleUses({ language }, options);
  const articles = await Promise.all(
    uses.map(async (entry) => {
      const slug = articleSlugOf(entry.useKey);
      return slug === undefined
        ? undefined
        : await readArticle(slug, language, { ...options, contentId: entry.contentId });
    }),
  );
  return articles
    .filter((article) => article !== undefined)
    .map(({ perex, slug, title }) => ({ perex, slug, title }));
};

/** The languages one article is published in, for its alternates. */
export const articleLanguages = async (
  slug: string,
  options: OperationOptions = {},
): Promise<readonly string[]> => {
  const useKey = articleUseKey(slug);
  if (useKey === undefined) {
    return [];
  }
  const uses = await publishedArticleUses({ useKey }, options);
  return [...new Set(uses.map((entry) => entry.language))];
};

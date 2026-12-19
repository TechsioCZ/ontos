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

export const ARTICLE_PAGE_SIZE = 24;
const DISCOVERY_PAGE_SIZE = 100;

export type ArticleBlock = StorefrontContent["blocks"][number];

/** One article as the list shows it. */
export interface ArticleCard {
  readonly coverImage?: StorefrontContent["coverImage"];
  readonly perex: string | undefined;
  readonly slug: string;
  readonly title: string;
  readonly updatedOn: string | undefined;
}

/** One article in one language, as its page renders it. */
export interface Article extends ArticleCard {
  readonly blocks: readonly ArticleBlock[];
  readonly language: string;
  readonly lead: ArticleSpans | undefined;
  readonly ogImage?: StorefrontContent["ogImage"];
  readonly seoDescription: string | undefined;
  readonly seoTitle: string | undefined;
  readonly shareDescription: string | undefined;
  readonly shareTitle: string | undefined;
}

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

/** The slug of a blog use (`blog-novinky-2026` → `novinky-2026`); none for any other use. */
const slugOf = (useKey: string, prefix: string): string | undefined => {
  if (!useKey.startsWith(prefix)) {
    return undefined;
  }
  const slug = useKey.slice(prefix.length);
  return SLUG.test(slug) ? slug : undefined;
};

const PAGE_PREFIX = "page-";
export const pageSlugOf = (key: string) => slugOf(key, PAGE_PREFIX);
export const articleSlugOf = (key: string) => slugOf(key, ARTICLE_USE_PREFIX);

/** The use key of a requested slug; none for a slug no use can carry. */
const keyFor = (slug: string, prefix: string): string | undefined =>
  SLUG.test(slug) && prefix.length + slug.length <= 120 ? `${prefix}${slug}` : undefined;

export const articleUseKey = (slug: string) => keyFor(slug, ARTICLE_USE_PREFIX);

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

const seoText = (
  content: StorefrontContent,
  field: "description" | "title" | "shareTitle" | "shareDescription" | "summary",
) => content.seo?.entries.find((entry) => entry.field === field)?.text;

/** A published text is an article only when Content calls it one and it sits on a blog use. */
export const articleOf = (content: StorefrontContent): Article | undefined => {
  const slug = articleSlugOf(content.useKey);
  if (slug === undefined || content.kind !== "ARTICLE" || content.subject !== undefined) {
    return undefined;
  }
  // Only lift a leading paragraph. Moving a later one above a table or heading changes the article.
  const summary = seoText(content, "summary");
  const [first] = content.blocks;
  const lead = summary === undefined && first?.type === "paragraph" ? first.spans : undefined;
  return {
    ...(content.coverImage && { coverImage: content.coverImage }),
    ...(content.ogImage && { ogImage: content.ogImage }),
    blocks: lead === undefined ? content.blocks : content.blocks.slice(1),
    language: content.language,
    lead: summary === undefined ? lead : [{ text: summary, type: "text" }],
    perex: summary ?? perexOf(content.blocks),
    seoDescription: seoText(content, "description"),
    seoTitle: seoText(content, "title"),
    shareDescription: seoText(content, "shareDescription"),
    shareTitle: seoText(content, "shareTitle"),
    slug,
    title: content.title,
    updatedOn: content.attribution?.factualUpdatedOn,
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

const readUse = async (
  useKey: string | undefined,
  language: string,
  options: OperationOptions & { readonly contentId?: string },
): Promise<StorefrontContent | undefined> => {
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
    const content = answerOf(decodeContent(raw), "contents.read");
    return content.useKey === useKey &&
      content.language === language &&
      content.subject === undefined
      ? content
      : undefined;
  } catch (error) {
    if (OntosError.is(error) && error.code !== undefined && MISSING.has(error.code)) {
      return undefined;
    }
    throw error;
  }
};

export const readArticle = async (
  slug: string,
  language: string,
  options: OperationOptions & { readonly contentId?: string } = {},
) => {
  const content = await readUse(articleUseKey(slug), language, options);
  return content && articleOf(content);
};

export const readPage = async (
  slug: string,
  language: string,
  options: OperationOptions & { readonly contentId?: string } = {},
) => {
  const content = await readUse(keyFor(slug, PAGE_PREFIX), language, options);
  return content && ["PAGE", "LEGAL_PAGE", "SERVICE_PAGE"].includes(content.kind)
    ? {
        ...content,
        seoDescription: seoText(content, "description"),
        seoTitle: seoText(content, "title"),
      }
    : undefined;
};

type PublishedEntry = Extract<StorefrontContentPage["entries"][number], { outcome: "PUBLISHED" }>;

const isPublishedUse =
  (prefix: string) =>
  (entry: StorefrontContentPage["entries"][number]): entry is PublishedEntry =>
    entry.outcome === "PUBLISHED" &&
    entry.subject === undefined &&
    slugOf(entry.useKey, prefix) !== undefined;

/** Numbered links need the full count of blog uses, not the count of all Content. Preserve cursor order. */
const publishedUses = async (
  prefix: string,
  filter: { readonly language?: string; readonly useKey?: string },
  options: OperationOptions,
): Promise<readonly PublishedEntry[]> => {
  const uses: PublishedEntry[] = [];
  const collect = async (cursor?: string): Promise<readonly PublishedEntry[]> => {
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
    uses.push(...answer.entries.filter(isPublishedUse(prefix)));
    return answer.nextCursor === undefined ? uses : await collect(answer.nextCursor);
  };
  return await collect();
};

/** Read full article bodies only for the requested page. */
export const listArticles = async (
  language: string,
  requested: number,
  options: OperationOptions = {},
) => {
  const published = await publishedUses(ARTICLE_USE_PREFIX, { language }, options);
  const page = Math.min(requested, Math.max(1, Math.ceil(published.length / ARTICLE_PAGE_SIZE)));
  const uses = published.slice((page - 1) * ARTICLE_PAGE_SIZE, page * ARTICLE_PAGE_SIZE);
  const articles = await Promise.all(
    uses.map(async (entry) => {
      const slug = articleSlugOf(entry.useKey);
      return slug === undefined
        ? undefined
        : await readArticle(slug, language, { ...options, contentId: entry.contentId });
    }),
  );
  const cards: ArticleCard[] = articles
    .filter((article) => article !== undefined)
    .map(({ coverImage, perex, slug, title, updatedOn }) => ({
      ...(coverImage && { coverImage }),
      perex,
      slug,
      title,
      updatedOn,
    }));
  return { cards, page, total: published.length };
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
  const uses = await publishedUses(ARTICLE_USE_PREFIX, { useKey }, options);
  return [...new Set(uses.map((entry) => entry.language))];
};

/** Discovery does not carry kind. Confirm each selection still names a page, not an unrelated use. */
export const publishedPages = async (language: string) => {
  const entries = await publishedUses(PAGE_PREFIX, { language }, {});
  const pages = await Promise.all(
    entries.map(async ({ contentId, useKey }) => {
      const slug = pageSlugOf(useKey);
      return slug !== undefined && (await readPage(slug, language, { contentId }))
        ? { contentId, slug }
        : undefined;
    }),
  );
  return pages.filter((page) => page !== undefined);
};

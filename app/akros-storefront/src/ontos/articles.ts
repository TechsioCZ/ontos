import "server-only";
import {
  StorefrontContentPageSchema,
  StorefrontContentSchema,
} from "@app/commerce-storefront-api-contracts/product-content";
import type {
  StorefrontContent,
  StorefrontContentPage,
} from "@app/commerce-storefront-api-contracts/product-content";
import type { Operation } from "@ontos/storefront-runtime";
import { createOperation, OWNER_WORK_LIMIT } from "@ontos/storefront-runtime";
import { Effect, Result, Schema } from "effect";

import { plainText } from "@/feeds/feed-format";
import { inDetached } from "./detached";
import { OntosError, OperationError, storefrontRead } from "./gateway";
import { storefrontRuntime } from "./runtime";
import { renderOperation } from "./render-operation";
import { createSharedReader, joined, sharedEntries } from "./shared-read";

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
export { getStoreLocale as articleLanguage } from "./active-market";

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
/** Texts taken from the old shop end with its name; the page title adds the brand itself. */
const seoTitle = (content: StorefrontContent, field: "title" | "shareTitle") => {
  const text = seoText(content, field);
  const end = text?.lastIndexOf("|") ?? -1;
  return text !== undefined && end > 0 && /^AKROS(?: b2c)?$/iu.test(text.slice(end + 1).trim())
    ? text.slice(0, end).trim()
    : text;
};
/** Some of them carry markup, which a search result would show as text. */
const seoDescription = (content: StorefrontContent, field: "description" | "shareDescription") =>
  plainText(seoText(content, field));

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
    seoDescription: seoDescription(content, "description"),
    seoTitle: seoTitle(content, "title"),
    shareDescription: seoDescription(content, "shareDescription"),
    shareTitle: seoTitle(content, "shareTitle"),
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

/** Published Content is the same for every visitor: shared like the catalogue, stale while refreshing. */
const CONTENT_TTL_MS = 15_000;

/** Content that is not there in this language, or is no longer published, is a missing page. */
const MISSING = new Set(["CONTENT_LANGUAGE_MISSING", "CONTENT_NOT_FOUND"]);
/** `read`'s text, or none when it is missing; any other failure stands. */
const unlessMissing = async <A>(read: () => Promise<A>): Promise<A | undefined> => {
  try {
    return await read();
  } catch (error) {
    if (OntosError.is(error) && error.code !== undefined && MISSING.has(error.code)) {
      return undefined;
    }
    throw error;
  }
};

const loadUse = async (
  useKey: string,
  language: string,
  contentId?: string,
  operation?: Operation,
): Promise<StorefrontContent> => {
  const raw = await storefrontRead(
    `/contents/${useKey}?${query({ contentId, language })}`,
    undefined,
    { operation },
  );
  return answerOf(decodeContent(raw), "contents.read");
};

const sharedUse = createSharedReader<StorefrontContent>();

/** A missing text is a failed read, so it is never kept: the page is there as soon as its text is published. */
const readUse = async (
  useKey: string | undefined,
  language: string,
): Promise<StorefrontContent | undefined> => {
  if (useKey === undefined) {
    return undefined;
  }
  const content = await unlessMissing(
    async () =>
      await sharedUse(
        JSON.stringify([language, useKey]),
        CONTENT_TTL_MS,
        async (operation) => await loadUse(useKey, language, undefined, operation),
        { stale: true },
      ),
  );
  return content?.useKey === useKey &&
    content.language === language &&
    content.subject === undefined
    ? content
    : undefined;
};

export const readArticle = async (slug: string, language: string) => {
  const content = await readUse(articleUseKey(slug), language);
  return content && articleOf(content);
};

const PAGE_KINDS: ReadonlySet<string> = new Set(["PAGE", "LEGAL_PAGE", "SERVICE_PAGE"]);

export const readPage = async (slug: string, language: string) => {
  const content = await readUse(keyFor(slug, PAGE_PREFIX), language);
  return content && PAGE_KINDS.has(content.kind)
    ? {
        ...content,
        seoDescription: seoDescription(content, "description"),
        seoTitle: seoTitle(content, "title"),
      }
    : undefined;
};

type PublishedEntry = Extract<StorefrontContentPage["entries"][number], { outcome: "PUBLISHED" }>;

const isPublishedUse = (entry: StorefrontContentPage["entries"][number]): entry is PublishedEntry =>
  entry.outcome === "PUBLISHED" && entry.subject === undefined;

// The blog, the header search and the sitemap are separate bundles of one process and need the same list.
const USES = Symbol.for("ontos.akros-storefront.published-uses");
const usesEntries = () => sharedEntries<readonly PublishedEntry[]>();
// SAFETY: this module alone initializes the process-wide USES symbol with the declared type.
const store = globalThis as typeof globalThis & { [USES]?: ReturnType<typeof usesEntries> };
store[USES] ??= usesEntries();
const sharedUses = createSharedReader(store[USES]);

/** Every published use of one language or one key, in cursor order. */
const readUses = async (filter: {
  readonly language?: string;
  readonly useKey?: string;
}): Promise<readonly PublishedEntry[]> =>
  await sharedUses(
    JSON.stringify([filter.language, filter.useKey]),
    CONTENT_TTL_MS,
    async (operation) => {
      const uses: PublishedEntry[] = [];
      const collect = async (cursor?: string): Promise<readonly PublishedEntry[]> => {
        const answer = answerOf(
          decodePage(
            await storefrontRead(
              `/contents?${query({ ...filter, cursor, limit: String(DISCOVERY_PAGE_SIZE) })}`,
              undefined,
              { operation },
            ),
          ),
          "contents.list",
        );
        uses.push(...answer.entries.filter(isPublishedUse));
        return answer.nextCursor === undefined ? uses : await collect(answer.nextCursor);
      };
      return await collect();
    },
    { stale: true },
  );

/** Numbered links need the full count of blog uses, not the count of all Content: one list answers every prefix. */
const publishedUses = async (
  prefix: string,
  filter: Parameters<typeof readUses>[0],
): Promise<readonly PublishedEntry[]> => {
  const uses = await readUses(filter);
  return uses.filter(({ useKey }) => slugOf(useKey, prefix) !== undefined);
};

/** What a list shows of one published revision. */
interface ListedRevision {
  readonly card: ArticleCard | undefined;
  readonly isPage: boolean;
  readonly title: string;
}

const listedOf = (content: StorefrontContent): ListedRevision => {
  const article = articleOf(content);
  return {
    card: article && {
      ...(article.coverImage && { coverImage: article.coverImage }),
      perex: article.perex,
      slug: article.slug,
      title: article.title,
      updatedOn: article.updatedOn,
    },
    isPage: content.subject === undefined && PAGE_KINDS.has(content.kind),
    title: content.title,
  };
};

const LISTED_LIMIT = 1000;
const listedRevisions = new Map<string, ListedRevision>();
const listedReads = new Map<string, Promise<ListedRevision | undefined>>();

/** Reads one listed text on a lifetime of its own: a search answered without it still leaves it held for the next. */
const loadListed = async (
  key: string,
  { contentId, language, revisionId, useKey }: PublishedEntry,
): Promise<ListedRevision | undefined> => {
  const operation = storefrontRuntime.runSync(createOperation());
  try {
    const content = await unlessMissing(
      async () =>
        await inDetached(async () => await loadUse(useKey, language, contentId, operation)),
    );
    if (content?.useKey !== useKey || content.language !== language) {
      return undefined;
    }
    const listed = listedOf(content);
    // A text published again since the list was read is shown, but not held as the revision the list named.
    if (content.revisionId === revisionId) {
      const [oldest] = listedRevisions.keys();
      if (oldest !== undefined && listedRevisions.size >= LISTED_LIMIT) {
        listedRevisions.delete(oldest);
      }
      listedRevisions.set(key, listed);
    }
    return listed;
  } finally {
    operation.dispose();
    listedReads.delete(key);
  }
};

/**
 * A published revision never changes, and what the edge withholds from it follows the products its entry names. So the
 * entry says whether the held answer still holds, and a list reads only the texts published since the last one.
 */
const readListed = async (
  entry: PublishedEntry,
  caller?: Operation,
): Promise<ListedRevision | undefined> => {
  const { contentId, dependencies, language, revisionId, useKey, variantId } = entry;
  const key = JSON.stringify([language, useKey, contentId, variantId, revisionId, dependencies]);
  const held = listedRevisions.get(key);
  if (held !== undefined) {
    return held;
  }
  const pending = listedReads.get(key) ?? loadListed(key, entry);
  listedReads.set(key, pending);
  return await joined(pending, caller);
};

/** Article bodies are read this many at a time, the width of the owner work the gateway admits at once. */
const ARTICLE_READ_CONCURRENCY = OWNER_WORK_LIMIT;

const isOperationError = Schema.is(Schema.instanceOf(OperationError));
const isError = Schema.is(Schema.instanceOf(Error));

/**
 * One text Content cannot answer leaves a gap in the list, never an outage of every other article, and is logged with
 * the failure's tag. The end of the request's own operation (cancelled, deadline, overloaded) is not about the text:
 * it ends the whole list.
 */
const readOrGap = async (
  entry: PublishedEntry,
  caller: Operation | undefined,
): Promise<ListedRevision | undefined> => {
  try {
    return await readListed(entry, caller);
  } catch (error) {
    if (isOperationError(error)) {
      throw error;
    }
    let failure = "unknown";
    if (OntosError.is(error)) {
      failure = error.code ?? `HTTP ${error.status}`;
    } else if (isError(error)) {
      failure = `${error.name}: ${error.message}`;
    }
    storefrontRuntime.runSync(
      Effect.logError(
        `AKROS published text unreadable: contentId=${entry.contentId} use=${entry.useKey} failure=${failure}`,
      ),
    );
    return undefined;
  }
};

/** What each use shows, in the order given; a text that cannot be read is a gap. */
const readAllListed = async (
  uses: readonly PublishedEntry[],
  caller?: Operation,
): Promise<readonly (ListedRevision | undefined)[]> => {
  const listed: (ListedRevision | undefined)[] = [];
  let next = 0;
  // Each worker takes the next use when its previous read is answered; results keep Content's order.
  const worker = async (): Promise<void> => {
    if (next >= uses.length) {
      return;
    }
    const index = next;
    next += 1;
    listed[index] = await readOrGap(uses[index], caller);
    await worker();
  };
  await Promise.all(
    Array.from({ length: Math.min(ARTICLE_READ_CONCURRENCY, uses.length) }, worker),
  );
  return listed;
};

const publicationTime = (entry: PublishedEntry) =>
  entry.publishedAt?.epochMilliseconds ?? Number.MIN_SAFE_INTEGER;

/** Equal publication times keep cursor order. Read full bodies only for the requested page. */
export const listArticles = async (language: string, requested: number) => {
  const articles = await publishedUses(ARTICLE_USE_PREFIX, { language });
  const published = articles.toSorted(
    (left, right) => publicationTime(right) - publicationTime(left),
  );
  const page = Math.min(requested, Math.max(1, Math.ceil(published.length / ARTICLE_PAGE_SIZE)));
  const uses = published.slice((page - 1) * ARTICLE_PAGE_SIZE, page * ARTICLE_PAGE_SIZE);
  const listed = await readAllListed(uses, renderOperation());
  const cards = listed.map((entry) => entry?.card).filter((card) => card !== undefined);
  return { cards, page, total: published.length };
};

/** One published article or page as the header search names it. */
export interface PublishedTitle {
  readonly kind: "article" | "page";
  readonly path: string;
  readonly perex?: string;
  readonly title: string;
}

/** Every article and page a shopper can open in this language; held revisions make a repeat read one list request. */
export const publishedTitles = async (language: string): Promise<readonly PublishedTitle[]> => {
  const lists = await Promise.all([
    publishedUses(ARTICLE_USE_PREFIX, { language }),
    publishedUses(PAGE_PREFIX, { language }),
  ]);
  const uses = lists.flat();
  const listed = await readAllListed(uses);
  return uses.flatMap(({ useKey }, index): PublishedTitle[] => {
    const text = listed[index];
    if (text?.card !== undefined) {
      const { perex, slug, title } = text.card;
      return [
        { kind: "article", path: `/blog/${slug}`, ...(perex !== undefined && { perex }), title },
      ];
    }
    const slug = pageSlugOf(useKey);
    return text?.isPage === true && slug !== undefined
      ? [{ kind: "page", path: `/${slug}`, title: text.title }]
      : [];
  });
};

/** The languages one article is published in, for its alternates. */
export const articleLanguages = async (slug: string): Promise<readonly string[]> => {
  const useKey = articleUseKey(slug);
  if (useKey === undefined) {
    return [];
  }
  const uses = await publishedUses(ARTICLE_USE_PREFIX, { useKey });
  return [...new Set(uses.map((entry) => entry.language))];
};

/** Discovery does not carry kind. Confirm each selection still names a page, not an unrelated use. */
export const publishedPages = async (language: string) => {
  const entries = await publishedUses(PAGE_PREFIX, { language });
  const pages = await Promise.all(
    entries.map(async (entry) => {
      const slug = pageSlugOf(entry.useKey);
      const listed = await readListed(entry);
      return slug !== undefined && listed?.isPage === true
        ? { contentId: entry.contentId, slug }
        : undefined;
    }),
  );
  return pages.filter((page) => page !== undefined);
};

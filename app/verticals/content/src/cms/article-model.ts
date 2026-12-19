import type { PublicationState } from '@app/content-contracts/content';
import type { ContentDocument } from '@app/content-contracts/document';
import type { ContentBlock } from '@app/content-contracts/document/block';
import { spanText } from '@app/content-contracts/document/inline';
import type { ContentScope } from '@app/content-contracts/scope';
import { Array as Arr, DateTime, Option, Record, Schema } from 'effect';

/** The Content kind of a blog article and the use prefix the storefront reads it from (`blog-<slug>`). */
export const ARTICLE_KIND = 'ARTICLE';
export const BLOG_USE_PREFIX = 'blog-';
export const ARTICLE_LANGUAGES = ['cs', 'sk', 'en'] as const;

export const ARTICLE_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
export const ARTICLE_SLUG_MAX_LENGTH = 115;
const TITLE_MAX = 300;
const TEXT_MAX = 10_000;
const HEADING_MAX = 1000;
const SEO_MAX = 1000;

export const ArticleHeadingLevelSchema = Schema.Literals([2, 3, 4]);
export type ArticleHeadingLevel = typeof ArticleHeadingLevelSchema.Type;
export const articleHeadingLevels = ArticleHeadingLevelSchema.literals;

export const ArticleStatusSchema = Schema.Literals(['published', 'withdrawn', 'draft']);
export type ArticleStatus = typeof ArticleStatusSchema.Type;

type Seo = NonNullable<ContentDocument['seo']>;
type SeoEntry = Seo['entries'][number];

type HeadingBlock = Extract<ContentBlock, { readonly type: 'heading' }>;
type ParagraphBlock = Extract<ContentBlock, { readonly type: 'paragraph' }>;
type BulletListBlock = Extract<ContentBlock, { readonly type: 'bulletList' }>;

/** One block of the article body as the editor shows it. `original` keeps links and attribution of untouched text. */
export type ArticleBodyBlock =
  | {
      readonly id: string;
      readonly kind: 'heading';
      readonly level: ArticleHeadingLevel;
      readonly original: HeadingBlock | null;
      readonly text: string;
    }
  | {
      readonly id: string;
      readonly kind: 'paragraph';
      readonly original: ParagraphBlock | null;
      readonly text: string;
    }
  | {
      readonly id: string;
      readonly items: readonly string[];
      readonly kind: 'bulletList';
      readonly original: BulletListBlock | null;
    }
  | {
      readonly block: ContentBlock;
      readonly id: string;
      readonly kind: 'preserved';
    };

export interface ArticleDraft {
  readonly body: readonly ArticleBodyBlock[];
  /** What the document carries beside title, blocks and SEO (attribution, legal context): saved back as it was. */
  readonly extra: Omit<ContentDocument, 'blocks' | 'seo' | 'title'>;
  readonly perex: string;
  readonly seoDescription: string;
  /** SEO entries the editor does not edit (summary, share texts), saved back as they were. */
  readonly seoOtherEntries: readonly SeoEntry[];
  readonly seoPublisher: Seo['publisher'] | null;
  readonly seoTitle: string;
  readonly slug: string;
  readonly title: string;
}

export interface ArticleDraftIssue {
  readonly code: string;
  /** Field key: title, slug, perex, seoTitle, seoDescription or a block id. */
  readonly field: string;
}

export const emptyArticleDraft = (): ArticleDraft => ({
  body: [],
  extra: {},
  perex: '',
  seoDescription: '',
  seoOtherEntries: [],
  seoPublisher: null,
  seoTitle: '',
  slug: '',
  title: '',
});

const textOfSpans = (spans: Parameters<typeof spanText>[0]): string => spanText(spans).trim();
const plainSpans = (text: string) => [{ text: text.trim(), type: 'text' as const }];

const bodyBlockOf = (block: ContentBlock, id: string): ArticleBodyBlock => {
  if (block.type === 'heading') {
    return { id, kind: 'heading', level: block.level, original: block, text: block.text };
  }
  if (block.type === 'paragraph') {
    return { id, kind: 'paragraph', original: block, text: textOfSpans(block.spans) };
  }
  if (block.type === 'bulletList') {
    return { id, items: block.items.map((spans) => textOfSpans(spans)), kind: 'bulletList', original: block };
  }
  return { block, id, kind: 'preserved' };
};

/** The editor's view of a stored document: the first paragraph is the perex, every other block is the body. */
export const draftFromDocument = (document: ContentDocument): ArticleDraft => {
  const perexIndex = document.blocks.findIndex((block) => block.type === 'paragraph');
  const perexBlock = Option.fromNullishOr(document.blocks[perexIndex]);
  const perex = Option.match(perexBlock, {
    onNone: () => '',
    onSome: (block) => (block.type === 'paragraph' ? textOfSpans(block.spans) : ''),
  });
  const body = document.blocks.flatMap((block, index) =>
    index === perexIndex ? [] : [bodyBlockOf(block, `block-${index}`)],
  );
  const entries = document.seo?.entries ?? [];
  const entryText = (field: SeoEntry['field']) => entries.find((entry) => entry.field === field)?.text ?? '';
  const { blocks: _blocks, seo: _seo, title: _title, ...extra } = document;
  return {
    body,
    extra,
    perex,
    seoDescription: entryText('description'),
    seoOtherEntries: entries.filter((entry) => entry.field !== 'title' && entry.field !== 'description'),
    seoPublisher: document.seo?.publisher ?? null,
    seoTitle: entryText('title'),
    slug: '',
    title: document.title,
  };
};

/** Untouched text keeps its stored spans (links); changed text becomes plain text. */
const spansFor = (original: ParagraphBlock['spans'] | null, text: string) =>
  original !== null && textOfSpans(original) === text.trim() ? original : plainSpans(text);

const extrasOf = (original: ContentBlock | null) => {
  const claimOrigin = Option.fromNullishOr(
    original !== null && 'claimOrigin' in original ? original.claimOrigin : null,
  );
  const subjects = Option.fromNullishOr(original !== null && 'subjects' in original ? original.subjects : null);
  return { ...Record.getSomes({ claimOrigin }), ...Record.getSomes({ subjects }) };
};

const writtenBlock = (
  block: Exclude<ArticleBodyBlock, { readonly kind: 'preserved' }>,
  blockId: string,
): ContentBlock => {
  if (block.kind === 'heading') {
    return { ...extrasOf(block.original), blockId, level: block.level, text: block.text.trim(), type: 'heading' };
  }
  if (block.kind === 'paragraph') {
    return {
      ...extrasOf(block.original),
      blockId,
      spans: spansFor(block.original?.spans ?? null, block.text),
      type: 'paragraph',
    };
  }
  return {
    ...extrasOf(block.original),
    blockId,
    items: block.items.map((item, index) => spansFor(block.original?.items[index] ?? null, item)),
    type: 'bulletList',
  };
};

/** Fresh ids for the blocks the editor wrote; a preserved block keeps its own, so no two blocks share one. */
const writtenBodyBlocks = (body: readonly ArticleBodyBlock[]): readonly ContentBlock[] => {
  const reserved = new Set([
    'perex',
    ...body.flatMap((block) => (block.kind === 'preserved' ? [block.block.blockId] : [])),
  ]);
  return body.map((block, index) => {
    if (block.kind === 'preserved') {
      return block.block;
    }
    const preferred = `b${index + 1}`;
    const blockId = Arr.range(0, body.length)
      .map((suffix) => (suffix === 0 ? preferred : `${preferred}-${suffix}`))
      .find((candidate) => !reserved.has(candidate));
    const chosen = blockId ?? `${preferred}-${reserved.size}`;
    reserved.add(chosen);
    return writtenBlock(block, chosen);
  });
};

const seoOf = (draft: ArticleDraft): ContentDocument['seo'] | null => {
  const title = draft.seoTitle.trim();
  const description = draft.seoDescription.trim();
  const entries: readonly SeoEntry[] = [
    ...(title === '' ? [] : [{ field: 'title' as const, text: title }]),
    ...(description === '' ? [] : [{ field: 'description' as const, text: description }]),
    ...draft.seoOtherEntries,
  ];
  if (entries.length === 0 && draft.seoPublisher === null) {
    return null;
  }
  return { entries, ...Record.getSomes({ publisher: Option.fromNullOr(draft.seoPublisher) }) };
};

/** The document the draft saves: the perex first, then the body, in the shape the storefront renders. */
export const documentFromDraft = (draft: ArticleDraft): ContentDocument => ({
  ...draft.extra,
  blocks: [{ blockId: 'perex', spans: plainSpans(draft.perex), type: 'paragraph' }, ...writtenBodyBlocks(draft.body)],
  ...Record.getSomes({ seo: Option.fromNullOr(seoOf(draft)) }),
  title: draft.title.trim(),
});

export const articleUseKey = (slug: string): string => `${BLOG_USE_PREFIX}${slug}`;

/** The slug of a blog use; none for any other use or a slug the storefront cannot address. */
export const articleSlugOfUseKey = (useKey: string): Option.Option<string> => {
  const slug = useKey.startsWith(BLOG_USE_PREFIX) ? useKey.slice(BLOG_USE_PREFIX.length) : '';
  return ARTICLE_SLUG_PATTERN.test(slug) ? Option.some(slug) : Option.none();
};

/** The languages an article can be written in: the market languages and any other it already has. */
export const articleLanguagesFor = (languages: readonly string[]): readonly string[] => [
  ...new Set([...ARTICLE_LANGUAGES, ...languages]),
];

const BLOCK_REQUIRED = 'block.required';
const BLOCK_TOO_LONG = 'block.tooLong';

const tooLong = (value: string, maximum: number): boolean => value.trim().length > maximum;

const requiredText = (field: string, value: string, maximum: number, prefix: string): readonly ArticleDraftIssue[] => {
  if (value.trim() === '') {
    return [{ code: `${prefix}.required`, field }];
  }
  return tooLong(value, maximum) ? [{ code: `${prefix}.tooLong`, field }] : [];
};

const slugIssues = (draft: ArticleDraft): readonly ArticleDraftIssue[] => {
  const slug = draft.slug.trim();
  if (slug === '') {
    return [{ code: 'slug.required', field: 'slug' }];
  }
  return slug.length > ARTICLE_SLUG_MAX_LENGTH || !ARTICLE_SLUG_PATTERN.test(slug)
    ? [{ code: 'slug.invalid', field: 'slug' }]
    : [];
};

const blockIssues = (block: ArticleBodyBlock): readonly ArticleDraftIssue[] => {
  if (block.kind === 'preserved') {
    return [];
  }
  if (block.kind === 'bulletList') {
    if (block.items.every((item) => item.trim() === '')) {
      return [{ code: 'list.required', field: block.id }];
    }
    return block.items.some((item) => tooLong(item, TEXT_MAX)) ? [{ code: BLOCK_TOO_LONG, field: block.id }] : [];
  }
  if (block.text.trim() === '') {
    return [{ code: BLOCK_REQUIRED, field: block.id }];
  }
  return tooLong(block.text, block.kind === 'heading' ? HEADING_MAX : TEXT_MAX)
    ? [{ code: BLOCK_TOO_LONG, field: block.id }]
    : [];
};

const seoIssues = (draft: ArticleDraft): readonly ArticleDraftIssue[] => [
  ...(tooLong(draft.seoTitle, SEO_MAX) ? [{ code: 'seoTitle.tooLong', field: 'seoTitle' }] : []),
  ...(tooLong(draft.seoDescription, SEO_MAX) ? [{ code: 'seoDescription.tooLong', field: 'seoDescription' }] : []),
];

/** What keeps the draft from being saved, in the order the form shows it. */
export const articleDraftIssues = (draft: ArticleDraft): readonly ArticleDraftIssue[] => [
  ...requiredText('title', draft.title, TITLE_MAX, 'title'),
  ...slugIssues(draft),
  ...requiredText('perex', draft.perex, TEXT_MAX, 'perex'),
  ...seoIssues(draft),
  ...draft.body.flatMap(blockIssues),
];

export interface ArticleVariantState {
  readonly headRevisionId: string | null;
  readonly language: string;
  readonly publication: {
    readonly publishedRevisionId: string | null;
    readonly state: PublicationState;
    readonly version: number;
  };
  readonly scope: ContentScope;
  readonly variantId: string;
}

export interface ArticleSelectionState {
  readonly language: string;
  readonly target: ContentScope;
  readonly useKey: string;
  readonly variantId: string;
  readonly version: number;
}

/** Published when any language is, withdrawn when one was and none is, a draft otherwise. */
export const articleStatusOf = (variants: readonly ArticleVariantState[]): ArticleStatus => {
  const states = new Set(variants.map((variant) => variant.publication.state));
  if (states.has('PUBLISHED')) {
    return 'published';
  }
  return states.has('WITHDRAWN') ? 'withdrawn' : 'draft';
};

const isBlogSelectionOfTenant = (selection: ArticleSelectionState): boolean =>
  selection.target.kind === 'TENANT' && Option.isSome(articleSlugOfUseKey(selection.useKey));

/** The slug of the article's blog use at the Tenant; the preferred language's when several languages differ. */
export const articleSlugOfSelections = (
  selections: readonly ArticleSelectionState[],
  preferredLanguage: string,
): Option.Option<string> => {
  const candidates = selections.filter(isBlogSelectionOfTenant);
  const chosen = Option.fromNullishOr(candidates.find((selection) => selection.language === preferredLanguage)).pipe(
    Option.orElse(() => Arr.head(candidates)),
  );
  return chosen.pipe(Option.flatMap((selection) => articleSlugOfUseKey(selection.useKey)));
};

/** The slug the article is addressed by in one language, from that language's variant selection. */
export const articleSlugForVariant = (
  selections: readonly ArticleSelectionState[],
  variantId: string,
  language: string,
): Option.Option<string> =>
  Arr.findFirst(
    selections,
    (selection) =>
      selection.variantId === variantId && selection.language === language && isBlogSelectionOfTenant(selection),
  ).pipe(Option.flatMap((selection) => articleSlugOfUseKey(selection.useKey)));

/** The latest of the instants, none for no instant. */
export const latestInstant = (instants: readonly DateTime.Utc[]): Option.Option<DateTime.Utc> =>
  Arr.reduce(instants, Option.none<DateTime.Utc>(), (latest, next) =>
    Option.some(Option.match(latest, { onNone: () => next, onSome: (current) => DateTime.max(current, next) })),
  );

const FORMATS = {
  cs: new Intl.DateTimeFormat('cs-CZ', { dateStyle: 'medium', timeStyle: 'short' }),
  en: new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' }),
  sk: new Intl.DateTimeFormat('sk-SK', { dateStyle: 'medium', timeStyle: 'short' }),
} as const;

/** A staff date and time in the language of the page. */
export const formatContentDate = (instant: Option.Option<DateTime.Utc>, language: string): string =>
  Option.match(instant, {
    onNone: () => '—',
    onSome: (value) => {
      const format = language === 'cs' || language === 'sk' ? FORMATS[language] : FORMATS.en;
      return format.format(DateTime.toDateUtc(value));
    },
  });

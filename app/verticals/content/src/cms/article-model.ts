import type { DraftBlock } from './media/placement.ts';
import type { PreparedImage } from './media/upload.ts';
import { SecureRandom } from 'effect/crypto';
import type { EditorialKind, PublicationState } from '@app/content-contracts/content';
import type { ContentDocument } from '@app/content-contracts/document';
import { ContentBlockSchema } from '@app/content-contracts/document/block';
import type { ContentBlock } from '@app/content-contracts/document/block';
import { spanText } from '@app/content-contracts/document/inline';
import type { ContentScope } from '@app/content-contracts/scope';
import { Array as Arr, DateTime, Option, Record, Schema } from 'effect';

/** The Content kind of a blog article and the use prefix the storefront reads it from (`blog-<slug>`). */
export const ARTICLE_KIND = 'ARTICLE';
export const BLOG_USE_PREFIX = 'blog-';
export const prefixFor = (kind: EditorialKind) => (kind === ARTICLE_KIND ? BLOG_USE_PREFIX : 'page-');
export const publicPath = (kind: EditorialKind, slug: string, language: string) =>
  kind === ARTICLE_KIND ? `/blog/${slug}` : `/${language}/${slug}`;
export const ARTICLE_LANGUAGES = ['cs', 'sk', 'en'] as const;

export const ARTICLE_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
export const ARTICLE_SLUG_MAX_LENGTH = 115;
const TITLE_MAX = 300;
const TEXT_MAX = 10_000;
const SEO_MAX = 1000;

export const ArticleStatusSchema = Schema.Literals(['published', 'withdrawn', 'draft']);
export type ArticleStatus = typeof ArticleStatusSchema.Type;

type Seo = NonNullable<ContentDocument['seo']>;
type SeoEntry = Seo['entries'][number];

type DraftDocument = Omit<ContentDocument, 'blocks'> & { readonly blocks: readonly DraftBlock[] };
type Paragraph = Extract<ContentBlock, { type: 'paragraph' }>;

export interface PendingCover {
  readonly alt: string;
  readonly file: PreparedImage;
}

export interface ArticleDraft {
  readonly body: readonly DraftBlock[];
  /** What the document carries beside title, blocks and SEO (attribution, legal context): saved back as it was. */
  readonly extra: Omit<ContentDocument, 'blocks' | 'seo' | 'title'>;
  readonly pendingCover: PendingCover | null;
  readonly perex: Paragraph;
  readonly perexIndex: number;
  readonly seoDescription: string;
  /** Keep entry order and subjects when updating individual search texts. */
  readonly seoEntries: readonly SeoEntry[];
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
  pendingCover: null,
  perex: { blockId: 'perex', spans: [], type: 'paragraph' },
  perexIndex: 0,
  seoDescription: '',
  seoEntries: [],
  seoPublisher: null,
  seoTitle: '',
  slug: '',
  title: '',
});

/** The editor's view of a stored document: the first paragraph is the perex, every other block is the body. */
export const draftFromDocument = (document: DraftDocument, kind: EditorialKind = ARTICLE_KIND): ArticleDraft => {
  const perexIndex = kind === ARTICLE_KIND ? document.blocks.findIndex((block) => block.type === 'paragraph') : -1;
  const first = document.blocks[perexIndex];
  const perex =
    first?.type === 'paragraph'
      ? first
      : {
          ...emptyArticleDraft().perex,
          blockId: `b-${SecureRandom.uuidV4Unsafe()}`,
        };
  const body = document.blocks.filter((_, index) => index !== perexIndex);
  const entries = document.seo?.entries ?? [];
  const entryText = (field: SeoEntry['field']) => entries.find((entry) => entry.field === field)?.text ?? '';
  const { blocks: _blocks, seo: _seo, title: _title, ...extra } = document;
  return {
    body,
    extra,
    pendingCover: null,
    perex,
    perexIndex: Math.max(0, perexIndex),
    seoDescription: entryText('description'),
    seoEntries: entries,
    seoPublisher: document.seo?.publisher ?? null,
    seoTitle: entryText('title'),
    slug: '',
    title: document.title,
  };
};

const seoOf = (draft: ArticleDraft): ContentDocument['seo'] | null => {
  const changes = { description: draft.seoDescription.trim(), title: draft.seoTitle.trim() };
  const entries = draft.seoEntries.flatMap<SeoEntry>((entry) => {
    if (entry.field !== 'title' && entry.field !== 'description') {
      return [entry];
    }
    const text = changes[entry.field];
    return text === '' ? [] : [{ ...entry, text }];
  });
  for (const field of ['title', 'description'] as const) {
    if (changes[field] !== '' && !entries.some((entry) => entry.field === field)) {
      entries.push({ field, text: changes[field] });
    }
  }
  if (entries.length === 0 && draft.seoPublisher === null) {
    return null;
  }
  return { entries, ...Record.getSomes({ publisher: Option.fromNullOr(draft.seoPublisher) }) };
};

export const documentFromDraft = (draft: ArticleDraft): DraftDocument => ({
  ...draft.extra,
  blocks: [
    ...draft.body.slice(0, draft.perexIndex),
    ...(draft.perex.spans.length > 0 ? [draft.perex] : []),
    ...draft.body.slice(draft.perexIndex),
  ],
  ...Record.getSomes({ seo: Option.fromNullOr(seoOf(draft)) }),
  title: draft.title.trim(),
});

export const articleUseKey = (slug: string, kind: EditorialKind = ARTICLE_KIND): string => `${prefixFor(kind)}${slug}`;

/** The slug of a blog use; none for any other use or a slug the storefront cannot address. */
export const articleSlugOfUseKey = (useKey: string, kind: EditorialKind = ARTICLE_KIND): Option.Option<string> => {
  const prefix = prefixFor(kind);
  const slug = useKey.startsWith(prefix) ? useKey.slice(prefix.length) : '';
  return ARTICLE_SLUG_PATTERN.test(slug) ? Option.some(slug) : Option.none();
};

/** The languages an article can be written in: the market languages and any other it already has. */
export const articleLanguagesFor = (languages: readonly string[]): readonly string[] => [
  ...new Set([...ARTICLE_LANGUAGES, ...languages]),
];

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

const blockIssues = (block: DraftBlock): readonly ArticleDraftIssue[] => {
  if ('pending' in block || Option.isSome(Schema.decodeUnknownOption(ContentBlockSchema)(block))) {
    return [];
  }
  const empty =
    block.type === 'heading'
      ? block.text.trim() === ''
      : block.type === 'paragraph' && spanText(block.spans).trim() === '';
  const emptyItem =
    (block.type === 'bulletList' && block.items.some((item) => spanText(item).trim() === '')) ||
    (block.type === 'procedure' && block.steps.some((step) => spanText(step.spans).trim() === ''));
  if (emptyItem) {
    return [{ code: 'list.required', field: block.blockId }];
  }
  return [{ code: empty ? 'block.required' : 'block.tooLong', field: block.blockId }];
};

const seoIssues = (draft: ArticleDraft): readonly ArticleDraftIssue[] => [
  ...(tooLong(draft.seoTitle, SEO_MAX) ? [{ code: 'seoTitle.tooLong', field: 'seoTitle' }] : []),
  ...(tooLong(draft.seoDescription, SEO_MAX) ? [{ code: 'seoDescription.tooLong', field: 'seoDescription' }] : []),
];

/** What keeps the draft from being saved, in the order the form shows it. */
export const articleDraftIssues = (draft: ArticleDraft, pages = false): readonly ArticleDraftIssue[] => [
  ...requiredText('title', draft.title, TITLE_MAX, 'title'),
  ...slugIssues(draft),
  ...(pages ? [] : requiredText('perex', spanText(draft.perex.spans), TEXT_MAX, 'perex')),
  ...seoIssues(draft),
  ...draft.body.flatMap(blockIssues),
];

export interface ArticleVariantState {
  readonly draftSlug?: string | null;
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

const isSelectionOfTenant = (selection: ArticleSelectionState, kind: EditorialKind): boolean =>
  selection.target.kind === 'TENANT' && Option.isSome(articleSlugOfUseKey(selection.useKey, kind));

/** The slug of the article's blog use at the Tenant; the preferred language's when several languages differ. */
export const editorialSelection = (
  selections: readonly ArticleSelectionState[],
  preferredLanguage: string,
  kind: EditorialKind = ARTICLE_KIND,
): Option.Option<ArticleSelectionState> => {
  const candidates = selections.filter((selection) => isSelectionOfTenant(selection, kind));
  return Option.fromNullishOr(candidates.find((selection) => selection.language === preferredLanguage)).pipe(
    Option.orElse(() => Arr.head(candidates)),
  );
};

export const articleSlugOfSelections = (
  selections: readonly ArticleSelectionState[],
  preferredLanguage: string,
  kind: EditorialKind = ARTICLE_KIND,
) =>
  editorialSelection(selections, preferredLanguage, kind).pipe(
    Option.flatMap((selection) => articleSlugOfUseKey(selection.useKey, kind)),
  );

/** The slug the article is addressed by in one language, from that language's variant selection. */
export const articleSlugForVariant = (
  selections: readonly ArticleSelectionState[],
  variantId: string,
  language: string,
  kind: EditorialKind = ARTICLE_KIND,
): Option.Option<string> =>
  Arr.findFirst(
    selections,
    (selection) =>
      selection.variantId === variantId && selection.language === language && isSelectionOfTenant(selection, kind),
  ).pipe(Option.flatMap((selection) => articleSlugOfUseKey(selection.useKey, kind)));

/** The latest of the instants, none for no instant. */
export const latestInstant = (instants: readonly DateTime.Utc[]): Option.Option<DateTime.Utc> =>
  Arr.reduce(instants, Option.none<DateTime.Utc>(), (latest, next) =>
    latest.pipe(Option.match({ onNone: () => next, onSome: (current) => DateTime.max(current, next) }), Option.some),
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

export type ArticleImage = NonNullable<ContentDocument['coverImage']>;
export const ImageFieldSchema = Schema.Literals(['coverImage', 'ogImage']);
export type ImageField = typeof ImageFieldSchema.Type;

export const withArticleImage = (draft: ArticleDraft, field: ImageField, image: ArticleImage | null): ArticleDraft => {
  const { [field]: _previous, ...rest } = draft.extra;
  return {
    ...draft,
    extra: image === null ? rest : { ...rest, [field]: image },
    pendingCover: field === 'coverImage' ? null : draft.pendingCover,
  };
};

// An absent override follows the cover, including after a replacement or removal.
export const sharingImage = ({ extra, pendingCover }: ArticleDraft) =>
  extra.ogImage ?? pendingCover ?? extra.coverImage;

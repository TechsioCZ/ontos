/**
 * What of one published text the storefront may answer (D23 CONTENT_HANDOFF duties). Content states Catalog references
 * without asking Catalog, so the edge withholds every unit that names a Product or Variant the storefront's public
 * visibility does not show:
 * - a block, a comparison table row or column, the attribution, an SEO entry or the publisher is left out whole;
 * - a media placement that names a data block is about that block's Products too, and goes with it;
 * - the title unit (the title, the text's subject, its legal context and every banner) cannot be left out, so a text
 *   whose title unit names a hidden Product is not answered at all.
 * Nothing tells that or how many units were withheld. Product Categories are not decided by any owner here and stay.
 */
import type {
  StorefrontContent,
  StorefrontContentSubject,
} from '@app/commerce-storefront-api-contracts/product-content';
import type {
  PublishedBlock,
  PublishedContent,
  PublishedDependencies,
} from '@app/content-contracts/published-projection';
import type { ProductSubject } from '@app/content-contracts/subject';
import { Option, Predicate, Schema } from 'effect';

const PRODUCT = 'commerce.catalog.product';
const VARIANT = 'commerce.catalog.variant';

/** What the storefront shows, as decided for this request. */
export interface ShownCatalog {
  readonly product: (productId: string) => boolean;
  readonly variant: (variantId: string) => boolean;
}

/** The Catalog Products and Variants a value names anywhere inside it. */
export interface NamedCatalog {
  readonly productIds: ReadonlySet<string>;
  readonly variantIds: ReadonlySet<string>;
}

/** A Catalog Product or Variant reference, wherever in a text it stands: a subject, a link target or a column. */
const isCatalogRecord = Schema.is(
  Schema.Struct({
    resourceId: Schema.toEncoded(Schema.String.pipe(Schema.brand('CatalogRecordId'))),
    resourceType: Schema.Literals([PRODUCT, VARIANT]),
  }),
);
/** A stored subject key, `resourceType|resourceId`, names a Catalog record too. */
const isCatalogSubjectKey = Schema.is(
  Schema.String.check(Schema.isPattern(/^commerce\.catalog\.(?:product|variant)\|[^|]+$/u)),
);

/**
 * The field when its value is present; an absent value states no field at all, which `exactOptionalPropertyTypes`
 * requires of an optional public member.
 */
export const withField = <Base extends object, Key extends string, Value>(
  base: Base,
  key: Key,
  value: Value | undefined,
): Base & Partial<Record<Key, Value>> => (value === undefined ? base : { ...base, [key]: value });

/** A decoded published answer, or any part of one: what Content answers is JSON. */
type ContentValue =
  | boolean
  | null
  | number
  | string
  | undefined
  | readonly ContentValue[]
  | { readonly [member: string]: ContentValue };

/** A Catalog record a text names, by its stored type and id. */
interface CatalogName {
  readonly resourceId: string;
  readonly resourceType: string;
}

const catalogNames = (value: ContentValue): readonly CatalogName[] => {
  if (isCatalogSubjectKey(value)) {
    const [resourceType = '', resourceId = ''] = value.split('|');
    return [{ resourceId, resourceType }];
  }
  const own = isCatalogRecord(value) ? [value] : [];
  return Predicate.isObjectOrArray(value) ? [...own, ...Object.values(value).flatMap(catalogNames)] : own;
};

const idsOf = (names: readonly CatalogName[], type: string): ReadonlySet<string> =>
  new Set(names.flatMap(({ resourceId, resourceType }) => (resourceType === type ? [resourceId] : [])));

/**
 * Every Catalog Product and Variant a part of a text names, at any depth, so no member of any block kind, present or
 * added later, is passed over.
 */
export const namedCatalog = (unit: ContentValue): NamedCatalog => {
  const names = catalogNames(unit);
  return { productIds: idsOf(names, PRODUCT), variantIds: idsOf(names, VARIANT) };
};

const namesOnlyShown = (unit: ContentValue, shown: ShownCatalog): boolean => {
  const { productIds, variantIds } = namedCatalog(unit);
  return [...productIds].every(shown.product) && [...variantIds].every(shown.variant);
};

type LinkedTarget = PublishedDependencies['linkedTargets'][number];

/** A linked use about a Product or Variant the storefront does not show is no dependency it is told of. */
export const shownLinkedTargets = (targets: readonly LinkedTarget[], shown: ShownCatalog): readonly LinkedTarget[] =>
  targets.filter((target) => namesOnlyShown(target, shown));

type Table = Extract<PublishedBlock, { readonly type: 'comparisonTable' }>;
type Reference = Extract<PublishedBlock, { readonly type: 'blockReference' }>;
type PlacedContent = Extract<Reference['content'], { readonly status: 'PUBLISHED' }>;
type NestedBlock = PlacedContent['blocks'][number];

/** A table keeps the rows and columns that name only shown Products; a cell of a withheld column goes with it. */
const withheldTable = (table: Table, shown: ShownCatalog): Option.Option<Table> => {
  const columns = table.columns.filter((column) => namesOnlyShown(column, shown));
  const keys = new Set(columns.map(({ key }) => key));
  const rows = table.rows.flatMap((row) =>
    namesOnlyShown(row, shown)
      ? [{ ...row, cells: Object.fromEntries(Object.entries(row.cells).filter(([key]) => keys.has(key))) }]
      : [],
  );
  if (columns.length === 0 || rows.length === 0 || !namesOnlyShown({ ...table, columns: [], rows: [] }, shown)) {
    return Option.none();
  }
  return Option.some({ ...table, columns, rows });
};

const keptWhenShown = <Block extends ContentValue>(block: Block, shown: ShownCatalog): Option.Option<Block> =>
  namesOnlyShown(block, shown) ? Option.some(block) : Option.none();

/** The media placement's data block, which the placement is about too. */
const dataBlockOf = (block: PublishedBlock): string | undefined =>
  block.type === 'mediaPlacement' ? block.dataBlockId : undefined;

/** The blocks of one list as decided one by one, then without a placement of a withheld data block of the list. */
const keptBlocks = <Block extends PublishedBlock>(
  blocks: readonly Block[],
  decide: (block: Block) => Option.Option<Block>,
): readonly Block[] => {
  const kept = blocks.flatMap((block) => Option.toArray(decide(block)));
  const keptIds = new Set(kept.map(({ blockId }) => blockId));
  const statedIds = new Set(blocks.map(({ blockId }) => blockId));
  return kept.filter((block) => {
    const dataBlockId = dataBlockOf(block);
    return dataBlockId === undefined || !statedIds.has(dataBlockId) || keptIds.has(dataBlockId);
  });
};

const withheldNestedBlock = (block: NestedBlock, shown: ShownCatalog): Option.Option<NestedBlock> =>
  block.type === 'comparisonTable' ? withheldTable(block, shown) : keptWhenShown(block, shown);

/** A placed named block is withheld by its own units; its title is its title unit. */
const withheldReference = (reference: Reference, shown: ShownCatalog): Option.Option<Reference> => {
  const { content } = reference;
  if (content.status !== 'PUBLISHED') {
    return keptWhenShown(reference, shown);
  }
  const { attribution, blocks, ...titleUnit } = content;
  if (!namesOnlyShown({ ...reference, content: titleUnit }, shown)) {
    return Option.none();
  }
  const placed = { ...titleUnit, blocks: keptBlocks(blocks, (block) => withheldNestedBlock(block, shown)) };
  const shownAttribution = attribution !== undefined && namesOnlyShown(attribution, shown) ? attribution : undefined;
  return Option.some({ ...reference, content: withField(placed, 'attribution', shownAttribution) });
};

type Spans = Extract<PublishedBlock, { readonly type: 'paragraph' }>['spans'];

// A link is navigation, not a subject. Keep its label without exposing a hidden Product's reference.
const visibleLinks = (spans: Spans, shown: ShownCatalog): Spans =>
  spans.map((span) => {
    if (
      span.type === 'link' &&
      span.link.target.type === 'product' &&
      !shown.product(span.link.target.productRef.resourceId)
    ) {
      return { text: span.link.text, type: 'text' };
    }
    return span;
  });

const withheldBlock = (block: PublishedBlock, shown: ShownCatalog): Option.Option<PublishedBlock> => {
  if (block.type === 'paragraph') {
    return keptWhenShown({ ...block, spans: visibleLinks(block.spans, shown) }, shown);
  }
  if (block.type === 'bulletList') {
    return keptWhenShown({ ...block, items: block.items.map((item) => visibleLinks(item, shown)) }, shown);
  }
  if (block.type === 'mediaPlacement' && block.caption !== undefined) {
    return keptWhenShown({ ...block, caption: visibleLinks(block.caption, shown) }, shown);
  }
  if (block.type === 'comparisonTable') {
    return withheldTable(block, shown);
  }
  return block.type === 'blockReference' ? withheldReference(block, shown) : keptWhenShown(block, shown);
};

/** A subject as the public selector of its record; nothing else of the stored reference leaves the edge. */
export const publicSubject = (subject: ProductSubject): StorefrontContentSubject => {
  if (subject.resourceType === PRODUCT) {
    return { productId: subject.resourceId };
  }
  return subject.resourceType === VARIANT
    ? { variantId: subject.resourceId }
    : { productCategoryId: subject.resourceId };
};

/** Whether a subject is one the storefront shows; a Product Category is not decided here and is shown. */
export const subjectShown = (subject: ProductSubject | undefined, shown: ShownCatalog): boolean =>
  subject === undefined || namesOnlyShown(subject, shown);

/** Whether a use is about a Variant, whose Product the edge cannot decide from the use alone. */
export const namesVariant = (subject: ProductSubject | undefined): boolean => subject?.resourceType === VARIANT;

const shownSeo = (seo: NonNullable<PublishedContent['seo']>, shown: ShownCatalog) => {
  const entries = { entries: seo.entries.filter((entry) => namesOnlyShown(entry, shown)) };
  return seo.publisher !== undefined && namesOnlyShown(seo.publisher, shown)
    ? { ...entries, publisher: seo.publisher }
    : entries;
};

/**
 * The text as the storefront reads it, or none when its title unit names a Product or Variant the storefront does
 * not show.
 */
export const projectContent = (content: PublishedContent, shown: ShownCatalog): Option.Option<StorefrontContent> => {
  const titleUnit = {
    banners: content.blocks.filter((block) => block.type === 'banner'),
    legal: content.legal,
    subject: content.subject,
    title: content.title,
    titleSubjects: content.titleSubjects,
    use: content.use,
  };
  if (!namesOnlyShown(titleUnit, shown)) {
    return Option.none();
  }
  const { attribution, subject } = content;
  const required = {
    ...(content.coverImage && { coverImage: content.coverImage }),
    ...(content.ogImage && { ogImage: content.ogImage }),
    blocks: keptBlocks(content.blocks, (block) => withheldBlock(block, shown)),
    changePosition: content.changePosition,
    contentId: content.contentRef.resourceId,
    dependencies: {
      ...content.dependencies,
      linkedTargets: shownLinkedTargets(content.dependencies.linkedTargets, shown),
    },
    kind: content.kind,
    language: content.language,
    revisionId: content.revisionRef.resourceId,
    title: content.title,
    useKey: content.use.useKey,
    variantId: content.variantRef.resourceId,
  };
  const shownAttribution = attribution !== undefined && namesOnlyShown(attribution, shown) ? attribution : undefined;
  const withAttribution = withField(required, 'attribution', shownAttribution);
  const withLegal = withField(withAttribution, 'legal', content.legal);
  const withSeo = withField(withLegal, 'seo', content.seo && shownSeo(content.seo, shown));
  const projected: StorefrontContent = withField(
    withSeo,
    'subject',
    subject === undefined ? undefined : publicSubject(subject),
  );
  return Option.some(projected);
};

import { Array as Arr, Effect, Equal } from 'effect';
import {
  ContentManagementDetailRequestSchema,
  ContentManagementDetailResponseSchema,
} from '../../packages/content-contracts/src/apis/content-management-detail.ts';
import {
  ContentManagementListRequestSchema,
  ContentManagementListResponseSchema,
} from '../../packages/content-contracts/src/apis/content-management-list.ts';
import {
  ContentSelectionListRequestSchema,
  ContentSelectionListResponseSchema,
} from '../../packages/content-contracts/src/apis/content-selection-list.ts';
import {
  ContentRevisionPreviewRequestSchema,
  ContentRevisionPreviewResponseSchema,
} from '../../packages/content-contracts/src/apis/content-revision-preview.ts';
import {
  CreateContentPayloadSchema,
  CreateContentResultSchema,
  CreateVariantPayloadSchema,
  CreateVariantResultSchema,
  SaveRevisionPayloadSchema,
  SaveRevisionResultSchema,
  PublishRevisionPayloadSchema,
  PublishRevisionResultSchema,
  ChangeSelectionPayloadSchema,
  ChangeSelectionResultSchema,
} from '../../verticals/content/shared/action-contracts.ts';
import type { Imported } from './import.mts';
import { fail } from './owner.mts';
import type { Owners } from './owner.mts';
import type { SourceProduct } from './source.mts';

const scope = { channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: 'n1-storefront' } as const;
const language = 'cs';
const owner = 'content';
type Document = typeof SaveRevisionPayloadSchema.Encoded.document;
interface Article {
  readonly document: Document;
  readonly internalName: string;
  readonly subject?: ReturnType<Owners['product']>;
  readonly useKey: string;
}
const seoOf = (entries: NonNullable<Document['seo']>['entries']) => (entries.length ? { seo: { entries } } : {});
const unitOf = (unit: string) => (unit.length ? { unit } : {});
const text = (value: string) =>
  (value.replaceAll(/\r\n?/gu, '\n').match(/.{1,5000}/gsu) ?? []).map((part) => ({
    text: part,
    type: 'text' as const,
  }));
type Variant = NonNullable<SourceProduct['variantRecords']>[number];
interface VariantCopy {
  readonly item: Variant;
  readonly subject: ReturnType<Owners['variant']>;
}
const subjectOf = (subject: VariantCopy['subject'] | null) => (subject ? { subject } : {});
const withSpecifications = (row: SourceProduct) =>
  (row.variantRecords ?? []).filter(
    (item) => item.active && ((item.parameters?.length ?? 0) > 0 || item.attributes.length > 0),
  );
/** Product specifications are a published table, not search facets or invented controlled Catalog values. */
export const productCopy = (row: SourceProduct, variants: readonly VariantCopy[] = []): Document => {
  const entries = [];
  if (row.seoTitle !== undefined && row.seoTitle.trim().length > 0) {
    entries.push({ field: 'title' as const, text: row.seoTitle.trim() });
  }
  if (row.seoDescription !== undefined && row.seoDescription.trim().length > 0) {
    entries.push({ field: 'description' as const, text: row.seoDescription.trim() });
  }
  const paragraphs = (row.description ?? '')
    .split(/\n\s*\n/u)
    .map((part) => part.trim())
    .filter(Boolean);
  const parameters = [
    ...(row.parameters ?? []).map((entry) => ({ ...entry, subject: null })),
    ...variants.flatMap(({ item, subject }) => (item.parameters ?? []).map((entry) => ({ ...entry, subject }))),
  ];
  const tables = Arr.chunksOf(parameters, 100).map((part, index) => ({
    blockId: `specifications-${index}`,
    columns: [{ key: 'value' }],
    rows: part.map(({ label, subject, unit, value }, n) => ({
      label,
      rowId: `row-${n}`,
      ...unitOf(unit),
      ...subjectOf(subject),
      cells: { value: text(value) },
    })),
    type: 'comparisonTable' as const,
  }));
  // Use real row subjects: the edge withholds the entire row when the Variant is not visible.
  const attributes = Arr.chunksOf(
    variants.filter(({ item }) => item.attributes.length > 0),
    100,
  ).map((part, index) => ({
    blockId: `attributes-${index}`,
    columns: [{ header: 'Vlastnosti', key: 'attributes' }],
    rows: part.map(({ item, subject }, n) => ({
      cells: { attributes: text(item.attributes) },
      label: item.name,
      rowId: `variant-${n}`,
      subject,
    })),
    type: 'comparisonTable' as const,
  }));
  return {
    blocks: [
      ...paragraphs.map((part, index) => ({
        blockId: `paragraph-${index}`,
        spans: text(part),
        type: 'paragraph' as const,
      })),
      ...tables,
      ...attributes,
    ],
    title: row.name,
    ...seoOf(entries),
  };
};
/** Merchandise orders explicitly positioned products first, then recommendations in source ordinal order. */
export const featured = (rows: readonly SourceProduct[]) =>
  rows
    .filter(
      (row) => (row.featuredPosition !== undefined && row.featuredPosition !== null) || row.isRecommended === true,
    )
    .toSorted((a, b) => (a.featuredPosition ?? Infinity) - (b.featuredPosition ?? Infinity));
const existingContent = (api: Owners) =>
  Effect.gen(function* contentIndex() {
    const existing = new Map<string, string>();
    let afterContentId: string | undefined;
    do {
      const result = yield* api.read(
        owner,
        'content-management-list',
        ContentManagementListRequestSchema,
        afterContentId === undefined ? {} : { afterContentId },
        ContentManagementListResponseSchema,
      );
      for (const row of result.contents) {
        if (row.internalName.startsWith('N1: ')) {
          if (existing.has(row.internalName)) {
            return yield* fail('Ambiguous N1 Content identity.');
          }
          existing.set(row.internalName, row.contentId);
        }
      }
      afterContentId = result.nextAfterContentId;
    } while (afterContentId !== undefined);
    return existing;
  });
const findContent = (api: Owners, existing: ReadonlyMap<string, string>, { internalName, subject, useKey }: Article) =>
  Effect.gen(function* lookUp() {
    const kind = subject ? ('MARKETING_COPY' as const) : ('COLLECTION' as const);

    const subjectKey = subject ? `${subject.resourceType}|${subject.resourceId}` : '';
    const { selections } = yield* api.read(
      owner,
      'content-selection-list',
      ContentSelectionListRequestSchema,
      { language, subjectKey, target: scope, useKey },
      ContentSelectionListResponseSchema,
    );
    const [selected] = selections;
    const known = existing.get(internalName);
    if (selections.length > 1 || (selected && (selected.choice !== 'VARIANT' || selected.contentId !== known))) {
      return yield* fail(`Existing Content selection conflict: ${internalName}.`);
    }
    const detail =
      known === undefined
        ? undefined
        : yield* api.read(
            owner,
            'content-management-detail',
            ContentManagementDetailRequestSchema,
            { contentId: known },
            ContentManagementDetailResponseSchema,
          );
    if (
      detail &&
      (detail.kind !== kind || !Equal.equals(detail.subject, subject) || detail.nextAfterVariantId !== undefined)
    ) {
      return yield* fail(`Content subject conflict: ${internalName}.`);
    }
    return { detail, kind, known, selected };
  });
const openContent = (api: Owners, existing: ReadonlyMap<string, string>, article: Article) =>
  Effect.gen(function* open() {
    const { internalName, subject } = article;
    const { detail, kind, known, selected } = yield* findContent(api, existing, article);
    const contentId =
      known ??
      (yield* api.write(
        owner,
        'create-content',
        CreateContentPayloadSchema,
        subject ? { internalName, kind, subject } : { internalName, kind },
        CreateContentResultSchema,
      ))?.contentId ??
      api.id(`plan:${internalName}`);
    const current = detail?.variants.find((item) => item.language === language && Equal.equals(item.scope, scope));
    if ((selected && selected.variantId !== current?.variantId) || current?.publication.state === 'WITHDRAWN') {
      return yield* fail(`Existing Content variant conflict: ${internalName}.`);
    }
    const variantId =
      current?.variantId ??
      (yield* api.write(
        owner,
        'create-variant',
        CreateVariantPayloadSchema,
        { contentId, language, scope },
        CreateVariantResultSchema,
      ))?.variantId ??
      api.id(`plan:variant:${contentId}`);
    return { contentId, current, selected, variantId };
  });
const publish = (api: Owners, existing: ReadonlyMap<string, string>, article: Article) =>
  Effect.gen(function* publishCopy() {
    const { contentId, current, selected, variantId } = yield* openContent(api, existing, article);
    const { document, internalName, subject, useKey } = article;
    const use = subject ? { subject, useKey } : { useKey };
    const head = current?.headRevisionId;
    const previous =
      head === undefined
        ? undefined
        : (yield* api.read(
            owner,
            'content-revision-preview',
            ContentRevisionPreviewRequestSchema,
            { contentId, revisionId: head, variantId },
            ContentRevisionPreviewResponseSchema,
          )).revision.document;
    if (head !== undefined && current?.publication.publishedRevisionId !== head && !Equal.equals(previous, document)) {
      return yield* fail(`Unpublished Content changes: ${internalName}.`);
    }
    const revisionId =
      head !== undefined && Equal.equals(previous, document)
        ? head
        : ((yield* api.write(
            owner,
            'save-revision',
            SaveRevisionPayloadSchema,
            head === undefined
              ? { contentId, document, variantId }
              : { contentId, document, expectedHeadRevisionId: head, variantId },
            SaveRevisionResultSchema,
          ))?.revisionId ?? api.id(`plan:revision:${contentId}`));
    if (current?.publication.publishedRevisionId !== revisionId) {
      yield* api.write(
        owner,
        'publish-revision',
        PublishRevisionPayloadSchema,
        { contentId, expectedPublicationVersion: current?.publication.version ?? 0, revisionId, variantId },
        PublishRevisionResultSchema,
      );
    }
    if (!selected) {
      yield* api.write(
        owner,
        'change-selection',
        ChangeSelectionPayloadSchema,
        { choice: 'VARIANT', expectedVersion: 0, language, target: scope, use, variantId },
        ChangeSelectionResultSchema,
      );
    }
    return yield* Effect.void;
  });

const hasProductCopy = (row: SourceProduct) =>
  (row.seoTitle?.length ?? 0) > 0 ||
  (row.seoDescription?.length ?? 0) > 0 ||
  (row.parameters?.length ?? 0) > 0 ||
  (row.description?.length ?? 0) > 4000;
export const importContent = (api: Owners, rows: readonly SourceProduct[], imported: ReadonlyMap<string, Imported>) =>
  Effect.gen(function* content() {
    const existing = yield* existingContent(api);
    const blocks = [];
    for (const row of featured(rows)) {
      const id = imported.get(row.id)?.productId;
      if (id === undefined) {
        return yield* fail(`No Catalog product for featured ${row.id}.`);
      }
      blocks.push({
        blockId: `product-${blocks.length}`,
        target: { productRef: api.product(id), type: 'product' as const },
        type: 'collectionItem' as const,
      });
    }
    yield* publish(api, existing, {
      document: { blocks, title: 'Doporučujeme' },
      internalName: 'N1: featured',
      useKey: 'n1-featured',
    });
    for (const row of rows) {
      const internalName = `N1: product ${row.id}`;
      const members = withSpecifications(row);
      if (!existing.has(internalName) && members.length === 0 && !hasProductCopy(row)) {
        continue;
      }
      const productId = imported.get(row.id)?.productId;
      if (productId === undefined) {
        return yield* fail(`No Catalog product for ${row.id}.`);
      }
      const variants: VariantCopy[] = [];
      for (const item of members) {
        const variantId = imported.get(row.id)?.variants.get(`variant:${item.id}`);
        if (variantId === undefined) {
          return yield* fail(`No Catalog variant for ${item.id}.`);
        }
        variants.push({ item, subject: api.ref('commerce.catalog', 'commerce.catalog.variant', variantId) });
      }
      yield* publish(api, existing, {
        document: productCopy(row, variants),
        internalName,
        subject: api.product(productId),
        useKey: 'n1-product',
      });
    }
    return yield* Effect.void;
  });

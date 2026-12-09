import type { ContentDocument } from '@app/content-contracts/document';
import type { ContentLink, ContentLinkTarget, Spans } from '@app/content-contracts/document/inline';
import {
  attributionSubjects,
  blockSubjects,
  blockSubjectsIn,
  documentTitleSubjects,
  tableColumnSubjects,
  tableRowSubjects,
} from '@app/content-contracts/document/subjects';
import { blockTargets, sourceTargets } from '@app/content-contracts/document/traversal';
import { hostOfExternalUrl } from '@app/content-contracts/external-url';
import type { ExternalHost } from '@app/content-contracts/external-url';
import { HostKeySchema } from '@app/content-contracts/published-projection';
import type { PublishedDependencies, PublishedLinkTarget } from '@app/content-contracts/published-projection';
import type { UnresolvedReason } from '@app/content-contracts/resolution';
import { SubjectKeySchema } from '@app/content-contracts/subject';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { Match, Option, Record } from 'effect';
import { Hex } from 'effect/encoding';

import { referencedBlockVariantIds } from './wording.ts';

type Block = ContentDocument['blocks'][number];
type BlockOf<Type extends Block['type']> = Extract<Block, { readonly type: Type }>;
type Source = Extract<NonNullable<ContentDocument['attribution']>['sources'], readonly unknown[]>[number];

/** What this read found out about the places a text points at. */
export interface LinkJudgements {
  /** The hosts the Tenant allows now, by their exact name. */
  readonly allowedHosts: ReadonlySet<string>;
  /** Why the linked Content cannot be read in this context now; none when it can. */
  readonly unusableContentLink: (contentId: string, useKey: string) => Option.Option<UnresolvedReason>;
}

/** A placed named block variant as it stands now: its Current revision, or why it has none. */
export type PlacedBlockVariant =
  | {
      readonly contentId: string;
      readonly document: ContentDocument;
      readonly revisionId: string;
      readonly state: 'PUBLISHED';
    }
  | { readonly contentId: string; readonly reason: 'NOT_PUBLISHED' | 'WITHDRAWN'; readonly state: 'UNAVAILABLE' };

/** A placed named block variant that publishes nothing now, with the reason the read gives. */
export const unpublishedBlock = (contentId: string, state: 'NEVER_PUBLISHED' | 'WITHDRAWN'): PlacedBlockVariant => ({
  contentId,
  reason: state === 'WITHDRAWN' ? 'WITHDRAWN' : 'NOT_PUBLISHED',
  state: 'UNAVAILABLE',
});

interface Projection {
  readonly judgements: LinkJudgements;
  /** By block variant id. */
  readonly placed: ReadonlyMap<string, PlacedBlockVariant>;
  readonly tenantId: string;
}

/** `base` with the member added only when the stored revision states it. */
const stating = <Base extends object, Key extends string, Value, Projected>(
  base: Base,
  key: Key,
  value: Value | undefined,
  project: (stated: Value) => Projected,
): Base & Partial<Record<Key, Projected>> => (value === undefined ? base : { ...base, [key]: project(value) });

const unverified = 'NOT_VERIFIED_BY_CONTENT' as const;

/** Content never calls Catalog, and a refused link carries neither its address nor what it pointed at. */
const judgedTarget = ({ allowedHosts, unusableContentLink }: LinkJudgements) =>
  Match.type<ContentLinkTarget>().pipe(
    Match.discriminatorsExhaustive('type')({
      content: ({ contentRef, useKey }): PublishedLinkTarget =>
        Option.match(unusableContentLink(contentRef.resourceId, useKey), {
          onNone: () => ({ contentRef, type: 'content', usable: true, useKey }),
          onSome: (reason) => ({ reason, type: 'content', usable: false }),
        }),
      external: ({ url }): PublishedLinkTarget =>
        allowedHosts.has(hostOfExternalUrl(url))
          ? { type: 'external', url, usable: true }
          : { type: 'external', usable: false },
      product: ({ productRef }): PublishedLinkTarget => ({ productRef, type: 'product', verification: unverified }),
      productCategory: ({ productCategoryRef }): PublishedLinkTarget => ({
        productCategoryRef,
        type: 'productCategory',
        verification: unverified,
      }),
      variant: ({ variantRef }): PublishedLinkTarget => ({ type: 'variant', variantRef, verification: unverified }),
    }),
  );

/** Every position of a link in a document, each judged the same way. */
const judging = (judgements: LinkJudgements) => {
  const target = judgedTarget(judgements);
  const link = ({ target: stored, text }: ContentLink) => ({ target: target(stored), text });
  const spans = (stored: Spans) =>
    stored.map((span) => (span.type === 'text' ? span : { link: link(span.link), type: span.type }));
  const source = ({ link: stored, text }: Source) => stating({ text }, 'link', stored, link);
  const attribution = (stored: NonNullable<ContentDocument['attribution']>) => {
    const { sources, subjects: _subjects, ...provenance } = stored;
    return stating({ ...provenance, subjects: attributionSubjects(stored) }, 'sources', sources, (stated) =>
      stated.map(source),
    );
  };

  /** The blocks a named block can hold. */
  const general = {
    bulletList: (block: BlockOf<'bulletList'>) => ({
      ...block,
      items: block.items.map(spans),
      subjects: blockSubjects(block),
    }),
    comparisonTable: (block: BlockOf<'comparisonTable'>) => {
      const { caption, columns, rows, ...table } = block;
      return stating(
        {
          ...table,
          columns: columns.map((column) => ({ ...column, subjects: tableColumnSubjects(column, rows) })),
          rows: rows.map((row) => ({ ...row, cells: Record.map(spans)(row.cells), subjects: tableRowSubjects(row) })),
          subjects: blockSubjects(block),
        },
        'caption',
        caption,
        spans,
      );
    },
    heading: (block: BlockOf<'heading'>) => ({ ...block, subjects: blockSubjects(block) }),
    paragraph: (block: BlockOf<'paragraph'>) => ({
      ...block,
      spans: spans(block.spans),
      subjects: blockSubjects(block),
    }),
    procedure: (block: BlockOf<'procedure'>) => ({
      ...block,
      steps: block.steps.map((step) => ({ spans: spans(step.spans) })),
      subjects: blockSubjects(block),
    }),
    questionAnswer: (block: BlockOf<'questionAnswer'>) => ({
      ...block,
      answer: spans(block.answer),
      subjects: blockSubjects(block),
    }),
    testResult: (block: BlockOf<'testResult'>) => {
      const { findings, source: stated, ...result } = block;
      return stating(
        { ...result, findings: spans(findings), subjects: blockSubjects(block) },
        'source',
        stated,
        source,
      );
    },
  };

  /** A placement is read among the blocks of its revision: the data it shows can be another block of it. */
  const mediaPlacement = (blocks: readonly Block[]) => {
    const subjectsOf = blockSubjectsIn(blocks);
    return (block: BlockOf<'mediaPlacement'>) => {
      const { caption, summary, transcript, ...placement } = block;
      const captioned = stating({ ...placement, subjects: subjectsOf(block) }, 'caption', caption, spans);
      return stating(stating(captioned, 'summary', summary, spans), 'transcript', transcript, spans);
    };
  };

  /** The blocks only a page of their own kind holds. */
  const own = {
    banner: (block: BlockOf<'banner'>) => {
      const { link: stored, text, ...banner } = block;
      const linked = stating({ ...banner, subjects: blockSubjects(block) }, 'link', stored, link);
      return stating(linked, 'text', text, spans);
    },
    collectionItem: (block: BlockOf<'collectionItem'>) => {
      const { target: stored, text, ...item } = block;
      return stating({ ...item, subjects: blockSubjects(block), target: target(stored) }, 'text', text, spans);
    },
    marketing: (block: BlockOf<'marketing'>) => {
      const { sellingArgument, topicalText, ...marketing } = block;
      const argued = stating(
        { ...marketing, subjects: blockSubjects(block) },
        'sellingArgument',
        sellingArgument,
        spans,
      );
      return stating(argued, 'topicalText', topicalText, spans);
    },
  };

  return { attribution, general, mediaPlacement, own };
};

type Judge = ReturnType<typeof judging>;

/** A reference to a record of this module in the read's own Tenant. */
export const contentReference = <Type extends string>(resourceType: Type, resourceId: string, tenantId: string) => ({
  moduleId: 'commerce.content' as const,
  resourceId,
  resourceType,
  tenantId,
});

const noBlock = () => null;

/** A block of a named block; null for one a named block cannot hold. */
const namedBlockPart = ({ general, mediaPlacement }: Judge, blocks: readonly Block[]) =>
  Match.type<Block>().pipe(
    Match.discriminatorsExhaustive('type')({
      ...general,
      banner: noBlock,
      blockReference: noBlock,
      collectionItem: noBlock,
      marketing: noBlock,
      mediaPlacement: mediaPlacement(blocks),
    }),
  );

/** What the slot of a placed block holds; null when the block holds what a named block cannot. */
const slotContent = (variant: PlacedBlockVariant, judge: Judge, tenantId: string) => {
  if (variant.state === 'UNAVAILABLE') {
    return { reason: variant.reason, status: 'UNAVAILABLE' as const };
  }
  const { attribution, blocks, title } = variant.document;
  const project = namedBlockPart(judge, blocks);
  const parts = blocks.flatMap((block) => {
    const part = project(block);
    return part === null ? [] : [part];
  });
  if (parts.length !== blocks.length) {
    return null;
  }
  const published = {
    blocks: parts,
    revisionRef: contentReference('commerce.content.content-revision', variant.revisionId, tenantId),
    status: 'PUBLISHED' as const,
    title,
    titleSubjects: documentTitleSubjects(variant.document),
  };
  return stating(published, 'attribution', attribution, judge.attribution);
};

/** The placed block in its slot; null when it is not known or cannot be shown whole. */
const slotOf = ({ placed, tenantId }: Projection, judge: Judge, block: BlockOf<'blockReference'>) => {
  const variant = placed.get(block.blockVariantRef.resourceId);
  if (variant === undefined) {
    return null;
  }
  const content = slotContent(variant, judge, tenantId);
  return content === null
    ? null
    : {
        ...block,
        content,
        contentRef: contentReference('commerce.content.content', variant.contentId, tenantId),
        subjects: blockSubjects(block),
      };
};

const pageBlock = (projection: Projection, judge: Judge, blocks: readonly Block[]) =>
  Match.type<Block>().pipe(
    Match.discriminatorsExhaustive('type')({
      ...judge.general,
      ...judge.own,
      blockReference: (block: BlockOf<'blockReference'>) => slotOf(projection, judge, block),
      mediaPlacement: judge.mediaPlacement(blocks),
    }),
  );

const publicSeo = ({ entries: stored, publisher }: NonNullable<ContentDocument['seo']>) =>
  stating(
    { entries: stored.map((entry) => ({ ...entry, subjects: entry.subjects ?? [] })) },
    'publisher',
    publisher,
    (stated) => ({ ...stated, subjects: stated.subjects ?? [] }),
  );

/**
 * The words of one published revision as a public reader receives them: every unit with the products it is about,
 * every link judged now, and every placed block in its slot. It has no editorial member to leak. None when a placed
 * block is missing or unreadable, so no partial text is ever answered.
 */
export const publicDocument = (document: ContentDocument, projection: Projection) => {
  const { attribution, blocks, legal, seo, title } = document;
  const judge = judging(projection.judgements);
  const project = pageBlock(projection, judge, blocks);
  return Option.all(blocks.map((block) => Option.fromNullOr(project(block)))).pipe(
    Option.map((published) => {
      // Every Catalog reference of the answer, the subjects as much as the links, is the stored one only.
      const titleSubjects = documentTitleSubjects(document);
      const text = { blocks: published, catalogVerification: unverified, title, titleSubjects };
      const attributed = stating(text, 'attribution', attribution, judge.attribution);
      const legally = stating(attributed, 'legal', legal, (stated) => stated);
      return stating(legally, 'seo', seo, publicSeo);
    }),
  );
};

const documentTargets = ({ attribution, blocks }: ContentDocument): readonly ContentLinkTarget[] => [
  ...blocks.flatMap(blockTargets),
  ...(attribution?.sources ?? []).flatMap(sourceTargets),
];

const uniqueBy = <Value>(values: readonly Value[], keyOf: (value: Value) => string): readonly Value[] => [
  ...new Map(values.map((value) => [keyOf(value), value])).values(),
];

/** The linked Contents and external hosts of the documents, each once, in the order they are first named. */
export const referencedTargets = (documents: readonly ContentDocument[]) => {
  const targets = documents.flatMap(documentTargets);
  return {
    contentLinks: uniqueBy(
      targets.flatMap((target) =>
        target.type === 'content' ? [{ contentId: target.contentRef.resourceId, useKey: target.useKey }] : [],
      ),
      ({ contentId, useKey }) => `${contentId}|${useKey}`,
    ),
    hosts: uniqueBy(
      targets.flatMap((target): readonly ExternalHost[] =>
        target.type === 'external' ? [hostOfExternalUrl(target.url)] : [],
      ),
      (host) => host,
    ),
  };
};

/** How a dependency and a change feed entry name a host without stating it. */
export const hostKeyOf = (host: string) => HostKeySchema.make(Hex.encode(sha256(utf8ToBytes(host))));

/**
 * What the public text of a page depends on: a change naming any of it makes a held copy stale. `documents` are the
 * readable revisions of its placed blocks; a placed block is listed also while it publishes nothing.
 */
export const publishedDependencies = (
  page: ContentDocument,
  documents: readonly ContentDocument[],
): PublishedDependencies => {
  const all = [page, ...documents];
  const blocks = all.flatMap(({ blocks: stored }) => stored);
  const { contentLinks, hosts } = referencedTargets(all);
  return {
    assetRefs: uniqueBy(
      blocks.flatMap((block) => (block.type === 'mediaPlacement' ? [block.assetRef] : [])),
      ({ resourceId }) => resourceId,
    ),
    blockVariantIds: referencedBlockVariantIds(page),
    hostKeys: hosts.map(hostKeyOf),
    // A link names a use without a subject, so its determination has the empty subject key.
    linkedTargets: contentLinks.map(({ contentId, useKey }) => ({
      contentId,
      subjectKey: SubjectKeySchema.make(''),
      useKey,
    })),
  };
};

import type { ContentDocument } from '@app/content-contracts/document';
import type { ReadHandlerUnavailable } from '@app/core-runtime';
import { Effect, Option } from 'effect';
import type { Schema } from 'effect';

import type { PlacedBlockVariant } from '../domain/public-projection.ts';
import { storedDocument } from '../domain/stored-document.ts';
import { referencedBlockVariantIds } from '../domain/wording.ts';
import type { PublishedContentQueries } from '../services/published-content-query.service.ts';
import { publicReadRefused } from './public-read.ts';
import { answerableOrUnavailable, contentReadUnavailable } from './read-failures.ts';

/**
 * The most one answer is built from and the most it sends, far above any text a person reads. The published read counts
 * the stored text, a block once per place, before it loads the placed blocks, and then what it would send, which can
 * state much more than is stored: an image of data restates every product of that data. A set page counts the stored
 * text it loads, each once, and again what its entries answer.
 */
export const PUBLISHED_ANSWER_MAX_BYTES = 4 * 1024 * 1024;

/** The publication stands and no part of it is answered. */
export const publishedContentTooLarge = () =>
  publicReadRefused('published_content_too_large', 422, 'The published text is too large to answer');

/** The document of a stored revision, or the read stays unavailable: no partial or empty text stands in. */
const readableDocument = (
  formatVersion: number,
  document: Schema.Json,
): Effect.Effect<ContentDocument, ReadHandlerUnavailable> =>
  Option.match(storedDocument(formatVersion, document), {
    onNone: () => Effect.fail(contentReadUnavailable()),
    onSome: (read) => Effect.succeed(read),
  });

/** The documents of the named revisions by revision id, all read together. */
export const documentsByRevision = Effect.fnUntraced(function* documentsByRevision(
  services: Pick<PublishedContentQueries, 'documents'>,
  revisionIds: readonly string[],
) {
  if (revisionIds.length === 0) {
    return new Map<string, ContentDocument>();
  }
  const rows = yield* answerableOrUnavailable(services.documents(revisionIds));
  const documents = yield* Effect.forEach(
    rows,
    ({ document, formatVersion, revisionId }) =>
      readableDocument(formatVersion, document).pipe(Effect.map((read) => [revisionId, read] as const)),
    { concurrency: 1 },
  );
  return new Map(documents);
});

/**
 * The page's document and, for each block it places, what that block publishes now. All blocks are read together, so
 * the number of statements does not grow with the number of places.
 */
export const readPublishedDocuments = Effect.fnUntraced(function* readDocuments(
  page: { readonly bytes: number; readonly document: Schema.Json; readonly formatVersion: number },
  services: Pick<PublishedContentQueries, 'blockVariants' | 'documents'>,
) {
  const document = yield* readableDocument(page.formatVersion, page.document);
  const placedIds = referencedBlockVariantIds(document);
  const variants = placedIds.length === 0 ? [] : yield* answerableOrUnavailable(services.blockVariants(placedIds));
  const bytesOf = new Map(
    variants.map(({ bytes, publication, variantId }) => [variantId, publication.state === 'PUBLISHED' ? bytes : 0]),
  );
  let stated = page.bytes;
  for (const block of document.blocks) {
    if (block.type === 'blockReference') {
      stated += bytesOf.get(block.blockVariantRef.resourceId) ?? 0;
    }
  }
  if (stated > PUBLISHED_ANSWER_MAX_BYTES) {
    return yield* publishedContentTooLarge();
  }
  const texts = yield* documentsByRevision(
    services,
    variants.flatMap(({ publication }) => (publication.state === 'PUBLISHED' ? [publication.revisionId] : [])),
  );
  const placed = new Map<string, PlacedBlockVariant>();
  for (const { contentId, publication, variantId } of variants) {
    if (publication.state !== 'PUBLISHED') {
      const reason = publication.state === 'WITHDRAWN' ? 'WITHDRAWN' : 'NOT_PUBLISHED';
      placed.set(variantId, { contentId, reason, state: 'UNAVAILABLE' });
      continue;
    }
    const { revisionId } = publication;
    const text = texts.get(revisionId);
    if (text === undefined) {
      return yield* contentReadUnavailable();
    }
    placed.set(variantId, { contentId, document: text, revisionId, state: 'PUBLISHED' });
  }
  return { blockDocuments: [...texts.values()], document, placed };
});

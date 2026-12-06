import type { ContentDocument } from '@app/content-contracts/document';
import { Option } from 'effect';

import { answeredBytes } from './answer-budget.ts';
import { publicDocument, publishedDependencies, referencedTargets } from './public-projection.ts';
import type { LinkJudgements, PlacedBlockVariant } from './public-projection.ts';

/**
 * The most one answer is built from and the most it sends, far above any text a person reads. The published read counts
 * the stored text, a block once per place, before it loads the placed blocks, and then what it would send, which can
 * state much more than is stored: an image of data restates every product of that data. A set page counts the stored
 * text it loads, each once, and again what its entries answer. Publishing refuses a revision the read could not answer.
 */
export const PUBLISHED_ANSWER_MAX_BYTES = 4 * 1024 * 1024;

/**
 * What the answer states around the text: the references of the Content, revision and variant, the language, the use,
 * the matched target, the outcome, the position, the kind, the scope and the subject. Far above what they take, so
 * a revision that fits here also fits once the read adds them.
 */
export const PUBLISHED_ANSWER_ENVELOPE_BYTES = 4096;

/**
 * The bytes the text of a revision takes in the published answer at its widest: every link and every external host
 * counted as usable, because the read refuses a link only by taking its address away, and every placed named block
 * as it is published now. The read answers a smaller text for a context that finds less usable. None when the text
 * has no projection, which the read answers as unavailable, not as too large.
 */
export const worstPublishedTextBytes = (
  document: ContentDocument,
  placed: ReadonlyMap<string, PlacedBlockVariant>,
  tenantId: string,
): Option.Option<number> => {
  const blockDocuments = [...placed.values()].flatMap((variant) =>
    variant.state === 'PUBLISHED' ? [variant.document] : [],
  );
  const judgements: LinkJudgements = {
    allowedHosts: new Set(referencedTargets([document, ...blockDocuments]).hosts),
    unusableContentLink: () => Option.none(),
  };
  return Option.map(publicDocument(document, { judgements, placed, tenantId }), (text) =>
    answeredBytes({ ...text, dependencies: publishedDependencies(document, blockDocuments) }),
  );
};

/** Whether the published read could answer this revision's text within `maxBytes`, with the answer around it. */
export const publishedTextFits = (
  document: ContentDocument,
  placed: ReadonlyMap<string, PlacedBlockVariant>,
  tenantId: string,
  maxBytes: number,
): boolean =>
  Option.match(worstPublishedTextBytes(document, placed, tenantId), {
    onNone: () => true,
    onSome: (bytes) => bytes + PUBLISHED_ANSWER_ENVELOPE_BYTES <= maxBytes,
  });

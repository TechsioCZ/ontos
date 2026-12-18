import type { PublishedContentResponse } from '@app/content-contracts/published-content';
import { Match, Option, Predicate } from 'effect';
import type { DateTime } from 'effect';

import type { LanguageTag } from '../../domain/identifiers.ts';
import type { OfferTextOutcome } from '../../ports/offer-text.ts';
import { translatePublishedContent } from './published-content.ts';

/*
 * The approved feed description of one Variant (#1730, D23): Content's published Read of the use kept for product feeds,
 * with the Variant as its subject, in the Storefront context of the application. Publishing under that use is the
 * application's approval of the wording. Only a text that is wholly headings, paragraphs and bullet lists is taken, and
 * whole: a text with anything else cannot be written into a feed without changing what it says, so none of it is used.
 * No link address is ever carried, only the words of a link.
 */

/** The use a Tenant publishes a Variant's feed description under. */
export const FEED_TEXT_USE_KEY = 'product-feed-description';

type Published = Extract<PublishedContentResponse, { readonly outcome: 'PUBLISHED' }>;
type Block = Published['blocks'][number];
type Spans = Extract<Block, { readonly type: 'paragraph' }>['spans'];

const lineOf = (spans: Spans): string =>
  spans.map((span) => (span.type === 'link' ? span.link.text : span.text)).join('');

/** The lines of one block, or none for a kind of block whose meaning plain lines do not keep. */
const linesOf = (block: Block) =>
  Match.value(block).pipe(
    Match.when({ type: 'heading' }, ({ text }) => Option.some([text])),
    Match.when({ type: 'paragraph' }, ({ spans }) => Option.some([lineOf(spans)])),
    Match.when({ type: 'bulletList' }, ({ items }) => Option.some(items.map(lineOf))),
    Match.orElse(() => Option.none<string[]>()),
  );

const plainTextOf = (blocks: readonly Block[]): Option.Option<string> =>
  Option.all(blocks.map(linesOf)).pipe(
    Option.map((lines) => lines.flat().join('\n').trim()),
    Option.filter((text) => text !== ''),
  );

export interface OfferTextRead {
  readonly language: LanguageTag;
  readonly now: DateTime.Utc;
  readonly response: PublishedContentResponse;
  /** The subject the use was asked for. */
  readonly variantId: string;
}

export const translateOfferText = ({ language, now, response, variantId }: OfferTextRead): OfferTextOutcome => {
  const use = translatePublishedContent({ expectedContent: false, now, response, scope: 'STOREFRONT' });
  // Only a published answer is usable; every other one is Content's own statement, handed on as it is.
  if (!Predicate.isTagged(use, 'Usable')) {
    return use;
  }
  if (response.outcome !== 'PUBLISHED') {
    return { _tag: 'Unverifiable', reason: 'OWNER_CONFLICT' };
  }
  if (response.language !== language || response.use.subject?.resourceId !== variantId) {
    return {
      _tag: 'Unverifiable',
      detail: 'Content answered for another language or subject than asked',
      reason: 'OWNER_CONFLICT',
    };
  }
  return Option.match(plainTextOf(response.blocks), {
    onNone: (): OfferTextOutcome => ({ _tag: 'Absent', evidence: use.evidence, reason: 'NOT_ELIGIBLE' }),
    onSome: (text): OfferTextOutcome => ({ _tag: 'Usable', evidence: use.evidence, value: { text } }),
  });
};

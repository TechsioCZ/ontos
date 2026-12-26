import type { PublishedContentRequest, PublishedContentResponse } from '@app/content-contracts/published-content';
import { targetOfContext } from '@app/content-contracts/scope';
import { Equal, Match, Option, Predicate } from 'effect';
import type { DateTime } from 'effect';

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
  readonly now: DateTime.Utc;
  readonly request: PublishedContentRequest;
  readonly response: PublishedContentResponse;
}

// The selection must match the Storefront exactly. Its author may have written the text for a wider scope.
const matchesRequest = ({ context, language, use }: PublishedContentRequest, response: Published) => {
  const { matchedTarget, scope } = response;
  const tenantId = use.subject?.tenantId;
  return (
    Equal.equals(matchedTarget, targetOfContext(context)) &&
    (scope.kind === 'TENANT' || scope.channel === context.channel) &&
    (scope.kind !== 'STOREFRONT' || scope.storefrontAppId === context.storefrontAppId) &&
    response.language === language &&
    Equal.equals(response.use, use) &&
    Equal.equals(response.subject, use.subject) &&
    response.contentRef.tenantId === tenantId &&
    response.variantRef.tenantId === tenantId &&
    response.revisionRef.tenantId === tenantId
  );
};

export const translateOfferText = ({ now, request, response }: OfferTextRead): OfferTextOutcome => {
  const use = translatePublishedContent({ expectedContent: false, now, response, scope: 'STOREFRONT' });
  // Only a published answer is usable; every other one is Content's own statement, handed on as it is.
  if (!Predicate.isTagged(use, 'Usable')) {
    return use;
  }
  if (response.outcome !== 'PUBLISHED' || !matchesRequest(request, response)) {
    return {
      _tag: 'Unverifiable',
      detail: 'Content answered for another publication, language, use or subject than asked',
      reason: 'OWNER_CONFLICT',
    };
  }
  return Option.match(plainTextOf(response.blocks), {
    onNone: (): OfferTextOutcome => ({ _tag: 'Absent', evidence: use.evidence, reason: 'NOT_ELIGIBLE' }),
    onSome: (text): OfferTextOutcome => ({ _tag: 'Usable', evidence: use.evidence, value: { text } }),
  });
};

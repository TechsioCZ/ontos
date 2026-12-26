import type { PublishedContentRequest, PublishedContentResponse } from '@app/content-contracts/published-content';
import { targetOfContext } from '@app/content-contracts/scope';
import { Equal, Match, Option, Predicate } from 'effect';
import type { DateTime } from 'effect';

import type { OfferTextOutcome } from '../../ports/offer-text.ts';
import { translatePublishedContent } from './published-content.ts';

/*
 * D27 uses the published description selected for this standalone Variant, Storefront, use and language.
 * The product owner, Catalog and D27 still need to decide whether publication approves this wording (#2368).
 * Only headings, paragraphs and bullet lists are supported. Any other block rules out the whole text.
 * Links contribute their words only.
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

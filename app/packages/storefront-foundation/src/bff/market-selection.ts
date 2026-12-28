import '../d24/server-only.ts';
import { StorefrontMarketSelectionSchema } from '@app/storefront-url-contracts';
import type {
  StorefrontMarketChoices,
  StorefrontMarketContext,
  StorefrontMarketSelection,
  StorefrontRequestContext,
} from '@app/storefront-url-contracts';
import { Effect, Option, Redacted, Schema } from 'effect';

import type { StorefrontDeploymentProfile } from '../host/profile.ts';
import { withOptional } from '../optional-key.ts';
import { readMarketAnswer } from '../resolution/market-facts.ts';
import { OwnerConfigurationError } from '../resolution/owner-configuration-error.ts';
import type { OwnerRefusal } from '../resolution/owner-answer.ts';
import { readCookie } from './cookies.ts';

/** What the Market of a request came to; no case is a default taken from a host or a language. */
export type MarketDecision =
  | { readonly market: StorefrontMarketContext; readonly outcome: 'RESOLVED' }
  | { readonly choices: StorefrontMarketChoices; readonly outcome: 'SELECTION_REQUIRED' }
  | { readonly outcome: 'REFUSED'; readonly refusal: OwnerRefusal };

const decodeSelection = Schema.decodeUnknownOption(StorefrontMarketSelectionSchema);

/**
 * The Market a visitor chose, with both ids or not at all. A half selection is no selection: it is not completed from
 * the deployment, the host or the language, and the owner is not asked about it.
 */
export const visitorSelection = (stated: { readonly marketId?: unknown; readonly sellingLegalEntityId?: unknown }) =>
  Option.getOrUndefined(decodeSelection(stated));

/** The cookie in which the browser holds the Market its visitor chose: `<marketId>:<sellingLegalEntityId>`, both or none. */
export const MARKET_SELECTION_COOKIE = 'ontos-market';

/** The one text a Market is held in, `<marketId>:<sellingLegalEntityId>`: the choice form submits it and the cookie keeps it. */
export const marketCookieValue = ({ marketId, sellingLegalEntityId }: StorefrontMarketSelection): string =>
  `${marketId}:${sellingLegalEntityId}`;

/** The Market a text of that form names; none unless it names both ids. */
export const selectionOfValue = (value: string): StorefrontMarketSelection | undefined => {
  const separator = value.lastIndexOf(':');
  return separator < 1
    ? undefined
    : visitorSelection({ marketId: value.slice(0, separator), sellingLegalEntityId: value.slice(separator + 1) });
};

const CONTROL_CHARACTER = /\p{Cc}/u;

/** The text a cookie value stands for: the backend writes it percent-encoded. None for a broken or a control escape. */
const decodedOf = (value: string): string | undefined =>
  Option.liftThrowable(decodeURIComponent)(value).pipe(
    Option.filter((text) => !CONTROL_CHARACTER.test(text)),
    Option.getOrUndefined,
  );

/**
 * The Market the request's own cookie holds, if it holds exactly one that names both ids; anything else (absent, sent
 * twice, not two ids) is no selection. It is the visitor's claim only: the Market owner decides whether it may be used,
 * and a selection never changes which address or canonical a request resolves to.
 */
export const selectionOfCookie = (header: string | null): StorefrontMarketSelection | undefined => {
  const read = readCookie(header, MARKET_SELECTION_COOKIE);
  const value = read.outcome === 'PRESENT' ? read.value.pipe(Redacted.value, decodedOf) : undefined;
  return value === undefined ? undefined : selectionOfValue(value);
};

/** What the deployment itself states as its Market: both ids, or none. */
export const configuredSelection = (profile: StorefrontDeploymentProfile): StorefrontMarketSelection | undefined =>
  profile.d24.marketId === undefined || profile.d24.sellingLegalEntityId === undefined
    ? undefined
    : { marketId: profile.d24.marketId, sellingLegalEntityId: profile.d24.sellingLegalEntityId };

/**
 * Asks the owner for the Market of a request. The selection is the visitor's explicit one, else the deployment's own
 * stated one; with neither the owner is asked with none and may answer that a choice is needed. The owner always decides
 * whether a selection may be used: no choice is made here. A selection of the visitor that the owner does not offer is no
 * selection (`readMarketAnswer`), so the visitor is offered the choice again; the deployment's own that it does not offer
 * is a configuration the owner and the deployment disagree on, and is no page.
 */
export const decideMarket = Effect.fn('StorefrontBff.decideMarket')(function* decide(
  profile: StorefrontDeploymentProfile,
  context: StorefrontRequestContext,
  visitor?: StorefrontMarketSelection,
) {
  const answer = yield* readMarketAnswer(context, visitor, configuredSelection(profile));
  if (answer.outcome === 'INVALID_SELECTION') {
    return yield* new OwnerConfigurationError({
      ...withOptional(withOptional({}, 'correlationId', answer.correlationId), 'ownerCode', answer.ownerCode),
      reason: 'The Market the deployment states is not one the owner offers',
    });
  }
  if (answer.outcome !== 'DISCLOSED') {
    return { outcome: 'REFUSED', refusal: answer } satisfies MarketDecision;
  }
  return answer.facts.status === 'RESOLVED'
    ? ({ market: answer.facts.market, outcome: 'RESOLVED' } satisfies MarketDecision)
    : ({ choices: answer.facts.choices, outcome: 'SELECTION_REQUIRED' } satisfies MarketDecision);
});

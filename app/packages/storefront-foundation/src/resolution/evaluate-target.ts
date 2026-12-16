import type {
  CanonicalAddress,
  StorefrontMarketContext,
  StorefrontMarketSelection,
  StorefrontRequestContext,
} from '@app/storefront-url-contracts';
import { Effect, Option } from 'effect';

import { decodeVariantParameter } from '../address/deep-link.ts';
import { canonicalUrlOn } from '../address/public-url.ts';
import type { ParsedQuery } from '../address/normalize.ts';
import type { StorefrontDeploymentProfile } from '../host/profile.ts';
import { withOptional } from '../optional-key.ts';
import { refusalResolution, stopOnFailure } from '../routing/owner-outcomes.ts';
import { resolveRouteTarget } from '../routing/resolve-route-target.ts';
import type { ProductNavigation, SafeTargetResolution } from '../routing/target-resolution.ts';
import type { CategoryFacts } from './category-facts.ts';
import type { ContentFacts } from './content-facts.ts';
import type { DisclosureGate } from './disclosure-gate.ts';
import { readMarketAnswer } from './market-facts.ts';
import type { MarketFacts } from './market-facts.ts';
import type { ProductFacts } from './product-facts.ts';
import { refusalOfTarget } from './url-refusal.ts';
import type { UrlRefusal } from './url-refusal.ts';
import type { PublicUrlRequest } from './url-resolution.ts';

export type TargetOwners = CategoryFacts | ContentFacts | DisclosureGate | MarketFacts | ProductFacts;

/** What the deployment itself states as its Market: both ids, or none. */
const configuredSelection = ({ d24 }: StorefrontDeploymentProfile): StorefrontMarketSelection | undefined =>
  d24.marketId === undefined || d24.sellingLegalEntityId === undefined
    ? undefined
    : { marketId: d24.marketId, sellingLegalEntityId: d24.sellingLegalEntityId };

/**
 * The Market the owner resolves for a context: the visitor's explicit selection, else the deployment's stated one, else
 * none, so the owner may ask for a choice. Nothing is picked here, and no host or language selects a Market. The answer
 * is about the visitor and the context, never about a target, so it is asked before any address is read: that is what
 * keeps a stored address and an absent one apart from no one while a choice is required or the owner is down. A selection
 * the owner does not offer is no selection (`readMarketAnswer`); the deployment's own Market that it does not offer is the
 * deployment's configuration, and no visitor can mend it.
 */
export const readMarket = Effect.fn('StorefrontUrlResolution.readMarket')(function* readMarket(
  profile: StorefrontDeploymentProfile,
  context: StorefrontRequestContext,
  visitor: StorefrontMarketSelection | undefined,
) {
  const answer = yield* stopOnFailure(readMarketAnswer(context, visitor, configuredSelection(profile))).pipe(
    Effect.mapError((refused) => refusalOfTarget(refused, {})),
  );
  if (answer.outcome === 'INVALID_SELECTION') {
    const { correlationId, ownerCode } = answer;
    return yield* Effect.fail<UrlRefusal>({
      evidence: withOptional(withOptional({}, 'correlationId', correlationId), 'ownerCode', ownerCode),
      reason: 'OWNER_CONFIGURATION',
    });
  }
  if (answer.outcome !== 'DISCLOSED') {
    return yield* Effect.fail(refusalOfTarget(refusalResolution('PRODUCT', answer), {}));
  }
  return answer.facts.status === 'SELECTION_REQUIRED'
    ? yield* Effect.fail<UrlRefusal>({ choices: answer.facts.choices, reason: 'SELECTION_REQUIRED' })
    : answer.facts.market;
});

/**
 * What a Product URL asks of the Product beyond the Product. A Variant parameter is an exact link: it names one Variant
 * or it fails, and a value that names none (empty, repeated, not an identifier) is the same failure, found only after the
 * gate disclosed the Product so that a hidden one is answered as hidden whatever the link carries.
 */
interface ProductLink {
  readonly invalid: boolean;
  readonly navigation?: ProductNavigation;
}

const noLink: ProductLink = { invalid: false };

const navigationOf = (profile: StorefrontDeploymentProfile, query: ParsedQuery): ProductLink => {
  if (query.variant.kind === 'ABSENT') {
    return noLink;
  }
  const variantRef = decodeVariantParameter(profile.application, query.variant);
  return Option.isSome(variantRef)
    ? {
        invalid: false,
        navigation: { kind: 'DEEP_LINK', selection: { kind: 'EXACT_VARIANT', variantRef: variantRef.value } },
      }
    : { invalid: true };
};

export interface TargetEvaluation {
  readonly destination: CanonicalAddress;
  /**
   * The Market already resolved for this request, before any address was read. Absent only where the request was not
   * in a language scope (a homepage); a target that needs one then reads it here.
   */
  readonly market?: StorefrontMarketContext;
  readonly profile: StorefrontDeploymentProfile;
  readonly query: ParsedQuery;
  readonly request: PublicUrlRequest;
}

/**
 * Whether the target of an address may be shown to this visitor now, asked of its owners in this order and no other: the
 * Market (already read for the request, see `readMarket`), then the disclosure gate and the facts of the target. It is the one question behind a page and behind the
 * `Location` of a redirect, so an alias, an alternate host, a spelling and the address itself cannot differ in what they
 * disclose. It succeeds with the facts of one evaluation or fails with the one reason it is not a page.
 */
export const evaluateTarget = Effect.fn('StorefrontUrlResolution.evaluateTarget')(function* evaluate({
  destination,
  market,
  profile,
  query,
  request,
}: TargetEvaluation): Effect.fn.Return<SafeTargetResolution, UrlRefusal, TargetOwners> {
  const { target } = destination;
  const signedIn = request.customerSession !== undefined;
  if (!profile.languages.some(({ language }) => language === destination.language)) {
    return yield* Effect.fail<UrlRefusal>({ reason: 'LANGUAGE_UNSUPPORTED' });
  }
  if (!profile.approvedHosts.some(({ host }) => host === destination.host)) {
    return yield* Effect.fail<UrlRefusal>({ reason: 'HOST_UNKNOWN' });
  }
  const base: StorefrontRequestContext = {
    application: profile.application,
    channel: profile.d24.channel,
    host: destination.host,
    language: destination.language,
  };
  const context: StorefrontRequestContext =
    target.kind === 'HOMEPAGE'
      ? base
      : { ...base, market: market ?? (yield* readMarket(profile, base, request.marketSelection)) };
  const canonicalProduct = Option.getOrUndefined(canonicalUrlOn(profile, destination));
  const known = withOptional({ signedIn }, 'canonicalProduct', canonicalProduct);
  const owned = withOptional({ context }, 'customerSession', request.customerSession);
  const link = target.kind === 'PRODUCT' ? navigationOf(profile, query) : noLink;
  const resolved = yield* target.kind === 'PRODUCT'
    ? resolveRouteTarget(withOptional({ ...owned, target }, 'navigation', link.navigation))
    : resolveRouteTarget({ ...owned, target });
  if (resolved.outcome !== 'SAFE') {
    return yield* Effect.fail(refusalOfTarget(resolved, known));
  }
  return link.invalid
    ? yield* Effect.fail<UrlRefusal>(
        withOptional({ reason: 'INVALID_SELECTION' }, 'canonicalProduct', canonicalProduct),
      )
    : resolved;
});

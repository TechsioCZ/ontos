import type {
  MarketBootstrapContextRequest,
  MarketBootstrapContextView,
  MarketBootstrapTuple,
} from '@app/commerce-customer-context-contracts/market-bootstrap-context';
import type { StorefrontChannel, StorefrontProblemCause } from '@app/commerce-storefront-api-contracts';
import type { StorefrontContextQuery, StorefrontContextResponse } from '@app/commerce-storefront-api-contracts/context';
import { Result } from 'effect';

/** The verified facts the owner request is built from; none of them comes from the client's query. */
interface TrustedMarketScope {
  readonly channel: StorefrontChannel;
  readonly sellingLegalEntityId: string;
  readonly storefrontAppId: string;
  readonly tenantId: string;
}

const sellerRef = ({ sellingLegalEntityId, tenantId }: TrustedMarketScope) => ({
  moduleId: 'core.identity' as const,
  resourceId: sellingLegalEntityId,
  resourceType: 'core.identity.legal-entity' as const,
  tenantId,
});

/**
 * The owner payload: always restricted to the token's company and Storefront. A client selection names a Market and
 * its seller together and the seller must be that company; the owner decides whether the Market is allowed.
 */
export const marketBootstrapRequest = (
  query: StorefrontContextQuery,
  scope: TrustedMarketScope,
): Result.Result<MarketBootstrapContextRequest, StorefrontProblemCause> => {
  const { marketId, sellingLegalEntityId } = query;
  const base = {
    channel: scope.channel,
    sellingLegalEntityRestriction: sellerRef(scope),
    storefrontRef: { appId: scope.storefrontAppId, tenantId: scope.tenantId },
  };
  if (marketId === undefined && sellingLegalEntityId === undefined) {
    return Result.succeed(base);
  }
  if (marketId === undefined || sellingLegalEntityId === undefined) {
    return Result.fail({ code: 'REQUEST_INVALID' });
  }
  if (sellingLegalEntityId !== scope.sellingLegalEntityId) {
    return Result.fail({ code: 'MARKET_UNAVAILABLE_FOR_SELECTION' });
  }
  const marketRef = {
    moduleId: 'commerce.market-catalog' as const,
    resourceId: marketId,
    resourceType: 'commerce.market-catalog.market' as const,
    tenantId: scope.tenantId,
  };
  return Result.succeed({ ...base, explicitSelection: { marketRef, sellingLegalEntityRef: sellerRef(scope) } });
};

const choice = ({ channel, marketRef, sellingLegalEntityRef }: MarketBootstrapTuple) => ({
  channel,
  marketId: marketRef.resourceId,
  sellingLegalEntityId: sellingLegalEntityRef.resourceId,
});

type Projection = Result.Result<StorefrontContextResponse, StorefrontProblemCause>;

const unavailable: Projection = Result.fail({ code: 'AUTHORIZATION_UNAVAILABLE' });
const notAllowed: Projection = Result.fail({ code: 'MARKET_UNAVAILABLE_FOR_SELECTION' });

/** Allowlisted fields only. An unverifiable owner answer is never an empty or partial context. */
export const projectMarketContext = (channel: StorefrontChannel, view: MarketBootstrapContextView): Projection => {
  const { eligibleMarketResponse: eligible, marketResolution: market } = view;
  if (eligible.outcome !== 'ELIGIBLE_MARKET_TUPLES') {
    return unavailable;
  }
  if (market.outcome === 'MARKET_RESOLVED') {
    const { marketId, sellingLegalEntityId } = choice(market.selectedTuple);
    return Result.succeed({
      channel,
      choices: eligible.tuples.map(choice),
      market: { marketId, selectionSource: market.selectionSource, sellingLegalEntityId },
      status: 'RESOLVED',
    });
  }
  if (market.outcome === 'MARKET_SELECTION_REQUIRED') {
    return Result.succeed({ channel, choices: market.choices.map(choice), status: 'SELECTION_REQUIRED' });
  }
  return market.outcome === 'MARKET_CONFIGURATION_MISSING_OR_INCONSISTENT' ||
    market.outcome === 'MARKET_ELIGIBILITY_UNAVAILABLE'
    ? unavailable
    : notAllowed;
};

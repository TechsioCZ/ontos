import { storefrontProblemCatalogue } from '@app/commerce-storefront-api-contracts';
import { ContextChannelApi, StorefrontContextResponseSchema } from '@app/commerce-storefront-api-contracts/context';
import { storefrontRouteInventory } from '@app/commerce-storefront-api-contracts/route-inventory';
import type { MarketBootstrapContextView } from '@app/commerce-customer-context-contracts/market-bootstrap-context';
import { Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { channelRoutes } from '../../api/ingress/channel-routes.ts';
import { marketBootstrapRequest, projectMarketContext } from '../../api/ingress/context-projection.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const company = '22222222-2222-4222-8222-222222222222';
const channel = { channel: 'B2C', sellingLegalEntityId: company, storefrontAppId: 'shop-cz', tenantId } as const;

const tuple = (marketId: string) => ({
  channel: 'B2C' as const,
  marketRef: { resourceId: marketId },
  sellingLegalEntityRef: { resourceId: company },
});
const eligible = (...ids: readonly string[]) => ({
  outcome: 'ELIGIBLE_MARKET_TUPLES' as const,
  tuples: ids.map(tuple),
});

describe('Commerce Storefront market context request', () => {
  it('restricts the owner to the token company and Storefront, never to client identity', () => {
    expect(Result.getOrThrow(marketBootstrapRequest({}, channel))).toStrictEqual({
      channel: 'B2C',
      sellingLegalEntityRestriction: {
        moduleId: 'core.identity',
        resourceId: company,
        resourceType: 'core.identity.legal-entity',
        tenantId,
      },
      storefrontRef: { appId: 'shop-cz', tenantId },
    });
  });

  it('treats a selected Market and seller as a selector the owner checks', () => {
    const selected = Result.getOrThrow(
      marketBootstrapRequest({ marketId: 'market-1', sellingLegalEntityId: company }, channel),
    );
    expect(selected.explicitSelection?.marketRef).toStrictEqual({
      moduleId: 'commerce.market-catalog',
      resourceId: 'market-1',
      resourceType: 'commerce.market-catalog.market',
      tenantId,
    });
  });

  it('refuses half a selection and a seller other than the token company', () => {
    expect(marketBootstrapRequest({ marketId: 'market-1' }, channel)).toStrictEqual(
      Result.fail({ code: 'REQUEST_INVALID' }),
    );
    expect(marketBootstrapRequest({ sellingLegalEntityId: company }, channel)).toStrictEqual(
      Result.fail({ code: 'REQUEST_INVALID' }),
    );
    expect(marketBootstrapRequest({ marketId: 'market-1', sellingLegalEntityId: tenantId }, channel)).toStrictEqual(
      Result.fail({ code: 'MARKET_UNAVAILABLE_FOR_SELECTION' }),
    );
  });
});

describe('Commerce Storefront market context answer', () => {
  it('publishes only the resolved Market, its selection source and the eligible choices', () => {
    const view: MarketBootstrapContextView = {
      eligibleMarketResponse: eligible('market-1'),
      marketResolution: {
        outcome: 'MARKET_RESOLVED',
        selectedTuple: tuple('market-1'),
        selectionSource: 'SOLE_ELIGIBLE',
      },
    };
    const answer = Result.getOrThrow(projectMarketContext('B2C', view));
    expect(answer).toStrictEqual({
      channel: 'B2C',
      choices: [{ channel: 'B2C', marketId: 'market-1', sellingLegalEntityId: company }],
      market: { marketId: 'market-1', selectionSource: 'SOLE_ELIGIBLE', sellingLegalEntityId: company },
      status: 'RESOLVED',
    });
    expect(Schema.is(StorefrontContextResponseSchema)(answer)).toBe(true);
  });

  it('asks for a selection with the owner choices and no default Market', () => {
    const answer = Result.getOrThrow(
      projectMarketContext('B2C', {
        eligibleMarketResponse: eligible('market-1', 'market-2'),
        marketResolution: { choices: [tuple('market-1'), tuple('market-2')], outcome: 'MARKET_SELECTION_REQUIRED' },
      }),
    );
    expect(answer.status).toBe('SELECTION_REQUIRED');
    expect(answer.market).toBeUndefined();
    expect(answer.choices.map(({ marketId }) => marketId)).toStrictEqual(['market-1', 'market-2']);
  });

  it('never turns a refused or unverifiable Market into an answer', () => {
    type Refusal = Exclude<
      MarketBootstrapContextView['marketResolution']['outcome'],
      'MARKET_RESOLVED' | 'MARKET_SELECTION_REQUIRED'
    >;
    const causeOf = (outcome: Refusal) =>
      projectMarketContext('B2C', { eligibleMarketResponse: eligible('market-1'), marketResolution: { outcome } });
    for (const outcome of [
      'MARKET_NOT_ALLOWED_FOR_STOREFRONT',
      'MARKET_NOT_ALLOWED_FOR_SUBJECT_OR_CHANNEL',
      'MARKET_NOT_ACTIVE',
    ] as const) {
      expect(causeOf(outcome)).toStrictEqual(Result.fail({ code: 'MARKET_UNAVAILABLE_FOR_SELECTION' }));
    }
    for (const outcome of ['MARKET_CONFIGURATION_MISSING_OR_INCONSISTENT', 'MARKET_ELIGIBILITY_UNAVAILABLE'] as const) {
      expect(causeOf(outcome)).toStrictEqual(Result.fail({ code: 'AUTHORIZATION_UNAVAILABLE' }));
    }
    expect(
      projectMarketContext('B2C', {
        eligibleMarketResponse: { outcome: 'MARKET_ELIGIBILITY_UNAVAILABLE' },
        marketResolution: { outcome: 'MARKET_RESOLVED', selectedTuple: tuple('market-1'), selectionSource: 'EXPLICIT' },
      }),
    ).toStrictEqual(Result.fail({ code: 'AUTHORIZATION_UNAVAILABLE' }));
  });
});

describe('Commerce Storefront published route inventory', () => {
  it('describes exactly the mounted route, its Channels, owners and catalogue codes', () => {
    const [context, ...others] = storefrontRouteInventory.routes;
    expect(others).toHaveLength(0);
    const endpoint = ContextChannelApi.groups.context.endpoints.read;
    expect(context).toMatchObject({ method: endpoint.method, path: endpoint.path, routeKey: 'context.read' });
    expect(context.channels).toStrictEqual(channelRoutes['context.read'].channels);
    expect(context.ownerOperations).toStrictEqual(channelRoutes['context.read'].ownerCalls);
    expect(context.errorCodes.every((code) => code in storefrontProblemCatalogue)).toBe(true);
    expect(context.responseFields).toStrictEqual(Object.keys(StorefrontContextResponseSchema.fields).toSorted());
  });
});

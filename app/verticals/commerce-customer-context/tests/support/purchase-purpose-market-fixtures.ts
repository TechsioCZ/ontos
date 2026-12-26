import { ResolveCommerceMarketResponseSchema } from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import { Schema } from 'effect';

const marketModule = 'commerce.market-catalog';
const evaluatedAt = '2030-06-01T00:00:00.000Z';
const decodeResponse = Schema.decodeUnknownSync(ResolveCommerceMarketResponseSchema);
export const marketResolved = (
  owner: { readonly sellingLegalEntityId: string; readonly tenantId: string },
  market: string,
  selectionSource: 'EXPLICIT' | 'SOLE_ELIGIBLE' = 'EXPLICIT',
  channel: 'B2B' | 'B2C' = 'B2C',
) =>
  decodeResponse({
    associationRevision: 1,
    completenessEvidence: {
      observedAt: evaluatedAt,
      ownerRevision: 'market-eligibility:v1:1',
      scope: { kind: 'EXACT_PREDICATE', predicateRef: 'market-catalog:shop:B2C:all-sellers' },
    },
    effectiveAt: evaluatedAt,
    evaluatedAt,
    marketDefinitionRevisionRef: {
      moduleId: marketModule,
      resourceId: '60000000-0000-4000-8000-000000000001',
      resourceType: 'commerce.market-catalog.market-definition-revision',
      tenantId: owner.tenantId,
    },
    outcome: 'MARKET_RESOLVED',
    selectedTuple: {
      associationRef: {
        moduleId: marketModule,
        resourceId: '40000000-0000-4000-8000-000000000001',
        resourceType: 'commerce.market-catalog.storefront-association',
        tenantId: owner.tenantId,
      },
      associationRevision: 1,
      channel,
      marketDefinitionRevisionRef: {
        moduleId: marketModule,
        resourceId: '60000000-0000-4000-8000-000000000001',
        resourceType: 'commerce.market-catalog.market-definition-revision',
        tenantId: owner.tenantId,
      },
      marketRef: {
        moduleId: marketModule,
        resourceId: market,
        resourceType: 'commerce.market-catalog.market',
        tenantId: owner.tenantId,
      },
      sellingLegalEntityRef: {
        moduleId: 'core.identity',
        resourceId: owner.sellingLegalEntityId,
        resourceType: 'core.identity.legal-entity',
        tenantId: owner.tenantId,
      },
      supportedLocales: ['cs-CZ'],
    },
    selectionSource,
  });
export const marketRefusal = (
  outcome:
    | 'MARKET_NOT_ACTIVE'
    | 'MARKET_CONFIGURATION_MISSING_OR_INCONSISTENT'
    | 'MARKET_NOT_ALLOWED_FOR_SUBJECT_OR_CHANNEL'
    | 'MARKET_NOT_ALLOWED_FOR_STOREFRONT',
) => decodeResponse({ outcome, reason: 'Refused by the Market owner' });
export const marketUnavailableResponse = decodeResponse({
  outcome: 'MARKET_ELIGIBILITY_UNAVAILABLE',
  reason: 'Market owner unavailable',
  retryable: true,
});

/** The owner asks for a selection between two Markets instead of taking the claimed one. */
export const marketSelectionRequired = (
  owner: { readonly sellingLegalEntityId: string; readonly tenantId: string },
  markets: readonly [string, string],
) => {
  const encoded = Schema.encodeSync(ResolveCommerceMarketResponseSchema)(marketResolved(owner, markets[0]));
  if (encoded.outcome !== 'MARKET_RESOLVED') {
    throw new Error('the fixture resolves');
  }
  const tuple = (market: string) => ({
    ...encoded.selectedTuple,
    marketRef: { ...encoded.selectedTuple.marketRef, resourceId: market },
  });
  return decodeResponse({
    choices: markets.map(tuple),
    completenessEvidence: encoded.completenessEvidence,
    effectiveAt: encoded.effectiveAt,
    evaluatedAt: encoded.evaluatedAt,
    outcome: 'MARKET_SELECTION_REQUIRED',
  });
};

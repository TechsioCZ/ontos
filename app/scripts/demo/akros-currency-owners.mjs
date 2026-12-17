import assert from 'node:assert/strict';
import { Effect } from 'effect';
import { currencyTarget } from '@app/commerce-market-catalog/currency-target';

const { tenantId, legalEntityId, storefrontId } = currencyTarget;
export const marketId = '30ef3aa2-1879-42aa-9e22-70d59ed01f95';
const marketRef = { resourceId: marketId, tenantId };
const sellingLegalEntityRef = { resourceId: legalEntityId, tenantId };
const supportRootRef = {
  moduleId: 'commerce.pricing',
  resourceId: '33110000-0000-4000-8000-000000000001',
  resourceType: 'commerce.pricing.currency-support',
  tenantId,
};
const initialRevision = {
  ...supportRootRef,
  resourceId: '33110000-0000-4000-8000-000000000004',
  resourceType: 'commerce.pricing.currency-support-revision',
  supportRootId: supportRootRef.resourceId,
};
const verificationRef = 'pricing-proof';
export let state;
export const reset = (initial) => {
  state = initial;
};
const pricing = ({ effectiveAt: at }) => {
  if (state.deny === 'pricing') return Effect.fail('denied');
  const supportRevisionRef = state.current?.supportRevisionRef ?? initialRevision;
  const scheduleRevision = state.current || (state.drift === 'pricing' && ++state.pricingReads > 1) ? 6 : 5;
  const boundary = state.schedule === 'pricing' ? { nextApplicabilityBoundary: '2099-01-01T00:00:00.000Z' } : {};
  return Effect.succeed({
    tenantId,
    effectiveAt: at,
    observedAt: at,
    ...boundary,
    generation: state.current?.generation ?? 4,
    scheduleRevision,
    supportRootRef,
    supportRevisionRef,
    verificationRef,
    outcome: 'SUPPORTED_CURRENCIES_CURRENT',
    pricingRevision: 'pricing-currency-support:4',
    supportedCurrencies: state.currencies,
    effectivePeriod: state.current?.effectivePeriod ?? { effectiveFrom: '2020-01-01T00:00:00.000Z', effectiveTo: null },
    completenessEvidence: {
      ...boundary,
      observedAt: at,
      ownerRevision: supportRevisionRef.resourceId,
      scope: { kind: 'EXACT_PREDICATE', predicateRef: 'pricing.current' },
    },
    currentnessEvidence: {
      evaluatedAt: at,
      evaluationMode: 'CURRENT_WITH_REVALIDATION',
      observedAt: at,
      revalidatedAt: at,
      scheduleRevision,
      supportRevisionRef,
      supportRootRef,
    },
    factProofs: [
      { factRef: supportRootRef.resourceId, factRevisionRef: supportRevisionRef.resourceId, verificationRef },
    ],
  });
};
export const executeCurrentMarketCatalogWithAuthorization = () =>
  Effect.succeed({
    associations: [
      { marketRef, sellingLegalEntityRef, channel: 'B2C', storefrontRef: { tenantId, appId: storefrontId } },
    ],
    markets: [{ marketRef, sellingLegalEntityRef, marketCode: 'SHOP', channels: ['B2C'], lifecycle: 'ACTIVE' }],
  });
export const executeRecordsWithAuthorization = () =>
  Effect.succeed({ canManageMarkets: true, revision: 12, markets: [state.row] });
export const executeManageMarketsWithAuthorization = ({ command: edit }) => {
  state.writes.push('configure');
  state.row = { ...edit, revision: 8 };
  if (state.changeAfterSave) state.generation++;
  return Effect.succeed({ marketRevision: 8 });
};
export const executeCurrentSupportedCurrenciesWithAuthorization = pricing;
export const executeSetSupportedCurrenciesWithAuthorization = (payload) => {
  state.writes.push('pricing');
  assert.equal(payload.expectedState.scheduleRevision, 5);
  state.currencies = payload.supportedCurrencies;
  state.current = {
    effectivePeriod: payload.intendedEffectivePeriod,
    generation: 5,
    supportedCurrencies: state.currencies,
    supportRevisionRef: { ...initialRevision, resourceId: '33110000-0000-4000-8000-000000000005' },
  };
  return Effect.succeed({ changed: true, current: state.current, scheduleRevision: 6, supportRootRef });
};
export const executePurchaseCurrencyPolicyCurrentWithAuthorization = ({ at }) =>
  state.deny === 'commerce-customer-context'
    ? Effect.fail('denied')
    : Effect.succeed({
        candidates: state.candidates,
        completeness: {
          observedAt: at,
          scope: { predicateRef: 'commerce.customer-context.policy.purchase_currency.current' },
          ownerRevision: `PURCHASE_CURRENCY:${state.generation + (state.drift === 'seller' && ++state.sellerReads > 1 ? 1 : 0)}`,
          ...(state.schedule === 'seller' ? { nextApplicabilityBoundary: '2099-01-01T00:00:00.000Z' } : {}),
        },
      });
export const executeAdministerPurchaseCurrencyPolicyWithAuthorization = ({ expectedGeneration, revision }) => {
  assert.equal(expectedGeneration, state.generation);
  state.writes.push(revision.value.kind);
  state.candidates.push({ ...revision, policyRevisionId: revision.revisionId });
  return Effect.succeed({ changed: true, generation: ++state.generation, revisionIds: [revision.revisionId] });
};

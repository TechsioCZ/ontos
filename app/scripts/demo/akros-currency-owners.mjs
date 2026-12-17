import assert from 'node:assert/strict';
import { Effect, Predicate } from 'effect';
import { MarketIdSchema } from '@app/merchandise-storefront-contracts/market-offers';
import { currencyTarget } from '@app/commerce-market-catalog/currency-target';

const { legalEntityId, storefrontId, tenantId } = currencyTarget;
export const marketId = MarketIdSchema.make('30ef3aa2-1879-42aa-9e22-70d59ed01f95');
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
/** @typedef {{currency: string, revision: number}} Row */
/** @typedef {{effectiveFrom:string, effectiveTo:null}} Period */
/** @typedef {{scope: {kind:string, sellingLegalEntityId:string}, value: {kind:string, currencyCode:string}}} Policy */
/** @typedef {{expectedGeneration:number, revision:Policy & {revisionId:string}}} Administration */
/** @typedef {{at:string}} Observation */
/** @typedef {{row:Row,candidates:(Policy & {policyRevisionId:string})[],generation:number,currencies:string[],writes:string[],pricingReads:number,sellerReads:number,deny?:string,drift?:string,schedule?:string,changeAfterSave?:boolean,current?:{effectivePeriod:Period,generation:number,supportedCurrencies:string[],supportRevisionRef:typeof initialRevision}}} State */
/** @type {State} */
let state;
export const snapshot = () => state;
/** @param {State} initial - Fresh owner state. */
export const reset = (initial) => {
  state = initial;
};
/** @param {{effectiveAt:string}} request - Owner request. */
const pricing = ({ effectiveAt: at }) => {
  if (state.deny === 'pricing') {
    return Effect.fail('denied');
  }
  const supportRevisionRef = state.current?.supportRevisionRef ?? initialRevision;
  state.pricingReads += 1;
  const scheduleRevision = state.current !== undefined || (state.drift === 'pricing' && state.pricingReads > 1) ? 6 : 5;
  const boundary = state.schedule === 'pricing' ? { nextApplicabilityBoundary: '2099-01-01T00:00:00.000Z' } : {};
  return Effect.succeed({
    effectiveAt: at,
    observedAt: at,
    tenantId,
    ...boundary,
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
    effectivePeriod: state.current?.effectivePeriod ?? { effectiveFrom: '2020-01-01T00:00:00.000Z', effectiveTo: null },
    factProofs: [
      { factRef: supportRootRef.resourceId, factRevisionRef: supportRevisionRef.resourceId, verificationRef },
    ],
    generation: state.current?.generation ?? 4,
    outcome: 'SUPPORTED_CURRENCIES_CURRENT',
    pricingRevision: 'pricing-currency-support:4',
    scheduleRevision,
    supportedCurrencies: state.currencies,
    supportRevisionRef,
    supportRootRef,
    verificationRef,
  });
};
export const executeCurrentMarketCatalogWithAuthorization = () =>
  Effect.succeed({
    associations: [
      { channel: 'B2C', marketRef, sellingLegalEntityRef, storefrontRef: { appId: storefrontId, tenantId } },
    ],
    markets: [{ channels: ['B2C'], lifecycle: 'ACTIVE', marketCode: 'SHOP', marketRef, sellingLegalEntityRef }],
  });
export const executeRecordsWithAuthorization = () =>
  Effect.succeed({ canManageMarkets: true, markets: [state.row], revision: 12 });
/** @param {{command: Omit<Row,"revision">}} payload - Owner command. */
export const executeManageMarketsWithAuthorization = ({ command: edit }) => {
  state.writes.push('configure');
  state.row = { ...edit, revision: 8 };
  if (state.changeAfterSave === true) {
    state.generation += 1;
  }
  return Effect.succeed({ marketRevision: 8 });
};
export const executeCurrentSupportedCurrenciesWithAuthorization = pricing;
/** @param {{expectedState:{scheduleRevision:number},supportedCurrencies:string[],intendedEffectivePeriod:Period}} payload - Owner command. */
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
/** @param {Observation} request - Owner request. */
const readPolicy = ({ at }) => {
  state.sellerReads += 1;
  const boundary = state.schedule === 'seller' ? { nextApplicabilityBoundary: '2099-01-01T00:00:00.000Z' } : {};
  return state.deny === 'commerce-customer-context'
    ? Effect.fail('denied')
    : Effect.succeed({
        candidates: state.candidates,
        completeness: {
          observedAt: at,
          ownerRevision: `PURCHASE_CURRENCY:${state.generation + (state.drift === 'seller' && state.sellerReads > 1 ? 1 : 0)}`,
          scope: { predicateRef: 'commerce.customer-context.policy.purchase_currency.current' },
          ...boundary,
        },
      });
};
/** @param {Administration} payload - Owner command. */
const writePolicy = ({ expectedGeneration, revision }) => {
  assert.equal(expectedGeneration, state.generation);
  state.writes.push(revision.value.kind);
  state.candidates.push({ ...revision, policyRevisionId: revision.revisionId });
  state.generation += 1;
  return Effect.succeed({ changed: true, generation: state.generation, revisionIds: [revision.revisionId] });
};

/** @param {{idempotencyKey?: string}} config - Governed seller transport. */
export const makeGovernedEffectBffClient = ({ idempotencyKey }) =>
  Effect.succeed({
    administerPurchaseCurrencyPolicyAction: {
      /** @param {{payload: Administration & {revision: {idempotencyKey: string}}}} request - Owner command. */
      execute: ({ payload }) => {
        assert.ok(Predicate.isString(idempotencyKey) && idempotencyKey !== '');
        assert.equal(idempotencyKey, payload.revision.idempotencyKey);
        return writePolicy(payload);
      },
    },
    purchaseCurrencyPolicyCurrent: {
      /** @param {{payload: Observation}} request - Owner read. */
      execute: ({ payload }) => readPolicy(payload),
    },
  });

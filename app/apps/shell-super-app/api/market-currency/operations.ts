import { digest } from './digest.ts';
import { DateTime, Effect, Equal, Redacted, Schema } from 'effect';
import { executeCurrentMarketCatalogWithAuthorization } from '@app/commerce-market-catalog/api/client';
import { currencyTarget } from '@app/commerce-market-catalog/currency-target';
import type { CurrencySaveIntent } from './currency-save.ts';
import { SecureRandom } from 'effect/crypto';
import { linkedSettings, marketConflict, verifyCurrencySave } from './currency-save.ts';
import { conflict, configureIfChanged, CurrencyConflictError, saveWithCurrencyPolicy } from './currency-save-flow.ts';
import { executeManageMarketsWithAuthorization } from '@app/merchandise/apis/manage-markets-action/client';
import { ActionProposalAcceptedSchema } from '@app/core-runtime/http/action-proposal';
import { ManageMarketsPayloadSchema } from '@app/merchandise/apis/manage-markets-action';
import { RecordsRequestSchema } from '@app/merchandise/apis/records';
import { executeRecordsWithAuthorization } from '@app/merchandise/apis/records/client';
import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import { commerceCustomerContextApi } from '@app/commerce-customer-context/api';
import { PurchaseCurrencyPolicyAdministrationPayloadSchema } from '@app/commerce-customer-context/api/administer-purchase-currency-policy-action';
import { choices } from './choices.ts';
import { EligibleCurrencies } from '@app/commerce-market-catalog/currency-save';
import type { EligibilityRequest } from '@app/commerce-market-catalog/currency-save';
import { observeCurrencyPolicy, policyGeneration } from './currency-plan.ts';
import { executeCurrentSupportedCurrenciesWithAuthorization } from '@app/pricing-contracts/current-supported-currencies/client';
import { CurrentSupportedCurrenciesRequestSchema } from '@app/pricing-contracts/current-supported-currencies';
import { executeSetSupportedCurrenciesWithAuthorization } from '@app/pricing/api/client';
import { currencyActions } from '../auth/currency-authority.ts';
import type { authorizeCurrencySave } from '../auth/currency-session.ts';
import { pricingObservation, pricingPlan, requiredCurrencies, verifyPricing } from './pricing-plan.ts';

type Session = Effect.Success<ReturnType<typeof authorizeCurrencySave>>;
const { legalEntityId, storefrontId, tenantId } = currencyTarget;
const uuid = Effect.sync(() => SecureRandom.uuidV4Unsafe());
const review = (reason: 'pricing' | 'purchase-policy') => () => new CurrencyConflictError({ reason });

const currentCatalog = Effect.fn('Operations.currentCatalog')(function* currentCatalog(session: Session) {
  const catalogGrant = yield* session.gateway('commerce-market-catalog');
  return yield* executeCurrentMarketCatalogWithAuthorization(
    { at: yield* DateTime.now },
    Redacted.value(catalogGrant.credential),
    yield* uuid,
    catalogGrant.options,
  );
});
const verifiedCatalog = Effect.fn('Operations.verifiedCatalog')(function* verifiedCatalog(
  session: Session,
  intent: CurrencySaveIntent,
) {
  const catalog = yield* currentCatalog(session);
  const reason = marketConflict(intent, catalog);
  if (reason !== undefined) {
    return yield* conflict(reason);
  }
  return catalog;
});
const settings = Effect.fn('Operations.settings')(function* settings(session: Session) {
  const grant = yield* session.gateway('merchandise');
  const request = yield* Schema.decodeEffect(RecordsRequestSchema)({
    view: { companyTotals: [], limit: 0, markets: true, ordersLimit: 0, summary: true },
  });
  return yield* executeRecordsWithAuthorization(request, Redacted.value(grant.credential), yield* uuid, grant.options);
});
const snapshot = Effect.fn('Operations.snapshot')(function* snapshot(session: Session, intent: CurrencySaveIntent) {
  const catalog = yield* verifiedCatalog(session, intent);
  const { command, marketId } = intent;
  const records = yield* settings(session);
  const rows = records.markets?.filter((m) => m.marketId === marketId) ?? [];
  const [row] = rows;
  if (
    records.canManageMarkets !== true ||
    row === undefined ||
    rows.length !== 1 ||
    row.marketCode !== command.marketCode
  ) {
    return yield* conflict('changed');
  }
  return { catalog, revision: records.revision, rows };
});
const read = (session: Session, intent: CurrencySaveIntent, revision: number) =>
  snapshot(session, intent).pipe(
    Effect.map(({ catalog, rows }) => verifyCurrencySave(intent, revision, catalog, rows)),
  );

const support = Effect.fn('Operations.support')(function* support(session: Session) {
  const grant = yield* session.gateway('pricing');
  const effectiveAt = DateTime.formatIso(yield* DateTime.now);
  const request = yield* Schema.decodeUnknownEffect(CurrentSupportedCurrenciesRequestSchema)({
    effectiveAt,
    tenantId,
  });
  const raw = yield* executeCurrentSupportedCurrenciesWithAuthorization(
    request,
    Redacted.value(grant.credential),
    yield* uuid,
    grant.options,
  );
  return yield* pricingObservation(raw, effectiveAt).pipe(Effect.mapError(review('pricing')));
});
const sellerApiPrefix = '/commerce-customer-context-api';
const sellerPolicy = Effect.fn('Operations.sellerPolicy')(function* sellerPolicy(session: Session) {
  const grant = yield* session.gateway('commerce-customer-context');
  const at = DateTime.formatIso(yield* DateTime.now);
  const client = yield* makeGovernedEffectBffClient(
    {
      api: commerceCustomerContextApi,
      credential: grant.credential,
      defaultApiPrefix: sellerApiPrefix,
      requestCorrelation: yield* uuid,
    },
    grant.options,
  );
  const current = yield* client.purchaseCurrencyPolicyCurrent.execute({ payload: { at } });
  return { at, current };
});
const isConflict = Schema.is(CurrencyConflictError);
const saveError = <E>(error: E) => (isConflict(error) ? error : ('unavailable' as const));
export const readEligibleCurrencies: (
  session: Session,
  query: typeof EligibilityRequest.Type,
) => Effect.Effect<typeof EligibleCurrencies.Type, CurrencyConflictError | 'unavailable'> = Effect.fn(
  'Operations.readEligibleCurrencies',
)(function* readEligibleCurrencies(session: Session, query: typeof EligibilityRequest.Type) {
  const records = yield* settings(session);
  if (records.canManageMarkets !== true || records.markets === undefined) {
    return yield* conflict('changed');
  }
  const catalog = yield* currentCatalog(session);
  const linked = linkedSettings(records.markets, catalog, { legalEntityId, tenantId }, query.marketId);
  if (linked === null) {
    return yield* conflict('changed');
  }
  const { at, current } = yield* sellerPolicy(session);
  yield* policyGeneration(current, at);
  return yield* Schema.decodeUnknownEffect(EligibleCurrencies)(
    yield* choices(query, linked, current.candidates, yield* support(session)),
  );
}, Effect.mapError(saveError));
const observeSeller = Effect.fn('Operations.observeSeller')(function* observeSeller(
  session: Session,
  { command: { currency, marketId } }: CurrencySaveIntent,
) {
  const markets = [
    { channelId: 'B2C', commerceMarketId: marketId, currency, sellingLegalEntityId: legalEntityId, storefrontId },
  ];
  const { at, current } = yield* sellerPolicy(session);
  return yield* observeCurrencyPolicy(current, markets, at).pipe(Effect.mapError(review('purchase-policy')));
});

type Support = Effect.Success<ReturnType<typeof support>>;
// Observation timestamps and proofs rotate on every read. Pin the owner state, including no-op plans.
const pricingState = (current: Support) =>
  current === null
    ? null
    : [
        current.supportRootRef,
        current.supportRevisionRef,
        current.generation,
        current.scheduleRevision,
        current.effectivePeriod,
        current.supportedCurrencies,
      ];
const checkSupport = (session: Session, expected: Support) =>
  support(session).pipe(
    Effect.flatMap((current) =>
      Equal.equals(pricingState(current), pricingState(expected)) ? Effect.void : conflict('changed'),
    ),
  );
const prepare = Effect.fn('Operations.prepare')(function* prepare(session: Session, intent: CurrencySaveIntent) {
  const { command, marketId } = intent;
  if (intent.tenantId !== tenantId || intent.legalEntityId !== legalEntityId || command.marketId !== marketId) {
    return yield* conflict('changed');
  }
  const market = yield* snapshot(session, intent);
  if (market.rows[0]?.revision !== command.expectedRevision) {
    return yield* conflict('changed');
  }
  const required = yield* requiredCurrencies([marketId], [command]);
  const { before, policy } = yield* Effect.all(
    { before: support(session), policy: observeSeller(session, intent) },
    { concurrency: 2 },
  );
  const plan = yield* pricingPlan(before, required, currencyActions.pricing).pipe(Effect.mapError(review('pricing')));
  return { before, market, plan, policy };
});
type Prepared = Effect.Success<ReturnType<typeof prepare>>;
const revalidate = Effect.fn('Operations.revalidate')(function* revalidate(
  session: Session,
  intent: CurrencySaveIntent,
  prepared: Prepared,
) {
  const policy = yield* observeSeller(session, intent);
  if (policy.generation !== prepared.policy.generation || !Equal.equals(policy.writes, prepared.policy.writes)) {
    return yield* conflict('changed');
  }
  yield* checkSupport(session, prepared.before);
  return policy;
});
const reconcile = Effect.fn('Operations.reconcile')(function* reconcile(
  session: Session,
  intent: CurrencySaveIntent,
  revision: number,
  prepared: Prepared,
) {
  const check = read(session, intent, revision).pipe(
    Effect.flatMap((value) => (value === undefined ? conflict('changed') : Effect.void)),
  );
  const observe = observeSeller(session, intent);
  const initial = yield* revalidate(session, intent, prepared);
  const { before, plan } = prepared;
  let verifiedSupport = before;
  if (plan !== null) {
    yield* check;
    const grant = yield* session.gateway('pricing');
    const receipt = yield* executeSetSupportedCurrenciesWithAuthorization(
      plan.payload,
      Redacted.value(grant.credential),
      yield* uuid,
      { ...grant.options, idempotencyKey: plan.key },
    );
    verifiedSupport = yield* verifyPricing(before, yield* support(session), plan, receipt, true);
  }
  const applied = yield* Effect.reduce(
    initial.writes,
    () => initial,
    Effect.fn('Operations.applyRevision')(function* applyRevision(policy) {
      yield* check;
      yield* checkSupport(session, verifiedSupport);
      const [write] = policy.writes;
      if (write === undefined) {
        return yield* conflict('changed');
      }
      const expectedGeneration = policy.generation;
      const idempotencyKey = yield* digest([tenantId, currencyActions.seller, expectedGeneration, write]);
      const revisionId = yield* uuid;
      const payload = yield* Schema.decodeUnknownEffect(PurchaseCurrencyPolicyAdministrationPayloadSchema)({
        _tag: 'CREATE_REVISION',
        expectedGeneration,
        revision: {
          ...write,
          effectiveFrom: policy.at,
          effectiveTo: null,
          field: 'PURCHASE_CURRENCY',
          idempotencyKey,
          lifecycle: 'ACTIVE',
          reason: 'Provision storefront from verified market currency',
          revisionId,
        },
      });
      const grant = yield* session.gateway('commerce-customer-context');
      const client = yield* makeGovernedEffectBffClient(
        {
          api: commerceCustomerContextApi,
          credential: grant.credential,
          defaultApiPrefix: sellerApiPrefix,
          idempotencyKey,
          requestCorrelation: yield* uuid,
        },
        grant.options,
      );
      const receipt = yield* client.administerPurchaseCurrencyPolicyAction.execute({
        payload: yield* Schema.encodeUnknownEffect(PurchaseCurrencyPolicyAdministrationPayloadSchema)(payload),
      });
      if (
        !receipt.changed ||
        receipt.generation !== expectedGeneration + 1 ||
        !receipt.revisionIds.includes(revisionId)
      ) {
        return yield* conflict('changed');
      }
      const fresh = yield* observe;
      if (fresh.generation !== receipt.generation || !Equal.equals(fresh.writes, policy.writes.slice(1))) {
        return yield* conflict('changed');
      }
      return fresh;
    }),
  );
  const final = yield* observe;
  if (final.generation !== applied.generation || final.writes.length !== 0 || verifiedSupport === null) {
    return yield* conflict('changed');
  }
  yield* checkSupport(session, verifiedSupport);
  yield* check;
  return 'verified' as const;
});
const configure = Effect.fn('Operations.configure')(function* configure(
  session: Session,
  prepared: Prepared,
  request: CurrencySaveIntent,
) {
  const { revision } = prepared.market;
  const { command } = request;
  const payload = yield* Schema.decodeUnknownEffect(ManageMarketsPayloadSchema)({
    command,
    expectedRevision: revision,
  });
  yield* revalidate(session, request, prepared);
  const fresh = yield* snapshot(session, request);
  if (fresh.revision !== revision || fresh.rows[0]?.revision !== command.expectedRevision) {
    return yield* conflict('changed');
  }
  const grant = yield* session.gateway('merchandise');
  const result = yield* executeManageMarketsWithAuthorization(payload, Redacted.value(grant.credential), yield* uuid, {
    ...grant.options,
    idempotencyKey: yield* digest([tenantId, legalEntityId, command]),
  });
  if (Schema.is(ActionProposalAcceptedSchema)(result)) {
    return { _tag: 'Proposed' } as const;
  }
  return result.marketRevision === undefined
    ? ({ _tag: 'Reload' } as const)
    : ({ _tag: 'Configured', revision: result.marketRevision } as const);
});
export const saveCurrency = (session: Session, intent: CurrencySaveIntent) =>
  saveWithCurrencyPolicy<Prepared>(intent, {
    configure: (prepared, request) =>
      configureIfChanged(
        request,
        prepared.market.catalog,
        prepared.market.rows,
        configure(session, prepared, request).pipe(Effect.mapError(saveError)),
      ),
    preflight: () => prepare(session, intent).pipe(Effect.mapError(saveError)),
    read: (_prepared, request, revision) =>
      read(session, request, revision).pipe(
        Effect.mapError(saveError),
        Effect.flatMap((evidence) => (evidence === undefined ? conflict('changed') : Effect.succeed(evidence))),
      ),
    reconcileAndVerify: (prepared, { settings: saved }) =>
      reconcile(session, intent, saved.revision, prepared).pipe(Effect.mapError(saveError)),
  });

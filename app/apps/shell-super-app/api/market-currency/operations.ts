import { digest } from './digest.ts';
import { Data, DateTime, Effect, Equal, Predicate, Redacted, Schema } from 'effect';
import { executeCurrentMarketCatalogWithAuthorization } from '@app/commerce-market-catalog/api/client';
import { currencyTarget } from '@app/commerce-market-catalog/currency-target';
import type { CurrencySaveIntent } from './currency-save.ts';
import { SecureRandom } from 'effect/crypto';
import { verifyCurrencySave } from './currency-save.ts';
import { configureIfChanged, saveWithCurrencyPolicy } from './currency-save-flow.ts';
import { executeManageMarketsWithAuthorization } from '@app/merchandise/apis/manage-markets-action/client';
import { ActionProposalAcceptedSchema } from '@app/core-runtime/http/action-proposal';
import { ManageMarketsPayloadSchema } from '@app/merchandise/apis/manage-markets-action';
import { RecordsRequestSchema } from '@app/merchandise/apis/records';
import { executeRecordsWithAuthorization } from '@app/merchandise/apis/records/client';
import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import { commerceCustomerContextApi } from '@app/commerce-customer-context/api';
import { PurchaseCurrencyPolicyAdministrationPayloadSchema } from '@app/commerce-customer-context/api/administer-purchase-currency-policy-action';
import { observeCurrencyPolicy } from './currency-plan.ts';
import { executeCurrentSupportedCurrenciesWithAuthorization } from '@app/pricing-contracts/current-supported-currencies/client';
import { CurrentSupportedCurrenciesRequestSchema } from '@app/pricing-contracts/current-supported-currencies';
import { executeSetSupportedCurrenciesWithAuthorization } from '@app/pricing/api/client';
import { currencyActions } from '../auth/currency-authority.ts';
import type { authorizeCurrencySave } from '../auth/currency-session.ts';
import { pricingObservation, pricingPlan, requiredCurrencies, verifyPricing } from './pricing-plan.ts';

type Session = Effect.Success<ReturnType<typeof authorizeCurrencySave>>;
const { legalEntityId, storefrontId, tenantId } = currencyTarget;
const uuid = Effect.sync(() => SecureRandom.uuidV4Unsafe());
class OwnerConflict extends Data.TaggedError('OwnerConflict')<{ readonly cause: unknown }> {}
const ownerConflict = <E>(cause: E) => new OwnerConflict({ cause });
const conflict = () => Effect.fail('conflict' as const);

const verifiedCatalog = Effect.fn('Operations.verifiedCatalog')(function* verifiedCatalog(
  session: Session,
  intent: CurrencySaveIntent,
) {
  const catalogGrant = yield* session.gateway('commerce-market-catalog');
  const catalog = yield* executeCurrentMarketCatalogWithAuthorization(
    { at: yield* DateTime.now },
    Redacted.value(catalogGrant.credential),
    yield* uuid,
    catalogGrant.options,
  );
  const { command, marketId } = intent;
  const associations = catalog.associations.filter(
    (a) => a.channel === 'B2C' && a.storefrontRef.appId === storefrontId && a.marketRef.resourceId === marketId,
  );
  const [link] = associations;
  const definitions = catalog.markets.filter((m) => m.marketRef.resourceId === marketId);
  const [market] = definitions;
  if (
    link === undefined ||
    associations.length !== 1 ||
    link.marketRef.tenantId !== tenantId ||
    link.storefrontRef.tenantId !== tenantId ||
    link.sellingLegalEntityRef.tenantId !== tenantId ||
    link.sellingLegalEntityRef.resourceId !== legalEntityId ||
    definitions.length !== 1 ||
    market === undefined ||
    market.lifecycle !== 'ACTIVE' ||
    !market.channels.includes('B2C') ||
    market.marketRef.tenantId !== tenantId ||
    market.sellingLegalEntityRef.tenantId !== tenantId ||
    market.sellingLegalEntityRef.resourceId !== legalEntityId ||
    market.marketCode !== command.marketCode
  ) {
    return yield* conflict();
  }
  return catalog;
});
const snapshot = Effect.fn('Operations.snapshot')(function* snapshot(session: Session, intent: CurrencySaveIntent) {
  const catalog = yield* verifiedCatalog(session, intent);
  const { command, marketId } = intent;
  const grant = yield* session.gateway('merchandise');
  const request = yield* Schema.decodeEffect(RecordsRequestSchema)({
    view: { limit: 0, markets: true, ordersLimit: 0, summary: true },
  });
  const records = yield* executeRecordsWithAuthorization(
    request,
    Redacted.value(grant.credential),
    yield* uuid,
    grant.options,
  );
  const rows = records.markets?.filter((m) => m.marketId === marketId) ?? [];
  const [row] = rows;
  if (
    records.canManageMarkets !== true ||
    row === undefined ||
    rows.length !== 1 ||
    row.marketCode !== command.marketCode
  ) {
    return yield* conflict();
  }
  return { catalog, revision: records.revision, rows };
});
const read = (session: Session, intent: CurrencySaveIntent, revision: number) =>
  snapshot(session, intent).pipe(
    Effect.map(({ catalog, rows }) => verifyCurrencySave(intent, revision, catalog, rows)),
    Effect.mapError(ownerConflict),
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
  return yield* pricingObservation(raw, effectiveAt).pipe(Effect.mapError(ownerConflict));
});
const sellerApiPrefix = '/commerce-customer-context-api';
const observeSeller = Effect.fn('Operations.observeSeller')(function* observeSeller(
  session: Session,
  { command: { currency, marketId } }: CurrencySaveIntent,
) {
  const markets = [
    { channelId: 'B2C', commerceMarketId: marketId, currency, sellingLegalEntityId: legalEntityId, storefrontId },
  ];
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
  return yield* observeCurrencyPolicy(current, markets, at).pipe(Effect.mapError(ownerConflict));
});

const saveError = <E>(error: E) =>
  error === 'conflict' || Predicate.isTagged(error, 'OwnerConflict') ? ('conflict' as const) : ('unavailable' as const);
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
      Equal.equals(pricingState(current), pricingState(expected)) ? Effect.void : conflict(),
    ),
  );
const prepare = Effect.fn('Operations.prepare')(function* prepare(session: Session, intent: CurrencySaveIntent) {
  const { command, marketId } = intent;
  if (intent.tenantId !== tenantId || intent.legalEntityId !== legalEntityId || command.marketId !== marketId) {
    return yield* conflict();
  }
  const market = yield* snapshot(session, intent);
  if (market.rows[0]?.revision !== command.expectedRevision) {
    return yield* conflict();
  }
  const required = yield* requiredCurrencies([marketId], [command]);
  const { before, policy } = yield* Effect.all(
    { before: support(session), policy: observeSeller(session, intent) },
    { concurrency: 2 },
  );
  const plan = yield* pricingPlan(before, required, currencyActions.pricing).pipe(Effect.mapError(ownerConflict));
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
    return yield* conflict();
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
    Effect.flatMap((value) => (value === undefined ? conflict() : Effect.void)),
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
        return yield* conflict();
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
        return yield* conflict();
      }
      const fresh = yield* observe;
      if (fresh.generation !== receipt.generation || !Equal.equals(fresh.writes, policy.writes.slice(1))) {
        return yield* conflict();
      }
      return fresh;
    }),
  );
  const final = yield* observe;
  if (final.generation !== applied.generation || final.writes.length !== 0 || verifiedSupport === null) {
    return yield* conflict();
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
    return yield* conflict();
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
    preflight: () =>
      session.tenantId === tenantId && session.legalEntityId === legalEntityId
        ? prepare(session, intent).pipe(Effect.mapError(saveError))
        : Effect.fail('forbidden' as const),
    read: (_prepared, request, revision) =>
      read(session, request, revision).pipe(
        Effect.mapError(saveError),
        Effect.flatMap((evidence) => (evidence === undefined ? conflict() : Effect.succeed(evidence))),
      ),
    reconcileAndVerify: (prepared, { settings }) =>
      reconcile(session, intent, settings.revision, prepared).pipe(Effect.mapError(saveError)),
  });

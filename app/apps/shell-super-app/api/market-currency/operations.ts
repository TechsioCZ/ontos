import { digest } from './digest.ts';
import { DateTime, Effect, Redacted, Schema } from 'effect';
import { executeCurrentMarketCatalogWithAuthorization } from '@app/commerce-market-catalog/api/client';
import {
  currencyTarget,
  verifyCurrencySave,
  type CurrencySaveIntent,
} from '@app/commerce-market-catalog/currency-save';
import { configureIfChanged, saveWithCurrencyPolicy } from '@app/commerce-market-catalog/currency-save-flow';
import { executeManageMarketsWithAuthorization } from '@app/merchandise/apis/manage-markets-action/client';
import { ActionProposalAcceptedSchema, ManageMarketsPayloadSchema } from '@app/merchandise/apis/manage-markets-action';
import { RecordsRequestSchema } from '@app/merchandise/apis/records';
import { executeRecordsWithAuthorization } from '@app/merchandise/apis/records/client';
import {
  executePurchaseCurrencyPolicyCurrentWithAuthorization,
  executeAdministerPurchaseCurrencyPolicyWithAuthorization,
} from '@app/commerce-customer-context/api/client';
import {
  observeCurrencyPolicy,
  PurchaseCurrencyPolicyAdministrationPayloadSchema,
} from '@app/commerce-customer-context/currency-observation';
import { executeCurrentSupportedCurrenciesWithAuthorization } from '@app/pricing-contracts/current-supported-currencies/client';
import { CurrentSupportedCurrenciesRequestSchema } from '@app/pricing-contracts/current-supported-currencies';
import { executeSetSupportedCurrenciesWithAuthorization } from '@app/pricing/api/client';
import { currencyActions } from '../auth/currency-authority.ts';
import type { makeCurrencySavePreflight } from '../auth/currency-session.ts';
import { pricingObservation, pricingPlan, requiredCurrencies, verifyPricing } from './pricing-plan.ts';

type Session = Effect.Success<ReturnType<typeof makeCurrencySavePreflight>>;
const { tenantId, legalEntityId, storefrontId } = currencyTarget;
const conflict = () => Effect.fail('conflict' as const);

const snapshot = (session: Session, intent: CurrencySaveIntent) =>
  Effect.gen(function* () {
    const catalogGrant = yield* session.gateway('commerce-market-catalog');
    const catalog = yield* executeCurrentMarketCatalogWithAuthorization(
      { at: yield* DateTime.now },
      Redacted.value(catalogGrant.credential),
      globalThis.crypto.randomUUID(),
      catalogGrant.options,
    );
    const { marketId, command } = intent;
    const associations = catalog.associations.filter(
      (a) => a.channel === 'B2C' && a.storefrontRef.appId === storefrontId && a.marketRef.resourceId === marketId,
    );
    const [link] = associations;
    const definitions = catalog.markets.filter((m) => m.marketRef.resourceId === marketId);
    const [market] = definitions;
    if (
      !link ||
      associations.length !== 1 ||
      link.marketRef.tenantId !== tenantId ||
      link.storefrontRef.tenantId !== tenantId ||
      link.sellingLegalEntityRef.tenantId !== tenantId ||
      link.sellingLegalEntityRef.resourceId !== legalEntityId ||
      definitions.length !== 1 ||
      !market ||
      market.lifecycle !== 'ACTIVE' ||
      !market.channels.includes('B2C') ||
      market.marketRef.tenantId !== tenantId ||
      market.sellingLegalEntityRef.tenantId !== tenantId ||
      market.sellingLegalEntityRef.resourceId !== legalEntityId ||
      market.marketCode !== command.marketCode
    )
      return yield* conflict();
    const grant = yield* session.gateway('merchandise');
    const request = yield* Schema.decodeEffect(RecordsRequestSchema)({
      view: { limit: 0, markets: true, ordersLimit: 0, summary: true },
    });
    const records = yield* executeRecordsWithAuthorization(
      request,
      Redacted.value(grant.credential),
      globalThis.crypto.randomUUID(),
      grant.options,
    );
    const rows = records.markets?.filter((m) => m.marketId === marketId) ?? [];
    const [row] = rows;
    if (!records.canManageMarkets || !row || rows.length !== 1 || row.marketCode !== market.marketCode)
      return yield* conflict();
    return { catalog, rows, revision: records.revision };
  });
const read = (session: Session, intent: CurrencySaveIntent, revision: number) =>
  snapshot(session, intent).pipe(
    Effect.map(({ catalog, rows }) => verifyCurrencySave(intent, revision, catalog, rows)),
    Effect.mapError(() => 'conflict' as const),
  );

const support = (session: Session) =>
  Effect.gen(function* () {
    const grant = yield* session.gateway('pricing');
    const effectiveAt = DateTime.formatIso(yield* DateTime.now);
    const request = yield* Schema.decodeUnknownEffect(CurrentSupportedCurrenciesRequestSchema)({
      tenantId,
      effectiveAt,
    });
    const raw = yield* executeCurrentSupportedCurrenciesWithAuthorization(
      request,
      Redacted.value(grant.credential),
      globalThis.crypto.randomUUID(),
      grant.options,
    );
    return yield* pricingObservation(raw, effectiveAt);
  });
const reconcile = (session: Session, intent: CurrencySaveIntent, revision: number, currency: string) =>
  Effect.gen(function* () {
    const marketId = intent.marketId;
    const markets = [
      { commerceMarketId: marketId, channelId: 'B2C', sellingLegalEntityId: legalEntityId, storefrontId, currency },
    ];
    const required = yield* requiredCurrencies([marketId], [{ marketId, currency }]);
    const check = read(session, intent, revision).pipe(Effect.flatMap((value) => (value ? Effect.void : conflict())));
    const observe = Effect.gen(function* () {
      const grant = yield* session.gateway('commerce-customer-context');
      const at = DateTime.formatIso(yield* DateTime.now);
      const current = yield* executePurchaseCurrencyPolicyCurrentWithAuthorization(
        { at },
        Redacted.value(grant.credential),
        globalThis.crypto.randomUUID(),
        grant.options,
      );
      return yield* observeCurrencyPolicy(current, markets, at, tenantId);
    });
    let policy = yield* observe;
    const before = yield* support(session);
    const plan = yield* pricingPlan(before, required, currencyActions.pricing);
    if (plan) {
      yield* check;
      const grant = yield* session.gateway('pricing');
      const receipt = yield* executeSetSupportedCurrenciesWithAuthorization(
        plan.payload,
        Redacted.value(grant.credential),
        globalThis.crypto.randomUUID(),
        { ...grant.options, idempotencyKey: plan.key },
      );
      yield* verifyPricing(before, yield* support(session), plan, receipt, true);
    }
    while (policy.writes.length) {
      yield* check;
      const [write] = policy.writes;
      const expectedGeneration = policy.generation;
      const idempotencyKey = yield* digest([tenantId, currencyActions.seller, expectedGeneration, write]);
      const revisionId = globalThis.crypto.randomUUID();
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
      const receipt = yield* executeAdministerPurchaseCurrencyPolicyWithAuthorization(
        payload,
        Redacted.value(grant.credential),
        globalThis.crypto.randomUUID(),
        { ...grant.options, idempotencyKey },
      );
      if (
        !receipt.changed ||
        receipt.generation !== expectedGeneration + 1 ||
        !receipt.revisionIds.includes(revisionId)
      )
        return yield* conflict();
      const fresh = yield* observe;
      if (
        fresh.generation !== receipt.generation ||
        JSON.stringify(fresh.writes) !== JSON.stringify(policy.writes.slice(1))
      )
        return yield* conflict();
      policy = fresh;
    }
    const final = yield* observe;
    const current = yield* support(session);
    if (
      final.generation !== policy.generation ||
      final.writes.length ||
      !current ||
      !(plan?.supportedCurrencies ?? before?.supportedCurrencies)?.every((code) =>
        current.supportedCurrencies.includes(code),
      )
    )
      return yield* conflict();
    yield* check;
    return 'verified' as const;
  });
export const saveCurrency = (session: Session, intent: CurrencySaveIntent) =>
  saveWithCurrencyPolicy(intent, {
    preflight: () =>
      session.tenantId === tenantId && session.legalEntityId === legalEntityId
        ? Effect.succeed(session)
        : Effect.fail('forbidden' as const),
    configure: (bound, request) =>
      Effect.gen(function* () {
        const { catalog, rows, revision } = yield* snapshot(bound, request);
        const { command } = request;
        return yield* configureIfChanged(
          request,
          catalog,
          rows,
          Effect.gen(function* () {
            const payload = yield* Schema.decodeUnknownEffect(ManageMarketsPayloadSchema)({
              command,
              expectedRevision: revision,
            });
            const grant = yield* bound.gateway('merchandise');
            const result = yield* executeManageMarketsWithAuthorization(
              payload,
              Redacted.value(grant.credential),
              globalThis.crypto.randomUUID(),
              { ...grant.options, idempotencyKey: yield* digest([tenantId, legalEntityId, command]) },
            );
            return Schema.is(ActionProposalAcceptedSchema)(result) ? ('proposed' as const) : result.marketRevision;
          }),
        );
      }).pipe(Effect.mapError((error) => (error === 'conflict' ? ('conflict' as const) : ('unavailable' as const)))),
    read,
    reconcileAndVerify: (bound, { settings }) =>
      reconcile(bound, intent, settings.revision, settings.currency).pipe(
        Effect.mapError(() => 'unavailable' as const),
      ),
  });

// @rstest-environment happy-dom
// The market currency in "Sortiment a ceník": the section asks the Shell once whether this session's currency save
// would pass, offers the consent only on yes, and names the owner state a refused save needs instead of "the market
// changed". The section runs under its real i18n, router and browser runtime; only the servers are in process.
import { acted, buttons, settle, unmountAll, waitUntil } from '@app/admin-ui/testing/module-ui';
import { MarketSettingsSchema } from '@app/merchandise-storefront-contracts/market-offers';
import { RecordsApi, RecordsResponseSchema } from '@app/merchandise/apis/records';
import {
  browserNetwork,
  networkIdle,
  pinTestDocument,
  serveApi,
  shellGatewayIssuer,
} from '@app/shared-contracts/testing/http-double';
import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { Deferred, Effect, Layer, Option, Schema, Result } from 'effect';
import { constVoid } from 'effect/Function';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it } from 'effect-rstest';
import { MarketDefinitionSchema } from '../../shared/market-contracts.ts';
import { AssortmentSection } from '../../src/market-admin/assortment-section.tsx';
import { marketExceptionsData } from '../../src/market-admin/page-data.ts';
import { moduleText, mountInRoute } from '../support/module-ui.ts';

const czech = moduleText('cs');
const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '33333333-3333-4333-8333-333333333333';
const marketId = '30000000-0000-4000-8000-000000000001';

const settings = Schema.decodeUnknownSync(MarketSettingsSchema)({
  currency: 'PLN',
  exceptionCounts: { notOffered: 0, offered: 0 },
  exchangeRate: '0.17',
  marketCode: 'PL-B2C',
  marketId,
  offerMode: 'SELECTED_PRODUCTS',
  revision: 2,
  roundingMinor: 1,
  updatedAt: '2026-12-16T23:06:29.018Z',
});

const market = Schema.decodeUnknownSync(MarketDefinitionSchema)({
  channels: ['B2C'],
  definitionRevisionRef: {
    moduleId: 'commerce.market-catalog',
    resourceId: '66666666-6666-4666-8666-666666666666',
    resourceType: 'commerce.market-catalog.market-definition-revision',
    tenantId,
  },
  effectivePeriod: { startsAt: '2026-01-01T00:00:00.000Z' },
  jurisdictions: [{ code: 'PL', kind: 'COUNTRY' }],
  lifecycle: 'ACTIVE',
  marketCode: 'PL_B2C',
  marketRef: {
    moduleId: 'commerce.market-catalog',
    resourceId: marketId,
    resourceType: 'commerce.market-catalog.market',
    tenantId,
  },
  purpose: 'Polish retail commerce',
  revision: 1,
  sellingLegalEntityRef: {
    moduleId: 'core.identity',
    resourceId: legalEntityId,
    resourceType: 'core.identity.legal-entity',
    tenantId,
  },
  supportedLocales: ['pl-PL'],
});

const records = Schema.decodeUnknownSync(RecordsResponseSchema)({
  actorPrincipalRef: { principalId: '20000000-0000-4000-8000-000000000002', tenantId },
  canManageMarkets: true,
  canWrite: true,
  indicators: { lowStockCount: 0, openOrderValueMinor: 0, orderCount: 0, productCount: 0, stockValueMinor: 0 },
  marketExceptions: { items: [], marketId, total: 0 },
  markets: [Schema.encodeSync(MarketSettingsSchema)(settings)],
  movements: [],
  orders: [],
  products: [],
  revision: 3,
});

let pause: Effect.Effect<void> = Effect.void;
const queries: unknown[] = [];
const payloads: unknown[] = [];
const asked = { authority: 0, saves: 0 };
let authorityStatus = 204;
let saveAnswer: () => HttpServerResponse.HttpServerResponse;

const OwnerRecordsApi = RecordsApi.prefix('/merchandise-api');
const network = browserNetwork(
  HttpRouter.add(
    'POST',
    '/shell-super-app-api/market-currency/eligible',
    Effect.gen(function* eligibility() {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const query = yield* request.json.pipe(Effect.orDie);
      queries.push(query);
      const decoded = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ candidate: Schema.optionalKey(Schema.String) }),
      )(query).pipe(Effect.result);
      if (Result.isFailure(decoded)) {
        return HttpServerResponse.empty({ status: 400 });
      }
      const { candidate } = decoded.success;
      const supported = candidate === 'USD';
      if (supported) {
        yield* pause;
      }
      const answer = {
        additions: supported ? ['USD'] : [],
        currencies: supported ? ['CZK', 'EUR', 'PLN', 'USD'] : ['CZK', 'EUR', 'PLN'],
        defaultCurrency: 'CZK',
        retained: [{ currency: 'PLN', eligible: true, marketId }],
      };
      if (candidate === undefined) {
        return HttpServerResponse.jsonUnsafe(answer);
      }
      return HttpServerResponse.jsonUnsafe({
        ...answer,
        candidate: { code: candidate, status: supported ? 'consent-required' : 'ineligible' },
      });
    }),
  ),
  shellGatewayIssuer({ merchandise: '/merchandise-api' }).application,
  serveApi(
    OwnerRecordsApi,
    HttpApiBuilder.group(OwnerRecordsApi, 'records', (group) => group.handle('execute', () => Effect.succeed(records))),
  ),
  HttpRouter.add(
    'POST',
    '/shell-super-app-api/market-currency/authority',
    Effect.sync(() => {
      asked.authority += 1;
      return HttpServerResponse.empty({ status: authorityStatus });
    }),
  ),
  HttpRouter.add(
    'POST',
    '/shell-super-app-api/market-currency/save',
    Effect.gen(function* save() {
      payloads.push(yield* (yield* HttpServerRequest.HttpServerRequest).json.pipe(Effect.orDie));
      asked.saves += 1;
      return saveAnswer();
    }),
  ),
);

const mount = Effect.gen(function* mountSection() {
  yield* pinTestDocument;
  marketExceptionsData.invalidate();
  yield* mountInRoute(
    <AssortmentSection
      currencyEligible
      input={{ legalEntityId, marketId, tenantId }}
      market={market}
      onAwaitingApproval={constVoid}
      onDone={constVoid}
      records={records}
      recordsFailed={false}
      refreshSettings={Effect.void}
    />,
    { url: '/cs/eshopy/test' },
  );
  yield* waitUntil(() => asked.authority > 0);
  yield* networkIdle;
  yield* settle;
});

const consent = () => document.querySelector<HTMLInputElement>('#market-pricing-consent');
const ownerOnly = () => document.querySelector('#market-pricing-currency-hint');

beforeEach(() => {
  asked.authority = 0;
  asked.saves = 0;
  pause = Effect.void;
  queries.length = 0;
  payloads.length = 0;
  authorityStatus = 204;
  saveAnswer = () => HttpServerResponse.empty({ status: 500 });
});

afterEach(unmountAll);

const typeCurrency = (code: string) =>
  acted(() => {
    const field = Option.getOrThrow(
      Option.fromNullOr(document.querySelector<HTMLInputElement>('input[maxlength="3"]')),
    );
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, code);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
describe('market currency access', () => {
  it.live('a superseded candidate cannot be selected when its owner response arrives late', () =>
    Effect.gen(function* stale() {
      yield* Layer.build(network);
      const gate = yield* Deferred.make<boolean>();
      pause = Effect.asVoid(Deferred.await(gate));
      yield* mount;
      yield* typeCurrency('USD');
      yield* waitUntil(() => queries.length === 2);
      expect(document.body.textContent).toContain(czech('commerce-market-catalog.form.currencyLoading'));
      yield* typeCurrency('ZZZ');
      yield* Deferred.succeed(gate, true);
      yield* networkIdle;
      yield* settle;
      expect(buttons('Použít USD')).toHaveLength(0);
      expect(document.querySelector('option[value="USD"]')).toBeNull();
      expect(consent()?.disabled).toBe(true);
    }),
  );

  it.live('keeps AKROS pricing, rejects unsupported input and retries only the consented fourth currency', () =>
    Effect.gen(function* fourth() {
      yield* Layer.build(network);
      yield* mount;
      expect(queries).toEqual([{ marketId }]);
      expect(document.querySelector('select')?.value).toBe('PLN');
      yield* typeCurrency('zzz');
      yield* waitUntil(() =>
        document.body.textContent.includes(czech('commerce-market-catalog.form.currencyUnsupported')),
      );
      expect(consent()?.disabled).toBe(true);
      expect(asked.saves).toBe(0);
      yield* typeCurrency('usd');
      yield* waitUntil(() => buttons('Použít USD').length > 0);
      expect(queries.at(-1)).toEqual({ candidate: 'USD', marketId });
      yield* acted(() => buttons('Použít USD')[0]?.click());
      yield* settle;
      expect(buttons('Uložit')[0]?.disabled).toBe(true);
      yield* acted(() => consent()?.click());
      saveAnswer = () => HttpServerResponse.jsonUnsafe({ revision: 3, status: 'incomplete' });
      yield* acted(() => buttons('Uložit')[0]?.click());
      yield* waitUntil(() => asked.saves === 1);
      yield* networkIdle;
      yield* settle;
      saveAnswer = () => HttpServerResponse.jsonUnsafe({ revision: 4, status: 'verified' });
      yield* acted(() => buttons('Uložit')[0]?.click());
      yield* waitUntil(() => asked.saves === 2);
      yield* networkIdle;
      expect(payloads).toMatchObject(
        [2, 3].map((expectedRevision) => ({
          command: { currency: 'USD', expectedRevision, marketId },
          consent: 'extend-tenant-support-and-reconcile-seller',
        })),
      );
    }),
  );

  it.live('a person the save would refuse sees the currency read-only, who may change it, and no consent', () =>
    Effect.gen(function* refused() {
      yield* Layer.build(network);
      for (const status of [403, 503]) {
        authorityStatus = status;
        asked.authority = 0;
        yield* mount;
        expect(asked.authority).toBe(1);
        expect(consent()).toBeNull();
        expect(ownerOnly()?.textContent).toBe(czech('commerce-market-catalog.detail.assortment.currencyOwnerOnly'));
        const currency = document.querySelector('[aria-describedby="market-pricing-currency-hint"]');
        expect(currency?.closest('[data-disabled]')).not.toBeNull();
        yield* Effect.sync(unmountAll);
      }
    }),
  );

  it.live('a person the save accepts is offered the consent, after one question per page', () =>
    Effect.gen(function* allowed() {
      yield* Layer.build(network);
      yield* mount;
      expect(asked.authority).toBe(1);
      expect(consent()).not.toBeNull();
      expect(ownerOnly()).toBeNull();
    }),
  );

  it.live('a refused currency save names the market state to put right, not a change by someone else', () =>
    Effect.gen(function* conflict() {
      yield* Layer.build(network);
      saveAnswer = () => HttpServerResponse.jsonUnsafe({ reason: 'market-inactive' }, { status: 409 });
      yield* mount;
      yield* acted(() => Option.getOrThrow(Option.fromNullOr(consent())).click());
      const [save] = buttons('Uložit');
      yield* acted(() => save?.click());
      const reason = czech('commerce-market-catalog.detail.assortment.currencyReview.market-inactive', {
        code: 'PL_B2C',
        currency: 'PLN',
      });
      yield* waitUntil(() => document.body.textContent.includes(reason));
      yield* networkIdle;
      yield* settle;
      expect(asked.saves).toBe(1);
      expect(document.body.textContent).not.toContain(czech('commerce-market-catalog.failures.conflict'));
    }),
  );
});

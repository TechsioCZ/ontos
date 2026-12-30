import { nativeHttpScenario } from './support/native-http-platform.mts';
import { withFixtureStaffWriters } from '@app/core-runtime/testing/staff-writers';

import { bootstrapInternalC14PricingSourceAuthority } from '@app/pricing/testing/c14-source-authority-bootstrap';
import { PriceGroupRefSchema } from '@app/price-group-catalog/resources/price-group';
import { SymmyJobStatusResponseSchema } from '@app/symmy-integration/api/symmy-job-status';

import { assert, expect, it } from 'effect-rstest';
import { Clock, Config, DateTime, Duration, Effect, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

import { bootstrapInternalC14PricingRouteInputs } from './support/symmy-c14-pricing-routes-inputs.mts';
import { decodeInternalC14PriceGrantFor } from './support/symmy-c14-pricing-routes-plan.mts';
import {
  internalC14CurrentGroupLeadTime as groupScheduleLeadTime,
  makeInternalC14PricingRouteFixture,
} from './support/symmy-c14-pricing-routes-runtime.mts';
import { SymmyC14ProductFixtureUnavailable } from './support/symmy-c14-product-runtime.mts';

const pricingFixturePurpose = 'implementation-1096-registered-workload-gateway';
const waitUntil = Effect.fn('InternalC14PricingRoutes.waitUntil')(function* waitUntil(
  at: Parameters<typeof DateTime.toEpochMillis>[0],
) {
  const remaining = DateTime.toEpochMillis(at) - DateTime.toEpochMillis(yield* DateTime.now);
  if (remaining > 0) {
    yield* Effect.sleep(Duration.millis(remaining));
  }
});

const admitted = Schema.Struct({
  jobId: SymmyJobStatusResponseSchema.members[0].fields.jobId,
  status: Schema.Literal('queued'),
});
const statusSchema = Schema.Struct({
  jobId: SymmyJobStatusResponseSchema.members[0].fields.jobId,
  status: Schema.String,
});
const projectionSchema = Schema.Struct({
  priceLists: Schema.Array(Schema.Struct({ priceGroupRef: PriceGroupRefSchema })),
});
const observe = <A, E, R>(reason: string, read: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  Effect.gen(function* observeNativeResult() {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const value = yield* read;
      if (done(value)) {
        return value;
      }
      yield* Effect.sleep(Duration.millis(250));
    }
    return yield* new SymmyC14ProductFixtureUnavailable({ message: reason });
  });

/** One public price list. The route fills in everything else: contract, fence, reasons, identities and sources. */
const publicList = (list: {
  readonly businessCode: string;
  readonly code: string;
  readonly effectiveFrom: string;
  readonly prices: readonly unknown[];
  readonly purpose: string;
}) => ({
  businessCode: list.businessCode,
  code: list.code,
  description: 'INTERNAL_C14 actual native Price Group receiving proof',
  effectiveFrom: list.effectiveFrom,
  name: `Internal ${list.businessCode}`,
  prices: list.prices,
  purpose: list.purpose,
});
const publicPrice = (input: {
  readonly at: string;
  readonly marketId: string;
  readonly selection: { readonly productRef: Schema.Json; readonly variantRef: Schema.Json };
  readonly unitRef: Schema.Json;
}) => ({
  amount: '25',
  commercialScope: { channelId: 'B2C', marketId: input.marketId },
  currencyCode: 'CZK',
  effectiveFrom: input.at,
  productRef: input.selection.productRef,
  unitBasis: { quantity: '1', unitRef: input.unitRef },
  variantRef: input.selection.variantRef,
});
const pricesPath = '/api/symmy/v1/price-lists/prices/batch';
const nativePriceListRoutesScenario = Effect.gen(function* nativePriceListRoutes() {
  const size = yield* Config.Int('ONTOS_PRICE_BENCH_PRICES').pipe(Config.withDefault(1000));
  expect(size).toBeGreaterThan(0);
  const fixture = yield* makeInternalC14PricingRouteFixture({ includeProducts: true });
  const client = yield* HttpClient.HttpClient;
  const headers = { 'x-api-key': Redacted.value(fixture.key.secret) };
  const submit = (idempotencyKey: string, priceLists: readonly unknown[]) =>
    Effect.gen(function* submitPriceLists() {
      const response = yield* client.post(`${fixture.shell.baseUrl}/api/symmy/v1/price-lists/batch-upsert`, {
        body: yield* HttpBody.json({ priceLists }),
        headers: { ...headers, 'idempotency-key': idempotencyKey },
      });
      expect(response.status).toBe(202);
      return yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(admitted)));
    });
  const firstEffectiveAt = DateTime.add(yield* DateTime.now, groupScheduleLeadTime);
  const groupLists = [
    publicList({
      businessCode: 'INTERNAL_C14_PRICE_GROUP_A',
      code: fixture.firstRecordId,
      effectiveFrom: DateTime.formatIso(firstEffectiveAt),
      prices: [],
      purpose: 'Explicit INTERNAL_C14 source group pricing',
    }),
  ] as const;
  const receipt = yield* submit('INTERNAL_C14_PRICE_GROUPS', groupLists);
  const readStatus = (jobId: string) =>
    Effect.gen(function* actualJobStatus() {
      const response = yield* client.get(`${fixture.shell.baseUrl}/api/symmy/v1/jobs/${jobId}`, {
        headers,
      });
      expect(response.status).toBe(200);
      return yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(statusSchema)));
    });
  const completed = yield* observe(
    'Actual Price Groups did not settle',
    readStatus(receipt.jobId),
    (value) => value.status.startsWith('completed_') || value.status === 'blocked' || value.status === 'indeterminate',
  );
  expect(completed.status).toBe('completed_all');
  const inputs = yield* bootstrapInternalC14PricingRouteInputs(fixture);
  yield* Effect.logInfo({ phase: 'pricing-groups-and-inputs-ready' });
  expect(inputs.readiness.evidence).toBeDefined();
  yield* waitUntil(firstEffectiveAt);
  const projection = yield* client.get(`${fixture.shell.baseUrl}/api/symmy/v1/price-lists?limit=1&offset=0`, {
    headers,
  });
  const {
    priceLists: [group],
  } = yield* projection.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(projectionSchema)));
  assert.isOk(group);
  const originalGroupRef = group.priceGroupRef;
  const priceFacts = {
    marketId: inputs.market.marketRef.resourceId,
    selection: inputs.readiness.selection,
    unitRef: inputs.unit.unit,
  };
  const selectedAt = DateTime.formatIso(yield* DateTime.now);
  const batchPrice = { ...publicPrice({ ...priceFacts, at: selectedAt }), operation: 'DEFINE' };
  const grant = yield* decodeInternalC14PriceGrantFor({
    effectiveFrom: selectedAt,
    groupRef: originalGroupRef,
    marketId: inputs.market.marketRef.resourceId,
    selection: inputs.readiness.selection,
    sellingLegalEntityId: fixture.legalEntityId,
    unitRef: inputs.unit.unit,
    verifiedAt: selectedAt,
  });
  expect(
    yield* bootstrapInternalC14PricingSourceAuthority({
      benchmarkQuantityCount: size,
      grant,
      legalEntityId: fixture.legalEntityId,
      operatorPrincipalId: fixture.integration.issuerPrincipalId,
      operatorProviderUserId: fixture.shell.providerUserId,
      ownedDatabase: fixture.isolated,
      purpose: pricingFixturePurpose,
      runtimeConnectionString: Redacted.make(fixture.isolated.connections.runtime.connectionString),
      tenantId: fixture.tenantId,
    }),
  ).toEqual({ outcome: 'STORED' });
  const prices = Array.from({ length: size }, (_, i) => ({
    ...batchPrice,
    unitBasis: { ...batchPrice.unitBasis, quantity: String(i + 1) },
  }));
  const body = yield* HttpBody.json({ priceGroupRef: originalGroupRef, prices });
  const progress = fixture.admin<{
    failedProducts: number;
    jobs: number;
    products: number;
    settled: number;
    writes: number;
  }>`select count(distinct j.job_id) filter(where j.route_key='priceListPricesBatch')::int jobs,
  count(*) filter(where j.route_key='priceListPricesBatch' and e.state='settled')::int settled,
  count(*) filter(where j.route_key='productsBatch' and e.state='settled')::int products,
  count(*) filter(where j.route_key='productsBatch' and e.state='settled' and e.outcome->>'status' is distinct from 'accepted_change')::int as "failedProducts",
  (select count(*)::int from pricing.prices) writes from symmy_integration.import_jobs j left join symmy_integration.job_effects e using(job_id)`;
  const start = yield* Clock.currentTimeMillis;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const sent = yield* Clock.currentTimeMillis;
    const response = yield* client.post(`${fixture.shell.baseUrl}${pricesPath}`, {
      body,
      headers: { ...headers, 'idempotency-key': 'bench-prices' },
    });
    yield* response.text;
    yield* Effect.logInfo({
      attempt,
      bytes: body.contentLength,
      elapsedMs: (yield* Clock.currentTimeMillis) - sent,
      progress: yield* progress,
      runnerPeakKiB: process.resourceUsage().maxRSS,
      status: response.status,
    });
    if (response.status !== 503 || attempt === 5) {
      expect(response.status).toBe(202);
      break;
    }
  }
  const admittedAt = yield* Clock.currentTimeMillis;
  const admission =
    yield* fixture.admin`select count(*)::int units,avg(extract(epoch from (a.completed_at-a.started_at)))*1000 mean_ms from symmy_integration.import_jobs j join core.action_invocations a on j.admission_invocation_id=a.action_invocation_id where j.route_key='priceListPricesBatch'`;
  yield* Effect.logInfo({ admission });
  let submittedAt = 0;
  let productMs = 0;
  let drainMs = 0;
  while (!productMs || !drainMs) {
    yield* Effect.sleep('500 millis');
    const [row] = yield* progress;
    assert.isOk(row);
    if (row.settled >= size && !drainMs) {
      expect(row.writes).toBe(size);
      drainMs = (yield* Clock.currentTimeMillis) - admittedAt;
    }
    if (row.products && !productMs) {
      expect(row.failedProducts).toBe(0);
      productMs = (yield* Clock.currentTimeMillis) - submittedAt;
    }
    if (!submittedAt && row.writes >= size / 2) {
      submittedAt = yield* Clock.currentTimeMillis;
      const small = yield* client.post(`${fixture.shell.baseUrl}/api/symmy/v1/products/batch`, {
        body: yield* HttpBody.json({
          products: [
            {
              identifier: { type: 'erpId', value: 'REGULAR' },
              name: 'Regular product',
              variants: [{ identifier: { type: 'variantId', value: 'REGULAR-V' } }],
            },
          ],
        }),
        headers: { ...headers, 'idempotency-key': 'bench-small' },
      });
      yield* small.text;
      expect(small.status).toBe(202);
    }
  }
  yield* Effect.logInfo({
    admissionMs: admittedAt - start,
    drainMs,
    productMs,
    runnerPeakKiB: process.resourceUsage().maxRSS,
    size,
  });
});

it.layer(nativeHttpScenario, { excludeTestServices: true })((suite) => {
  suite.effect(
    'measures price admission, owner writes and a mid-load product',
    () => withFixtureStaffWriters(Effect.scoped(nativePriceListRoutesScenario)),
    4 * 60 * 60 * 1000,
  );
});

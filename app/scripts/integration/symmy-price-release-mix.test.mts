// Two releases of the Symmy job worker meet over one job of Prices, each in its own process, with the real Shell,
// Pricing and PostgreSQL between them. One sends a call and dies without its answer; the other ends the job.
import { fileURLToPath } from 'node:url';

import { withFixtureStaffWriters } from '@app/core-runtime/testing/staff-writers';
import { bootstrapInternalC14PricingSourceAuthority } from '@app/pricing/testing/c14-source-authority-bootstrap';
import { PriceGroupRefSchema } from '@app/price-group-catalog/resources/price-group';
import { SymmyJobStatusResponseSchema } from '@app/symmy-integration/api/symmy-job-status';
import { DateTime, Duration, Effect, Option, Redacted, Schedule, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';
import { assert, expect, it } from 'effect-rstest';

import { nativeHttpScenario } from './support/native-http-platform.mts';
import type { InternalC14PriceLoss } from './support/symmy-c14-pricing-routes-barrier.mts';
import { bootstrapInternalC14PricingRouteInputs } from './support/symmy-c14-pricing-routes-inputs.mts';
import { decodeInternalC14PriceGrantFor } from './support/symmy-c14-pricing-routes-plan.mts';
import {
  internalC14CurrentGroupLeadTime,
  makeInternalC14PricingRouteFixture,
} from './support/symmy-c14-pricing-routes-runtime.mts';
import {
  awaitDeliveryAttemptSettled,
  buildProductWorker,
  expireCrashedWorkerLeases,
  startProductWorker,
  SymmyC14ProductFixtureUnavailable,
} from './support/symmy-c14-product-runtime.mts';

const bulkWorkerHost = fileURLToPath(new URL('support/symmy-c14-bulk-price-worker-host.mts', import.meta.url));
const singleAction = 'commerce.pricing.define-price';
const bulkAction = 'commerce.pricing.define-prices-bulk';
/** Pricing accepts a Price of these quantities; it holds one of any other, which its source was never granted. */
const grantedQuantities = 8;
const ungrantedQuantity = grantedQuantities + 1;

const { jobId: JobIdSchema } = SymmyJobStatusResponseSchema.members[0].fields;
const AdmittedSchema = Schema.Struct({ jobId: JobIdSchema, status: Schema.Literal('queued') });
const StatusSchema = Schema.Struct({ jobId: JobIdSchema, status: Schema.String });
const ListsSchema = Schema.Struct({
  priceLists: Schema.Array(Schema.Struct({ priceGroupRef: PriceGroupRefSchema })),
});
const isFinished = ({ status }: typeof StatusSchema.Type) => status.startsWith('completed_') || status === 'blocked';
const failed = (message: string) => new SymmyC14ProductFixtureUnavailable({ message });

interface PriceEffect {
  readonly effectId: string;
  readonly invocationId: string | null;
  readonly key: string | null;
  readonly quantity: string;
  readonly state: string;
  readonly status: string | null;
}

const releaseMixScenario = Effect.gen(function* releaseMix() {
  const fixture = yield* makeInternalC14PricingRouteFixture();
  const { admin, priceBarrier, tenantId } = fixture;
  const { priceLoss } = priceBarrier;
  const nextReleaseArtifact = yield* buildProductWorker(fixture.symmyContract, bulkWorkerHost);
  const artifacts = { next: nextReleaseArtifact, this: fixture.workerArtifact };
  const client = yield* HttpClient.HttpClient;
  const headers = { 'x-api-key': Redacted.value(fixture.key.secret) };
  const submit = Effect.fn('SymmyPriceReleaseMix.submit')(function* submit(
    path: string,
    idempotencyKey: string,
    body: Schema.Json,
  ) {
    const response = yield* client.post(`${fixture.shell.baseUrl}/api/symmy/v1/price-lists/${path}`, {
      body: yield* HttpBody.json(body),
      headers: { ...headers, 'idempotency-key': idempotencyKey },
    });
    if (response.status !== 202) {
      return yield* failed(`${idempotencyKey} was answered ${String(response.status)}: ${yield* response.text}`);
    }
    return (yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(AdmittedSchema)))).jobId;
  });
  const finish = (jobId: string, worker: { readonly diagnostic: Effect.Effect<string> }) =>
    client.get(`${fixture.shell.baseUrl}/api/symmy/v1/jobs/${jobId}`, { headers }).pipe(
      Effect.flatMap((response) => response.json),
      Effect.flatMap(Schema.decodeUnknownEffect(StatusSchema)),
      Effect.repeat({ schedule: Schedule.spaced('250 millis'), until: isFinished }),
      Effect.timeoutOrElse({
        duration: Duration.seconds(60),
        orElse: () =>
          Effect.all([worker.diagnostic, fixture.pricingOwner.diagnostic]).pipe(
            Effect.flatMap((text) => failed(`The job ${jobId} did not finish: ${text.join('; ')}`)),
          ),
      }),
    );
  const start = (release: keyof typeof artifacts, name: string) =>
    startProductWorker(
      artifacts[release],
      { ...fixture.environment, ONTOS_C14_WORKER_CLAIM_OWNER: `SYMMY_PRICE_MIX_${release}_${name}`.toUpperCase() },
      fixture.moduleKey.secret,
    );
  type Worker = Effect.Success<ReturnType<typeof start>>;
  const stop = ({ child }: Worker) => child.kill().pipe(Effect.andThen(Effect.result(child.exitCode)));
  /** The worker waits for an answer that never comes, so it is killed where it stands, as a crash leaves it. */
  const crash = Effect.fn('SymmyPriceReleaseMix.crash')(function* crash({ child }: Worker, jobId: string) {
    yield* child.kill({ killSignal: 'SIGKILL' });
    yield* Effect.result(child.exitCode);
    expect((yield* expireCrashedWorkerLeases(admin, { jobId, tenantId })).deliveries).toHaveLength(1);
  });
  const effectsOf = (jobId: string) =>
    admin<PriceEffect>`select e.effect_id::text as "effectId",e.owner_invocation_id::text as "invocationId",
        e.owner_call->>'idempotencyKey' as key,e.effect#>>'{intent,payload,identityKey,unitBasis,quantity}' as quantity,
        e.state,e.outcome->>'status' as status
      from symmy_integration.job_effects e
      where e.tenant_id=${tenantId} and e.job_id=${jobId} and e.effect_key='price-define'
      order by (e.effect#>>'{intent,payload,identityKey,unitBasis,quantity}')::numeric`;
  const written = Effect.fn('SymmyPriceReleaseMix.written')(function* written() {
    const [row] = yield* admin<{ readonly prices: number; readonly revisions: number }>`select
      (select count(*)::integer from pricing.prices where tenant_id=${tenantId}) as prices,
      (select count(*)::integer from pricing.price_revisions where tenant_id=${tenantId}) as revisions`;
    assert.isDefined(row);
    return row;
  });
  /** Every invocation Core holds of the Prices of a job, sent alone or in a call. */
  const invocationsOf = (jobId: string) =>
    admin<{ readonly action: string; readonly id: string; readonly status: string }>`
      select distinct i.action_invocation_id::text as id,i.action_key as action,i.status
      from symmy_integration.job_effects e join core.action_invocations i on i.tenant_id=e.tenant_id
        and i.idempotency_key in (e.effect_id::text,e.owner_call->>'idempotencyKey')
      where e.tenant_id=${tenantId} and e.job_id=${jobId} and e.effect_key='price-define'`;

  // A list that exists, and what its Prices refer to.
  const startsAt = DateTime.add(yield* DateTime.now, internalC14CurrentGroupLeadTime);
  const listJob = yield* submit('batch-upsert', 'PRICE_MIX_LIST', {
    priceLists: [
      {
        businessCode: 'INTERNAL_C14_PRICE_GROUP_A',
        code: fixture.firstRecordId,
        description: 'INTERNAL_C14 list of the release mix',
        effectiveFrom: DateTime.formatIso(startsAt),
        name: 'Internal release mix',
        prices: [],
        purpose: 'Explicit INTERNAL_C14 source group pricing',
      },
    ],
  });
  expect((yield* finish(listJob, fixture.worker)).status).toBe('completed_all');
  yield* stop(fixture.worker);
  const inputs = yield* bootstrapInternalC14PricingRouteInputs(fixture);
  const untilStart = DateTime.toEpochMillis(startsAt) - DateTime.toEpochMillis(yield* DateTime.now);
  yield* Effect.sleep(Duration.millis(Math.max(0, untilStart)));
  const lists = yield* client
    .get(`${fixture.shell.baseUrl}/api/symmy/v1/price-lists?limit=1&offset=0`, { headers })
    .pipe(
      Effect.flatMap((response) => response.json),
      Effect.flatMap(Schema.decodeUnknownEffect(ListsSchema)),
    );
  const [list] = lists.priceLists;
  assert.isDefined(list);
  const { priceGroupRef } = list;
  const effectiveFrom = DateTime.formatIso(yield* DateTime.now);
  const marketId = inputs.market.marketRef.resourceId;
  const { selection } = inputs.readiness;
  const unitRef = inputs.unit.unit;
  yield* bootstrapInternalC14PricingSourceAuthority({
    benchmarkQuantityCount: grantedQuantities,
    grant: yield* decodeInternalC14PriceGrantFor({
      effectiveFrom,
      groupRef: priceGroupRef,
      marketId,
      selection,
      sellingLegalEntityId: fixture.legalEntityId,
      unitRef,
      verifiedAt: effectiveFrom,
    }),
    legalEntityId: fixture.legalEntityId,
    operatorPrincipalId: fixture.integration.issuerPrincipalId,
    operatorProviderUserId: fixture.shell.providerUserId,
    ownedDatabase: fixture.isolated,
    purpose: 'implementation-1096-registered-workload-gateway',
    runtimeConnectionString: Redacted.make(fixture.isolated.connections.runtime.connectionString),
    tenantId,
  });

  /** A job whose Prices one release sends and never hears of, up to the crash of that release's worker. */
  const loseCall = Effect.fn('SymmyPriceReleaseMix.loseCall')(function* loseCall(
    release: keyof typeof artifacts,
    name: string,
    at: InternalC14PriceLoss,
    quantities: readonly number[],
  ) {
    const before = yield* written();
    yield* priceLoss.takeSends;
    const lost = yield* priceLoss.arm(at);
    const worker = yield* start(release, name);
    const jobId = yield* submit('prices/batch', `PRICE_MIX_${name}`, {
      priceGroupRef,
      prices: quantities.map((quantity) => ({
        amount: '25',
        commercialScope: { channelId: 'B2C', marketId },
        currencyCode: 'CZK',
        effectiveFrom,
        operation: 'DEFINE',
        productRef: selection.productRef,
        unitBasis: { quantity: String(quantity), unitRef },
        variantRef: selection.variantRef,
      })),
    });
    const send = yield* lost.pipe(
      Effect.timeoutOrElse({
        duration: Duration.seconds(60),
        orElse: () => worker.diagnostic.pipe(Effect.flatMap((text) => failed(`No Price was sent: ${text}`))),
      }),
    );
    // Pricing answered the request whose reply is lost, and never saw one lost on its way.
    expect(send, name).toEqual({
      bulk: release === 'next',
      status: at === 'reply' ? Option.some(200) : Option.none(),
    });
    yield* crash(worker, jobId);
    const left = yield* effectsOf(jobId);
    expect(
      left.map(({ quantity }) => Number(quantity)),
      name,
    ).toEqual([...quantities]);
    expect(
      left.some(({ state }) => state === 'settled'),
      name,
    ).toBe(false);
    expect(yield* invocationsOf(jobId), name).toHaveLength(at === 'reply' ? 1 : 0);
    return { before, jobId, left };
  });

  // This release ends the calls of the next one, as after a rollback: a reply that is lost, with one Price Pricing held
  // among three it wrote, and a request that never arrived.
  for (const { at, name, quantities } of [
    { at: 'reply', name: 'REPLY', quantities: [1, 2, 3, ungrantedQuantity] },
    { at: 'request', name: 'REQUEST', quantities: [4, 5] },
  ] as const) {
    const { before, jobId, left } = yield* loseCall('next', name, at, quantities);
    const [first] = left;
    assert.isDefined(first);
    expect(first.key, name).not.toBeNull();
    const worker = yield* start('this', name);
    const { status } = yield* finish(jobId, worker);
    yield* stop(worker);
    const accepted = quantities.filter((quantity) => quantity <= grantedQuantities).length;
    expect(status, name).toBe(accepted === quantities.length ? 'completed_all' : 'completed_partial');
    // One invocation holds every Price, each written once and each with its own answer.
    const invocations = yield* invocationsOf(jobId);
    expect(
      invocations.map(({ action, status: ended }) => [action, ended]),
      name,
    ).toEqual([[bulkAction, 'succeeded']]);
    expect(yield* effectsOf(jobId), name).toEqual(
      left.map(({ effectId, quantity }) => ({
        effectId,
        invocationId: invocations[0]?.id,
        key: first.key,
        quantity,
        state: 'settled',
        status: Number(quantity) <= grantedQuantities ? 'accepted_change' : 'unresolved',
      })),
    );
    expect(yield* written(), name).toEqual({
      prices: before.prices + accepted,
      revisions: before.revisions + accepted,
    });
    // The same call went out twice, and nothing went alone.
    expect(
      (yield* priceLoss.takeSends).map(({ bulk }) => bulk),
      name,
    ).toEqual([true, true]);
  }

  // A pin that does not match the request the owner got proves nothing: nothing is sent, and nothing ends.
  const wrong = yield* loseCall('next', 'WRONG_HASH', 'reply', [6, 7]);
  const [tampered] = wrong.left;
  assert.isDefined(tampered);
  const [pinned] = yield* admin<{ readonly hash: string }>`select owner_request_hash as hash
    from symmy_integration.job_effects where tenant_id=${tenantId} and effect_id=${tampered.effectId}`;
  assert.isDefined(pinned);
  const pinHash = (hash: string) => admin`update symmy_integration.job_effects set owner_request_hash=${hash}
    where tenant_id=${tenantId} and effect_id=${tampered.effectId}`;
  yield* pinHash('b'.repeat(64));
  yield* priceLoss.takeSends;
  const refusing = yield* start('this', 'WRONG_HASH');
  yield* awaitDeliveryAttemptSettled(admin, { jobId: wrong.jobId, tenantId });
  yield* stop(refusing);
  expect(yield* priceLoss.takeSends).toEqual([]);
  expect(
    (yield* effectsOf(wrong.jobId)).map(({ invocationId, state, status }) => [state, status, invocationId]),
  ).toEqual([
    ['indeterminate', null, null],
    ['indeterminate', null, null],
  ]);
  yield* pinHash(pinned.hash);
  yield* expireCrashedWorkerLeases(admin, { jobId: wrong.jobId, tenantId });
  const mended = yield* start('this', 'MENDED_HASH');
  expect((yield* finish(wrong.jobId, mended)).status).toBe('completed_all');
  yield* stop(mended);
  expect(yield* invocationsOf(wrong.jobId)).toHaveLength(1);
  expect((yield* written()).prices).toBe(wrong.before.prices + 2);

  // The other way round: a Price this release sent alone is ended alone by the next one, from the reply Pricing kept.
  const alone = yield* loseCall('this', 'ALONE', 'reply', [8]);
  expect(alone.left.map(({ key }) => key)).toEqual([null]);
  const next = yield* start('next', 'ALONE');
  expect((yield* finish(alone.jobId, next)).status).toBe('completed_all');
  yield* stop(next);
  expect((yield* invocationsOf(alone.jobId)).map(({ action, status }) => [action, status])).toEqual([
    [singleAction, 'succeeded'],
  ]);
  expect((yield* effectsOf(alone.jobId)).map(({ key, status }) => [key, status])).toEqual([[null, 'accepted_change']]);
  expect((yield* priceLoss.takeSends).some(({ bulk }) => bulk)).toBe(false);
  expect((yield* written()).prices).toBe(alone.before.prices + 1);
});

it.layer(nativeHttpScenario, { excludeTestServices: true })((suite) => {
  suite.effect(
    'ends a price call another release sent, with one invocation and one write of each Price',
    () => withFixtureStaffWriters(Effect.scoped(releaseMixScenario)),
    900_000,
  );
});

// Two releases of the Symmy job worker meet over one job of Prices, each in its own process, with the real Shell,
// Pricing and PostgreSQL between them. One sends a call and dies without its answer; the other ends the job.
import { fileURLToPath } from 'node:url';

import { withFixtureStaffWriters } from '@app/core-runtime/testing/staff-writers';
import { bootstrapInternalC14PricingSourceAuthority } from '@app/pricing/testing/c14-source-authority-bootstrap';
import { PriceGroupRefSchema } from '@app/price-group-catalog/resources/price-group';
import { SymmyJobStatusResponseSchema } from '@app/symmy-integration/api/symmy-job-status';
import { ConfigProvider, DateTime, Duration, Effect, Layer, Option, Redacted, Schedule, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';
import { assert, expect, it } from 'effect-rstest';

import { symmyJobRetryPolicy } from '../../verticals/symmy-integration/src/services/symmy-worker-identity.service.ts';
import { ApplicationCompositionAuthorityAdminDatabaseLive } from '../application-composition-authority-publication.mts';
import { settleDeadSymmyJobs } from '../demo/symmy-demo-dead-job-settlement.mts';
import { nativeHttpScenario } from './support/native-http-platform.mts';
import type { InternalC14PriceLoss } from './support/symmy-c14-pricing-routes-barrier.mts';
import { bootstrapInternalC14PricingRouteInputs } from './support/symmy-c14-pricing-routes-inputs.mts';
import { decodeInternalC14PriceGrantFor } from './support/symmy-c14-pricing-routes-plan.mts';
import {
  internalC14CurrentGroupLeadTime,
  makeInternalC14PricingRouteFixture,
} from './support/symmy-c14-pricing-routes-runtime.mts';
import {
  buildProductWorker,
  expireCrashedWorkerLeases,
  startProductWorker,
  SymmyC14ProductFixtureUnavailable,
} from './support/symmy-c14-product-runtime.mts';

const recoveryWorkerHost = fileURLToPath(new URL('support/symmy-c14-price-recovery-worker-host.mts', import.meta.url));
const singleAction = 'commerce.pricing.define-price';
const bulkAction = 'commerce.pricing.define-prices-bulk';
/** Pricing accepts a Price of these quantities; it holds one of any other, which its source was never granted. */
const grantedQuantities = 10;
const lastAttempt = symmyJobRetryPolicy.maxAttempts;
const ungrantedQuantity = grantedQuantities + 1;

const { jobId: JobIdSchema } = SymmyJobStatusResponseSchema.members[0].fields;
const AdmittedSchema = Schema.Struct({ jobId: JobIdSchema, status: Schema.Literal('queued') });
const StatusSchema = Schema.Struct({ jobId: JobIdSchema, status: Schema.String });
const ListsSchema = Schema.Struct({
  priceLists: Schema.Array(Schema.Struct({ priceGroupRef: PriceGroupRefSchema })),
});
const isFinished = ({ status }: typeof StatusSchema.Type) => status.startsWith('completed_') || status === 'blocked';
const failed = (message: string) => new SymmyC14ProductFixtureUnavailable({ message });
/** What the scenario does next, so that a run that stands still says where. */
const phase = (name: string) => Effect.logInfo({ event: 'symmy-price-release-mix', phase: name });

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
  const previousArtifact = yield* buildProductWorker(fixture.symmyContract, recoveryWorkerHost);
  const artifacts = { previous: previousArtifact, this: fixture.workerArtifact };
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
  /** A worker that ignores its stop signal is killed, so that it fails here and not as a fixture that never closes. */
  const stop = ({ child, diagnostic }: Worker) =>
    child.kill().pipe(
      Effect.andThen(Effect.result(child.exitCode)),
      Effect.timeoutOrElse({
        duration: Duration.seconds(30),
        orElse: () =>
          child.kill({ killSignal: 'SIGKILL' }).pipe(
            Effect.andThen(diagnostic),
            Effect.flatMap((text) => failed(`A worker did not stop: ${text}`)),
          ),
      }),
    );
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
    yield* phase(`${name}: sending with the ${release} release, losing the ${at}`);
    const before = yield* written();
    yield* priceLoss.takeSends;
    const { lost, release: endLostRequest } = yield* priceLoss.arm(at);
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
      bulk: release === 'this',
      status: at === 'reply' ? Option.some(200) : Option.none(),
    });
    yield* crash(worker, jobId);
    // Only now: its worker is dead, so the end of the held request tells nobody anything.
    yield* endLostRequest;
    yield* phase(`${name}: ending`);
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

  // The release before this one ends the calls of this one after a rollback: a lost reply, with one Price Pricing held
  // among three it wrote, and a request that never arrived.
  for (const { at, name, quantities } of [
    { at: 'reply', name: 'REPLY', quantities: [1, 2, 3, ungrantedQuantity] },
    { at: 'request', name: 'REQUEST', quantities: [4, 5] },
  ] as const) {
    const { before, jobId, left } = yield* loseCall('this', name, at, quantities);
    const [first] = left;
    assert.isDefined(first);
    expect(first.key, name).not.toBeNull();
    const worker = yield* start('previous', name);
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

  const deliveryOf = (jobId: string) =>
    admin<{ readonly attempts: number; readonly id: string; readonly status: string }>`
      select d.outbox_delivery_id::text as id,d.attempts_count as attempts,d.status from core.outbox_deliveries d
      join core.outbox_messages m on m.outbox_message_id=d.outbox_message_id
      where m.tenant_id=${tenantId} and m.payload_json->>'jobId'=${jobId}
        and d.worker_key='integration.symmy.execute-symmy-job'`.pipe(
      Effect.flatMap(([row]) => Effect.fromNullishOr(row)),
    );
  /** The boot step that releases dead deliveries and settles their jobs. */
  const settleDead = Effect.gen(function* settleAsAdmin() {
    const adminDatabase = yield* Layer.build(ApplicationCompositionAuthorityAdminDatabaseLive);
    return yield* settleDeadSymmyJobs().pipe(Effect.provideContext(adminDatabase));
  }).pipe(
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: Duration.seconds(60),
      orElse: () => failed('The boot settlement of dead jobs did not end'),
    }),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({
        DATABASE_ADMIN_URL: fixture.isolated.connections.admin.connectionString,
        DATABASE_URL: fixture.isolated.connections.runtime.connectionString,
      }),
    ),
  );
  const endsOf = (jobId: string) =>
    effectsOf(jobId).pipe(
      Effect.map((effects) => effects.map(({ invocationId, state, status }) => ({ invocationId, state, status }))),
    );
  /** What two Prices end as that one committed call of their job wrote. */
  const expectWritten = Effect.fn('SymmyPriceReleaseMix.expectWritten')(function* expectWritten(
    jobId: string,
    pricesBefore: number,
  ) {
    const [call, ...others] = yield* invocationsOf(jobId);
    assert.isDefined(call);
    expect(others).toEqual([]);
    const end = { invocationId: call.id, state: 'settled', status: 'accepted_change' };
    expect(yield* endsOf(jobId)).toEqual([end, end]);
    expect((yield* written()).prices).toBe(pricesBefore + 2);
  });

  // A pin that does not match the request the owner got proves nothing, on the last attempt either: nothing is sent, and
  // nothing ends before the pin is mended. Then the settlement reads what Pricing committed.
  const wrong = yield* loseCall('this', 'WRONG_HASH', 'reply', [6, 7]);
  const [tampered] = wrong.left;
  assert.isDefined(tampered);
  const [pinned] = yield* admin<{ readonly hash: string }>`select owner_request_hash as hash
    from symmy_integration.job_effects where tenant_id=${tenantId} and effect_id=${tampered.effectId}`;
  assert.isDefined(pinned);
  const pinHash = (hash: string) => admin`update symmy_integration.job_effects set owner_request_hash=${hash}
    where tenant_id=${tenantId} and effect_id=${tampered.effectId}`;
  yield* pinHash('b'.repeat(64));
  // The next worker takes over the crashed attempt under its number.
  const { id: wrongDelivery } = yield* deliveryOf(wrong.jobId);
  yield* admin`update core.outbox_deliveries set attempts_count=${lastAttempt}
    where outbox_delivery_id=${wrongDelivery}`;
  yield* priceLoss.takeSends;
  const refusing = yield* start('previous', 'WRONG_HASH');
  yield* deliveryOf(wrong.jobId).pipe(
    Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: ({ status }) => status === 'dead' }),
    Effect.timeoutOrElse({
      duration: Duration.seconds(60),
      orElse: () =>
        refusing.diagnostic.pipe(Effect.flatMap((text) => failed(`The refused delivery did not end dead: ${text}`))),
    }),
  );
  yield* stop(refusing);
  expect(yield* deliveryOf(wrong.jobId)).toEqual({ attempts: lastAttempt, id: wrongDelivery, status: 'dead' });
  expect(yield* priceLoss.takeSends).toEqual([]);
  const open = { invocationId: null, state: 'indeterminate', status: null };
  expect(yield* endsOf(wrong.jobId)).toEqual([open, open]);
  expect(yield* settleDead).toEqual({ refused: [wrong.jobId], settled: [] });
  expect(yield* endsOf(wrong.jobId)).toEqual([open, open]);
  yield* pinHash(pinned.hash);
  expect((yield* settleDead).settled).toHaveLength(1);
  yield* expectWritten(wrong.jobId, wrong.before.prices);

  // The worker is killed after Pricing committed, and its delivery is given up with the claims still on the Prices.
  const killed = yield* loseCall('this', 'KILLED', 'reply', [9, 10]);
  const { id: abandoned } = yield* deliveryOf(killed.jobId);
  yield* admin`update core.outbox_attempts set finished_at=clock_timestamp(),error_message='lost claim'
    where outbox_delivery_id=${abandoned} and finished_at is null`;
  yield* admin`update core.outbox_deliveries set status='dead',claimed_by=null,claimed_at=null,claim_expires_at=null
    where outbox_delivery_id=${abandoned}`;
  const lease = (ends: string) => admin`update symmy_integration.job_effects
    set lease_until=clock_timestamp()+${ends}::interval
    where tenant_id=${tenantId} and job_id=${killed.jobId} and state='attempting'`;
  const claimed = { invocationId: null, state: 'attempting', status: null };
  // A claim that still stands is nobody else's to end.
  yield* lease('5 minutes');
  expect(yield* settleDead).toEqual({ refused: [killed.jobId], settled: [] });
  expect(yield* endsOf(killed.jobId)).toEqual([claimed, claimed]);
  yield* lease('-1 second');
  expect((yield* settleDead).settled).toHaveLength(1);
  yield* expectWritten(killed.jobId, killed.before.prices);

  // The other way round: a Price the release before sent alone is ended alone by this one, from the reply Pricing kept.
  const alone = yield* loseCall('previous', 'ALONE', 'reply', [8]);
  expect(alone.left.map(({ key }) => key)).toEqual([null]);
  const later = yield* start('this', 'ALONE');
  expect((yield* finish(alone.jobId, later)).status).toBe('completed_all');
  yield* stop(later);
  expect((yield* invocationsOf(alone.jobId)).map(({ action, status }) => [action, status])).toEqual([
    [singleAction, 'succeeded'],
  ]);
  expect((yield* effectsOf(alone.jobId)).map(({ key, status }) => [key, status])).toEqual([[null, 'accepted_change']]);
  expect((yield* priceLoss.takeSends).some(({ bulk }) => bulk)).toBe(false);
  expect((yield* written()).prices).toBe(alone.before.prices + 1);
  yield* phase('closing the fixture');
});

it.layer(nativeHttpScenario, { excludeTestServices: true })((suite) => {
  suite.effect(
    'ends a price call another release sent, with one invocation and one write of each Price',
    () => withFixtureStaffWriters(Effect.scoped(releaseMixScenario)),
    900_000,
  );
});

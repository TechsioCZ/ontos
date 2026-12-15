// @effect-diagnostics nodeBuiltinImport:off -- Test-owned Ed25519 Assertion signing; expires: 2027-06-30.
// @effect-diagnostics strictEffectProvide:off -- Test-owned application root layers; expires: 2027-06-30.
import { generateKeyPairSync, sign } from 'node:crypto';

import {
  GatewayAssertionRedemptionService,
  GatewayAssertionReplayError,
  OwnerAuthorizationOverlay,
  failClosedOwnerAuthorizationOverlay,
  loadDatabaseConnectionPair,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { ActionInvocationIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { makeActiveApplicationCompositionLayer } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { publishTestApplicationCompositionAuthority, testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { PriceIdentityKeySchema } from '@app/pricing-contracts/domain/price-definition';
import { PriceSourceAssertionInputSchema } from '@app/pricing-contracts/domain/price-source-provenance';
import { EXTERNAL_GATEWAY_ASSERTION_VERSION, GATEWAY_ASSERTION_TTL_SECONDS } from '@app/shared-contracts';
import { NodeCrypto } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { HttpApi, HttpApiBuilder, HttpRouter, HttpServer } from '@modern-js/bff-effect/effect-edge';
import {
  Clock,
  ConfigProvider,
  Context,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Redacted,
  Schema,
} from 'effect';
import { Base64Url } from 'effect/encoding';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { ActionPrincipalVerifierLive } from '../../api/auth/action-principal.ts';
import { externalPriceSourcePolicyReadApiLive } from '../../api/external-price-source-policy-read-server.ts';
import { manageExternalPriceSourcePolicyActionApiLive } from '../../api/manage-external-price-source-policy-action-server.ts';
import { manageExternalPriceSourcePolicyCommitApiLive } from '../../api/manage-external-price-source-policy-commit-server.ts';
import { priceResultLookupReadApiLive } from '../../api/price-result-lookup-read-server.ts';
import { revisePriceActionApiLive } from '../../api/revise-price-action-server.ts';
import { pricingApi } from '../../shared/api.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { PriceResultLookupRequestSchema } from '../../shared/apis/price-result-lookup.ts';
import { ManageExternalPriceSourcePolicyCommitOpenSchema } from '../../shared/apis/manage-external-price-source-policy-action.ts';
import { ExternalPriceSourcePolicyIdSchema } from '../../shared/domain/external-price-source-policy.ts';
import { RevisePricePayloadSchema } from '../../shared/actions/revise-price.ts';
import type { ManageExternalPriceSourcePolicyPayload } from '../../shared/actions/manage-external-price-source-policy.ts';
import { manageExternalPriceSourcePolicyAction } from '../../src/actions/manage-external-price-source-policy.action.ts';
import { revisePriceAction } from '../../src/actions/revise-price.action.ts';
import { executeExternalPriceSourcePolicyWithAuthorization } from '../../src/api/external-price-source-policy-client.ts';
import {
  executeManageExternalPriceSourcePolicyWithAuthorization,
  resolveManageExternalPriceSourcePolicyCommitWithAuthorization,
} from '../../src/api/manage-external-price-source-policy-action-client.ts';
import { executePriceResultLookupWithAuthorization } from '../../src/api/price-result-lookup-client.ts';
import { executeRevisePriceWithAuthorization } from '../../src/api/revise-price-action-client.ts';
import { ExternalPriceInputBoundaryFactoryLive } from '../../src/services/external-price-input-boundary.service.ts';
import { pricePersistenceForScope } from '../../src/services/price-persistence.service.ts';
import { preparePriceSourceEvidence } from '../../src/services/price-source-provenance.service.ts';
import { pricingRegistration } from '../../vertical.registration.ts';
import { deletePriceSourceRows } from '../support/price-source-rows.ts';
import {
  policyTerms,
  priceGroupRef,
  priceKey,
  sourceAssertionFor,
  unitRefFor,
} from '../support/standing-price-source-policy.fixture.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { makeTestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { startPostgresFaultProxy } from '../../../../packages/core-runtime/tests/support/postgres-fault-proxy.ts';
import { sql } from 'drizzle-orm';

/*
 * The public Pricing routes over real Core invocation, operational scope, module state and PostgreSQL. The
 * access gate, assertion redemption and signing key are test-owned; no Shell, Catalog or ERP takes part.
 */
const unitId = 'f3000000-0000-4000-8000-000000000004';
const policyStartsAt = '2026-11-01T00:00:00.000Z';
const definedAt = '2026-11-10T00:00:00.000Z';
const policyEndsAt = '2099-11-25T00:00:00.000Z';
const afterPolicyEnd = '2099-12-01T00:00:00.000Z';
const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const emptyContext = Context.makeUnsafe<unknown>(new Map());
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

type Fixture = Effect.Success<ReturnType<typeof makeLiveOperationFixture>>;
type Actor = Fixture['manager'] & { readonly legalEntityId?: string };

const endPayload = (policyId: string, effectiveTo = policyEndsAt): ManageExternalPriceSourcePolicyPayload => ({
  effectiveTo,
  intent: 'END',
  policyId: Schema.decodeSync(ExternalPriceSourcePolicyIdSchema)(policyId),
  reason: 'The ERP stops being the source.',
  verificationRef: 'source-policy-route-end',
});
const firstPage = { limit: 20, offset: 0 } as const;
const InvocationReferenceSchema = Schema.Struct({ invocationId: Schema.toEncoded(ActionInvocationIdSchema) });
const PolicyReferenceSchema = Schema.Struct({ policyId: ExternalPriceSourcePolicyIdSchema });

const makeRouteHarness = Effect.fn('SourcePolicyRoute.harness')(function* harness(runtimeUrl?: string) {
  const clock = yield* Clock.Clock;
  const composition = yield* makeApplicationCompositionSnapshotFixture(['pricing'], ultramodernApiMarker.buildMarker);
  const connections = yield* loadDatabaseConnectionPair();
  const adminContext = yield* Layer.build(
    PgClient.layer({ url: Redacted.make(connections.admin.connectionString) }).pipe(
      Layer.provideMerge(Reactivity.layer),
    ),
  );
  const coreAdmin = yield* testCoreDatabase.pipe(Effect.provide(adminContext));
  // Public Reads lock the one published Application Composition authority.
  yield* publishTestApplicationCompositionAuthority(coreAdmin, composition);
  const adminClient = Context.get(adminContext, PgClient.PgClient);
  const admin = yield* makeTestDatabaseFromClient(adminClient, coreRelations);

  const liveFixture = Effect.acquireRelease(
    makeLiveOperationFixture({
      access: 'allowed',
      actionKeys: [manageExternalPriceSourcePolicyAction.descriptor.actionKey, revisePriceAction.descriptor.actionKey],
      additionalLegalEntity: 'same-tenant',
      allowedAudiences: ['pricing'],
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      compositionRevision: composition.composition.revision,
      moduleAccess: 'configured-modules',
      moduleKeys: ['commerce.pricing'],
      ownerRegistration: pricingRegistration,
      runtimeConnectionString: Redacted.make(runtimeUrl ?? connections.runtime.connectionString),
    }),
    (value) => value.close().pipe(Effect.orDie),
  );
  const fixture = yield* liveFixture;
  const otherTenant = yield* liveFixture;
  const { legalEntityId, tenantId } = fixture;
  const cleanup = Effect.all(
    [
      deletePriceSourceRows(admin, tenantId),
      admin.execute(sql`delete from pricing.external_price_source_policy_ends where tenant_id = ${tenantId}::uuid`),
      admin.execute(sql`delete from pricing.external_price_source_policies where tenant_id = ${tenantId}::uuid`),
    ],
    { concurrency: 1 },
  );
  yield* Effect.addFinalizer(() => cleanup.pipe(Effect.orDie));

  // The one capability a test withdraws, as a live gate with no matching assignment would.
  const revoked = new Set<string>();
  const overlay = Layer.succeed(OwnerAuthorizationOverlay, {
    authorize: (transaction, input) =>
      revoked.has(input.capabilityKey)
        ? Effect.succeed('denied' as const)
        : failClosedOwnerAuthorizationOverlay.authorize(transaction, input),
  });
  const accessLayer = Layer.mergeAll(fixture.layer.pipe(Layer.provide(overlay)), ExternalPriceInputBoundaryFactoryLive);

  const keyPair = yield* Effect.sync(() => generateKeyPairSync('ed25519'));
  const kid = 'pricing-source-policy-route';
  const issuer = 'https://disposable-shell.ontos.test';
  const jwks = yield* encodeJson({
    keys: [{ ...keyPair.publicKey.export({ format: 'jwk' }), alg: 'EdDSA', kid, use: 'sig' }],
  });
  const authorization = Effect.fn('SourcePolicyRoute.authorization')(function* authorization(actor: Actor) {
    const now = Math.floor((yield* clock.currentTimeMillis) / 1000);
    const header = Base64Url.encode(yield* encodeJson({ alg: 'EdDSA', kid, typ: 'JWT' }));
    const claims = Base64Url.encode(
      yield* encodeJson({
        aud: 'pricing',
        compositionRevision: composition.composition.revision,
        exp: now + GATEWAY_ASSERTION_TTL_SECONDS,
        iat: now,
        iss: issuer,
        jti: yield* nextId,
        principal: actor,
        sub: actor.principalId,
        targetBuildMarker: ultramodernApiMarker.buildMarker,
        ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
      }),
    );
    const content = `${header}.${claims}`;
    return `Bearer ${content}.${Base64Url.encode(sign(null, new TextEncoder().encode(content), keyPair.privateKey))}`;
  });

  const redeemed = new Set<string>();
  const redemption = Layer.succeed(GatewayAssertionRedemptionService, {
    consume: ({ jti }) =>
      Effect.suspend(() => {
        if (redeemed.has(jti)) {
          return Effect.fail(new GatewayAssertionReplayError({ reason: 'Assertion already redeemed' }));
        }
        redeemed.add(jti);
        return Effect.void;
      }),
  });
  const api = HttpApi.make('PricingApi')
    .add(pricingApi.groups.manageExternalPriceSourcePolicyAction)
    .add(pricingApi.groups.manageExternalPriceSourcePolicyCommit)
    .add(pricingApi.groups.externalPriceSourcePolicy)
    .add(pricingApi.groups.revisePriceAction)
    .add(pricingApi.groups.priceResultLookup);
  const handlers = Layer.mergeAll(
    manageExternalPriceSourcePolicyActionApiLive,
    manageExternalPriceSourcePolicyCommitApiLive,
    externalPriceSourcePolicyReadApiLive,
    revisePriceActionApiLive,
    priceResultLookupReadApiLive,
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        ActionPrincipalVerifierLive,
        makeActiveApplicationCompositionLayer(Effect.succeed(composition)),
      ).pipe(Layer.provide(ActiveApplicationCompositionSourceLive), Layer.provide(FetchHttpClient.layer)),
    ),
    Layer.provide(redemption),
    Layer.provide(accessLayer),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({ ONTOS_GATEWAY_ISSUER: issuer, ONTOS_GATEWAY_PUBLIC_JWKS: jwks }),
      ),
    ),
  );
  const app = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        HttpApiBuilder.layer(api).pipe(
          Layer.provide(handlers),
          Layer.provideMerge(accessLayer),
          Layer.provide(HttpServer.layerServices),
          Layer.provide(NodeCrypto.layer),
        ),
        { disableLogger: true },
      ),
    ),
    (value) => Effect.promise(value.dispose.bind(value)).pipe(Effect.orDie),
  );
  const nativeFetch: typeof fetch = (input, init) => app.handler(new Request(input, init), emptyContext);
  const transport = { baseUrl: 'https://pricing.ontos.test', compositionRevision: composition.composition.revision };
  const operator: Actor = { ...fixture.manager, legalEntityId };

  const manage = Effect.fn('SourcePolicyRoute.manage')(function* manage(
    payload: ManageExternalPriceSourcePolicyPayload,
    idempotencyKey: string,
    actor: Actor = operator,
  ) {
    return yield* executeManageExternalPriceSourcePolicyWithAuthorization(
      payload,
      yield* authorization(actor),
      yield* nextId,
      { ...transport, idempotencyKey },
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, nativeFetch));
  });
  const resolve = Effect.fn('SourcePolicyRoute.resolve')(function* resolve(
    invocationId: string,
    actor: Actor = operator,
  ) {
    return yield* resolveManageExternalPriceSourcePolicyCommitWithAuthorization(
      { invocationId },
      Redacted.make(yield* authorization(actor)),
      yield* nextId,
      transport,
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, nativeFetch));
  });
  const readPolicies = Effect.fn('SourcePolicyRoute.read')(function* read(
    policyId?: string,
    actor: Actor = operator,
    page: { readonly limit: number; readonly offset: number } = firstPage,
  ) {
    return yield* executeExternalPriceSourcePolicyWithAuthorization(
      policyId === undefined ? page : { ...page, policyId },
      yield* authorization(actor),
      yield* nextId,
      transport,
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, nativeFetch));
  });
  const world = { legalEntityId, tenantId, unitId };
  const establish: Extract<ManageExternalPriceSourcePolicyPayload, { readonly intent: 'ESTABLISH' }> = {
    intent: 'ESTABLISH',
    policy: policyTerms(world, { effectivePeriod: { effectiveFrom: policyStartsAt } }),
    reason: 'The ERP is the verified source of these Prices.',
    verificationRef: 'source-policy-route',
  };
  /** A native source Price accepted earlier; Catalog and Market are outside this suite. */
  const seedPrice = Effect.fn('SourcePolicyRoute.seedPrice')(function* seedPrice() {
    const [priceId, productId, variantId, invocationId, sourceAssertionId] = yield* Effect.all(
      [nextId, nextId, nextId, nextId, nextId],
      { concurrency: 1 },
    );
    const identityKey = yield* Schema.decodeEffect(PriceIdentityKeySchema)(
      priceKey(world, { productId, variantId }, { unitBasis: { quantity: '1.000000000', unitRef: unitRefFor(world) } }),
    );
    const sourceAssertion = sourceAssertionFor(identityKey, { effectiveAt: definedAt, sourceAssertionId });
    const priceRef = {
      moduleId: 'commerce.pricing' as const,
      resourceId: priceId,
      resourceType: 'commerce.pricing.price' as const,
      tenantId,
    };
    const monetaryAmount = { amount: '199.90', currencyCode: 'CZK' as const };
    const trustedOperationAt = DateTime.toDateUtc(DateTime.makeUnsafe(yield* clock.currentTimeMillis));
    const prepared = preparePriceSourceEvidence({
      actingPrincipalId: operator.principalId,
      effectiveFrom: definedAt,
      identityKey,
      monetaryAmount,
      sourceAssertion,
      tenantId,
      trustedOperationAt,
    });
    if (prepared.outcome !== 'READY_FOR_CANONICAL_WRITE') {
      return yield* Effect.die('expected ready source evidence');
    }
    // The Price and its schedule come from the actual owner routines in one scoped transaction.
    const schedule = yield* fixture
      .prepareOwner(
        (transaction, scope) =>
          Effect.gen(function* storeSeedPrice() {
            const persistence = yield* pricePersistenceForScope(transaction, scope);
            const defined = yield* persistence.define({
              actingPrincipalId: operator.principalId,
              actionInvocationId: invocationId,
              effectiveFrom: definedAt,
              identityKey,
              monetaryAmount,
              priceRef,
              reason: 'Record the source Price.',
              requestCorrelationId: 'source-policy-route-seed',
              sourceEvidence: prepared.evidence,
              trustedOperationAt,
            });
            expect(defined.outcome).toBe('CREATED');
            return yield* persistence.readSchedule(priceRef, trustedOperationAt);
          }),
        'required',
      )
      .pipe(Effect.provide(fixture.layer));
    if (schedule.outcome !== 'PRICE_SCHEDULE_CURRENT') {
      return yield* Effect.die('expected the seeded schedule');
    }
    return { current: schedule.schedule, priceRef, sourceAssertion, sourceAssertionId };
  });
  type SeededPrice = Effect.Success<ReturnType<typeof seedPrice>>;
  /** The next source row for a seeded Price: imported now, dated by the source at `statedAt`. */
  const laterRow = Effect.fn('SourcePolicyRoute.laterRow')(function* laterRow(seed: SeededPrice, statedAt: string) {
    const { sourceAssertion, sourceAssertionId } = seed;
    return yield* Schema.decodeUnknownEffect(PriceSourceAssertionInputSchema)({
      ...sourceAssertion,
      lineage: { kind: 'SUPERSESSION', reason: 'Later source row.', supersededSourceAssertionId: sourceAssertionId },
      originalAssertion: {
        ...sourceAssertion.originalAssertion,
        monetaryAmount: { amount: '209.90', currencyCode: 'CZK' },
      },
      sourceAssertionId: yield* nextId,
      sourceRecord: { ...sourceAssertion.sourceRecord, sourceRecordVersion: '2' },
      timing: {
        importedAt: DateTime.formatIso(DateTime.makeUnsafe(yield* clock.currentTimeMillis)),
        ownerBusinessEffectiveAt: statedAt,
        sourceEffectiveAt: statedAt,
      },
    });
  });
  const revisionTarget = (seed: SeededPrice) => ({
    monetaryAmount: { amount: '209.90', currencyCode: 'CZK' },
    priceRef: seed.priceRef,
    reason: 'Apply the later source row.',
  });
  /** A delayed source row asserting an effect after the policy end. */
  const scheduledRevision = Effect.fn('SourcePolicyRoute.scheduledRevision')(function* scheduled(seed: SeededPrice) {
    return yield* Schema.decodeUnknownEffect(RevisePricePayloadSchema)({
      ...revisionTarget(seed),
      effectivePeriod: { effectiveFrom: afterPolicyEnd, effectiveTo: null },
      expectedScheduleRevision: seed.current.scheduleRevision,
      intent: 'SCHEDULE_REVISION',
      sourceAssertion: yield* laterRow(seed, afterPolicyEnd),
    });
  });
  /** A new Current value that takes effect at the instant the source states. */
  const currentValueRevision = Effect.fn('SourcePolicyRoute.currentValueRevision')(function* currentValue(
    seed: SeededPrice,
    statedAt: string,
  ) {
    const { current, scheduleRevision } = seed.current;
    if (current === undefined) {
      return yield* Effect.die('expected a Current revision');
    }
    return yield* Schema.decodeUnknownEffect(RevisePricePayloadSchema)({
      ...revisionTarget(seed),
      effectiveFrom: statedAt,
      expectedCurrent: {
        effectivePeriod: current.effectivePeriod,
        priceRef: seed.priceRef,
        revision: current.definition.revision.revision,
        revisionId: current.definition.revision.revisionId,
        scheduleRevision,
      },
      intent: 'VALUE_ONLY_CURRENT',
      sourceAssertion: yield* laterRow(seed, statedAt),
    });
  });
  /** An instant a few seconds ahead of the database clock, and a wait until both clocks have passed it. */
  const soon = Effect.fn('SourcePolicyRoute.soon')(function* soonInstant() {
    const [row] = yield* admin.execute<{ readonly at: string }>(
      sql`select to_char((clock_timestamp() + interval '5 seconds') at time zone 'UTC',
            'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at`,
      'objects',
    );
    return row?.at ?? (yield* Effect.die('expected the database clock'));
  });
  const passed = Effect.fn('SourcePolicyRoute.passed')(function* waitPast(instant: string) {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const [row] = yield* admin.execute<{ readonly passed: boolean }>(
        sql`select clock_timestamp() > ${instant}::timestamptz + interval '250 milliseconds' as passed`,
        'objects',
      );
      const local = yield* clock.currentTimeMillis;
      if (row?.passed === true && local > DateTime.toEpochMillis(DateTime.makeUnsafe(instant)) + 250) {
        return yield* Effect.void;
      }
      yield* clock.sleep(Duration.millis(100));
    }
    return yield* Effect.die('the instant never passed');
  });
  const revise = Effect.fn('SourcePolicyRoute.revise')(function* revise(payload: typeof RevisePricePayloadSchema.Type) {
    return yield* executeRevisePriceWithAuthorization(payload, yield* authorization(operator), yield* nextId, {
      ...transport,
      idempotencyKey: yield* nextId,
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, nativeFetch));
  });

  const lookupPriceResult = Effect.fn('SourcePolicyRoute.lookupPriceResult')(function* lookup(
    actionInvocationId: string,
    actor: Actor = operator,
  ) {
    return yield* executePriceResultLookupWithAuthorization(
      yield* Schema.decodeEffect(PriceResultLookupRequestSchema)({ actionInvocationId }),
      yield* authorization(actor),
      yield* nextId,
      transport,
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, nativeFetch));
  });

  /** PostgreSQL's own view of who waits for whom, restricted to this database. */
  const waitingBackend = (predicate: ReturnType<typeof sql>) =>
    Effect.gen(function* findWaiting() {
      for (let attempt = 0; attempt < 400; attempt += 1) {
        const rows = yield* admin.execute<{ readonly pid: number }>(
          sql`select pid from pg_catalog.pg_stat_activity
                where datname = current_database() and wait_event_type = 'Lock' and ${predicate}`,
          'objects',
        );
        if (rows[0] !== undefined) {
          return rows[0].pid;
        }
        yield* clock.sleep(Duration.millis(25));
      }
      return yield* Effect.die('The expected backend never waited');
    });
  /**
   * Stops `first` at its write to `blockedTable`, then starts `second` and requires it to queue behind that
   * very backend. Nothing is released until PostgreSQL reports both waits.
   */
  const ordered = <First, FirstFailure, FirstRequirements, Second, SecondFailure, SecondRequirements>(input: {
    readonly blockedStatement: string;
    readonly blockedTable: string;
    readonly first: Effect.Effect<First, FirstFailure, FirstRequirements>;
    readonly second: Effect.Effect<Second, SecondFailure, SecondRequirements>;
  }) =>
    Effect.gen(function* orderedRoutes() {
      const held = yield* Deferred.make<boolean>();
      const release = yield* Deferred.make<boolean>();
      const holder = yield* admin
        .transaction((transaction) =>
          transaction
            .execute(sql`lock table ${sql.raw(input.blockedTable)} in share mode`)
            .pipe(Effect.andThen(Deferred.succeed(held, true)), Effect.andThen(Deferred.await(release))),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(held);
      return yield* Effect.gen(function* contend() {
        const first = yield* input.first.pipe(Effect.forkScoped);
        const statement = `%${input.blockedStatement}%`;
        const firstPid = yield* waitingBackend(sql`query ilike ${statement}`);
        const second = yield* input.second.pipe(Effect.forkScoped);
        yield* waitingBackend(sql`${firstPid} = any(pg_catalog.pg_blocking_pids(pid))`);
        yield* Deferred.succeed(release, true);
        yield* Fiber.join(holder);
        return { first: yield* Fiber.join(first), second: yield* Fiber.join(second) };
      }).pipe(Effect.ensuring(Deferred.succeed(release, true)));
    });

  return {
    coreAdmin,
    currentValueRevision,
    establish,
    fixture,
    lookupPriceResult,
    manage,
    operator,
    ordered,
    otherTenant,
    passed,
    readPolicies,
    resolve,
    revise,
    revoked,
    scheduledRevision,
    seedPrice,
    soon,
    world,
  };
});

it.live('resolves an unknown policy commit to the original invocation and reads current policies separately', () =>
  Effect.gen(function* recoverPolicyCommit() {
    const route = yield* makeRouteHarness();
    const { establish, fixture, manage, operator, otherTenant, readPolicies, resolve, revoked } = route;

    // Rolled back before commit: the original invocation stays open and no policy exists.
    const openKey = yield* nextId;
    fixture.faultNextTransaction('rollback');
    expect(yield* manage(establish, openKey).pipe(Effect.flip)).toMatchObject({ status: 503 });
    expect((yield* readPolicies()).policies).toEqual([]);

    // Committed, acknowledgement lost: Pricing names the invocation and forbids a blind new command.
    const committedKey = yield* nextId;
    fixture.faultNextTransaction('lost-ack');
    const lost = yield* manage(establish, committedKey).pipe(Effect.flip);
    expect(lost).toMatchObject({ resolution: 'RESOLVE_COMMIT', retryCommand: false, status: 503 });
    const { invocationId: committed } = yield* Schema.decodeUnknownEffect(InvocationReferenceSchema)(lost);
    expect(yield* resolve(committed).pipe(Effect.flip)).toMatchObject({
      code: 'action_already_committed',
      invocationId: committed,
      resolution: 'REFRESH_GOVERNED_READS',
      retryCommand: false,
      status: 409,
    });

    // Current configuration is a separate answer and carries no invocation or receipt claim.
    const page = yield* readPolicies();
    expect(page).toMatchObject({ count: 1, policies: [{ currentness: 'CURRENT' }] });
    const [standing] = page.policies;
    if (standing === undefined) {
      return yield* Effect.die('expected the established policy');
    }
    const { policyId } = standing.policy;
    expect(standing.policy).toMatchObject({ ...establish.policy, unitBasis: { quantity: '1.000000000' } });
    expect(yield* encodeJson(page)).not.toContain(committed);
    expect((yield* readPolicies(policyId)).count).toBe(1);

    // The original command and key answer with the original result; a changed intent under that key conflicts.
    const original = yield* manage(establish, committedKey);
    expect(original).toMatchObject({ intent: 'ESTABLISH', outcome: 'STORED', policyId });
    expect(
      yield* manage({ ...establish, verificationRef: 'another-verification' }, committedKey).pipe(Effect.flip),
    ).toMatchObject({ code: 'action_request_hash_conflict', status: 409 });
    expect((yield* readPolicies()).count).toBe(1);

    // Another Principal, Selling Legal Entity or Tenant learns nothing about the invocation.
    const secondary = fixture.secondaryLegalEntity;
    if (secondary === undefined) {
      return yield* Effect.die('expected a second Legal Entity');
    }
    const strangers: readonly Actor[] = [
      fixture.legalEntityOnly,
      secondary.manager,
      { ...otherTenant.manager, legalEntityId: otherTenant.legalEntityId },
    ];
    for (const stranger of strangers) {
      expect(yield* resolve(committed, stranger).pipe(Effect.flip)).toMatchObject({
        code: 'action_invocation_not_found',
        status: 404,
      });
    }
    // A command is bound to a selected Selling Legal Entity, so a tenant-only context cannot resolve it.
    expect(yield* resolve(committed, fixture.manager).pipe(Effect.flip)).toMatchObject({ status: 403 });
    expect((yield* readPolicies(policyId, secondary.manager)).policies).toEqual([]);
    expect(
      (yield* readPolicies(policyId, { ...otherTenant.manager, legalEntityId: otherTenant.legalEntityId })).policies,
    ).toEqual([]);

    // Find the rolled back invocation in Core evidence and resolve it as open.
    const evidence = yield* fixture.evidence(route.coreAdmin);
    const open = evidence.invocations.find((invocation) => invocation.idempotencyKey === openKey);
    if (open === undefined) {
      return yield* Effect.die('expected the rolled back invocation');
    }
    const stillOpen = yield* resolve(open.actionInvocationId);
    expect(Schema.is(ManageExternalPriceSourcePolicyCommitOpenSchema)(stillOpen)).toBe(true);
    expect(stillOpen).toMatchObject({ invocationId: open.actionInvocationId, retryCommand: true });

    // The receipt stays historical after the policy ends; only the readback changes.
    const endKey = yield* nextId;
    expect(yield* manage(endPayload(policyId), endKey)).toMatchObject({ outcome: 'ENDED' });
    expect(yield* manage(establish, committedKey)).toEqual(original);
    expect((yield* readPolicies(policyId)).policies).toMatchObject([
      { currentness: 'CURRENT', end: { effectiveTo: policyEndsAt, verificationRef: 'source-policy-route-end' } },
    ]);

    // Revocation applies before any new effect: the open command may be asked about but not run.
    revoked.add(manageExternalPriceSourcePolicyAction.descriptor.accessDeclaration?.key ?? '');
    expect(yield* resolve(open.actionInvocationId)).toMatchObject({
      invocationId: open.actionInvocationId,
      retryCommand: true,
    });
    expect(yield* manage(establish, openKey).pipe(Effect.flip)).toMatchObject({ status: 403 });
    expect((yield* readPolicies(policyId, operator)).count).toBe(1);
    expect((yield* readPolicies()).count).toBe(1);
    revoked.add('commerce.pricing.external-price-source-policy.read');
    expect(yield* readPolicies().pipe(Effect.flip)).toMatchObject({ status: 403 });
    return yield* Effect.void;
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.live('orders a policy END against a delayed source revision at commit, through both public Actions', () =>
  Effect.gen(function* orderEndAndRevision() {
    const route = yield* makeRouteHarness();
    const { establish, manage, ordered, readPolicies, revise, scheduledRevision, seedPrice } = route;
    const established = yield* Schema.decodeUnknownEffect(PolicyReferenceSchema)(
      yield* manage(establish, yield* nextId),
    );
    const inFlight = yield* scheduledRevision(yield* seedPrice());
    const later = yield* scheduledRevision(yield* seedPrice());

    // The revision is past its authority check when END is requested: END queues until it commits.
    const revisionFirst = yield* ordered({
      blockedStatement: 'revise_price_v3',
      blockedTable: 'pricing.price_source_assertions',
      first: revise(inFlight),
      second: manage(endPayload(established.policyId), yield* nextId),
    });
    expect(revisionFirst.first).toMatchObject({ outcome: 'PRICE_REVISION_CREATED' });
    expect(revisionFirst.second).toMatchObject({ intent: 'END', outcome: 'ENDED' });
    expect((yield* readPolicies(established.policyId)).policies).toMatchObject([
      { end: { effectiveTo: policyEndsAt }, policy: { effectivePeriod: { effectiveTo: policyEndsAt } } },
    ]);
    // The accepted revision stays; the same new effect is now refused.
    expect(yield* revise(later).pipe(Effect.flip)).toMatchObject({ code: 'revise_price_source_held', status: 422 });

    // END is still uncommitted when the revision is requested: the revision queues and is judged against it.
    const successor = yield* Schema.decodeUnknownEffect(PolicyReferenceSchema)(
      yield* manage(
        {
          ...establish,
          policy: { ...establish.policy, effectivePeriod: { effectiveFrom: policyEndsAt } },
          verificationRef: 'source-policy-route-successor',
        },
        yield* nextId,
      ),
    );
    const endFirst = yield* ordered({
      blockedStatement: 'end_external_price_source_policy_v1',
      blockedTable: 'pricing.external_price_source_policy_ends',
      first: manage(endPayload(successor.policyId, '2099-11-26T00:00:00.000Z'), yield* nextId),
      second: revise(later).pipe(Effect.flip),
    });
    expect(endFirst.first).toMatchObject({ outcome: 'ENDED' });
    expect(endFirst.second).toMatchObject({ code: 'revise_price_source_held', status: 422 });

    // The policy resolver answers only for its own Action, and an unknown policy reads as nothing.
    const { invocations } = yield* route.fixture.evidence(route.coreAdmin);
    const revision = invocations.find((invocation) => invocation.actionKey === revisePriceAction.descriptor.actionKey);
    if (revision === undefined) {
      return yield* Effect.die('expected a revision invocation');
    }
    expect(yield* route.resolve(revision.actionInvocationId).pipe(Effect.flip)).toMatchObject({
      code: 'action_invocation_not_found',
      status: 404,
    });
    expect(yield* readPolicies(yield* nextId)).toMatchObject({ count: 0, policies: [] });
    return yield* Effect.void;
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.live('judges a late source row on the date the source states, even after the policy has ended', () =>
  Effect.gen(function* lateRowAfterEnd() {
    const route = yield* makeRouteHarness();
    const { currentValueRevision, establish, manage, passed, readPolicies, revise, seedPrice, soon, world } = route;
    const established = yield* Schema.decodeUnknownEffect(PolicyReferenceSchema)(
      yield* manage(establish, yield* nextId),
    );
    const group = priceGroupRef(world.tenantId, 'f3000000-0000-4000-8000-000000000021');
    const scheduled = yield* Schema.decodeUnknownEffect(PolicyReferenceSchema)(
      yield* manage(
        {
          ...establish,
          policy: policyTerms(world, {
            effectivePeriod: { effectiveFrom: afterPolicyEnd },
            priceGroupCoverage: { kind: 'PRICE_GROUP', priceGroupRef: group },
          }),
          verificationRef: 'source-policy-route-group',
        },
        yield* nextId,
      ),
    );
    const [datedBefore, datedAtEnd] = [yield* seedPrice(), yield* seedPrice()];

    const endsAt = yield* soon();
    expect(yield* manage(endPayload(established.policyId, endsAt), yield* nextId)).toMatchObject({ outcome: 'ENDED' });
    yield* passed(endsAt);

    // The readback reports both states, the group coverage and a later page.
    const page = (offset: number) => readPolicies(undefined, route.operator, { limit: 1, offset });
    expect(yield* page(0)).toMatchObject({
      count: 2,
      policies: [{ currentness: 'ENDED', end: { effectiveTo: endsAt }, policy: { policyId: established.policyId } }],
    });
    expect(yield* page(1)).toMatchObject({
      count: 2,
      limit: 1,
      offset: 1,
      policies: [
        {
          currentness: 'SCHEDULED',
          policy: { policyId: scheduled.policyId, priceGroupCoverage: { kind: 'PRICE_GROUP', priceGroupRef: group } },
        },
      ],
    });
    expect(yield* page(2)).toMatchObject({ count: 2, policies: [] });

    // Confirmed by the product owner on 2026-12-10: a row arriving after the end, dated before it, still creates a revision.
    expect(yield* revise(yield* currentValueRevision(datedBefore, '2026-11-12T00:00:00.000Z'))).toMatchObject({
      outcome: 'PRICE_REVISION_CREATED',
    });
    // The same arrival dated at the end instant is outside the half-open period.
    expect(yield* revise(yield* currentValueRevision(datedAtEnd, endsAt)).pipe(Effect.flip)).toMatchObject({
      code: 'revise_price_source_held',
      status: 422,
    });
    return yield* Effect.void;
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.live('answers an unavailable owner database as unavailable, never as a result, and recovers', () =>
  Effect.gen(function* unavailableOwner() {
    const connections = yield* loadDatabaseConnectionPair();
    const proxy = yield* startPostgresFaultProxy(connections.runtime.connectionString);
    const route = yield* makeRouteHarness(proxy.url);
    const { establish, fixture, manage, readPolicies, resolve } = route;
    fixture.faultNextTransaction('lost-ack');
    const key = yield* nextId;
    const lost = yield* manage(establish, key).pipe(Effect.flip);
    const { invocationId } = yield* Schema.decodeUnknownEffect(InvocationReferenceSchema)(lost);
    const [standing] = (yield* readPolicies()).policies;
    if (standing === undefined) {
      return yield* Effect.die('expected the established policy');
    }
    const end = endPayload(standing.policy.policyId);
    const endKey = yield* nextId;

    // CONTROLLED FAULT: every open database session is cut and new ones are refused.
    proxy.setOutage(true);
    for (const refused of [
      yield* resolve(invocationId).pipe(Effect.flip),
      yield* readPolicies().pipe(Effect.flip),
      yield* manage(end, endKey).pipe(Effect.flip),
    ]) {
      expect(refused).toMatchObject({ status: 503 });
    }
    proxy.setOutage(false);

    // Nothing was decided during the outage: the commit is still known and the END has not happened.
    expect(yield* resolve(invocationId).pipe(Effect.flip)).toMatchObject({ code: 'action_already_committed' });
    expect((yield* readPolicies()).policies).toMatchObject([{ policy: { policyId: standing.policy.policyId } }]);
    expect((yield* readPolicies()).policies[0]?.end).toBeUndefined();
    expect(yield* manage(end, endKey)).toMatchObject({ outcome: 'ENDED' });
    return yield* Effect.void;
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.live('answers a Price result lookup of another Selling Legal Entity commit like an unknown invocation', () =>
  Effect.gen(function* lookupAcrossLegalEntities() {
    const route = yield* makeRouteHarness();
    const { establish, fixture, lookupPriceResult, manage, world } = route;
    const secondary = fixture.secondaryLegalEntity;
    if (secondary === undefined) {
      return yield* Effect.die('expected a second Legal Entity');
    }
    // The same Principal commits a command with another Selling Legal Entity selected.
    fixture.faultNextTransaction('lost-ack');
    const lost = yield* manage(
      { ...establish, policy: policyTerms({ ...world, legalEntityId: secondary.legalEntityId }) },
      yield* nextId,
      secondary.manager,
    ).pipe(Effect.flip);
    const { invocationId } = yield* Schema.decodeUnknownEffect(InvocationReferenceSchema)(lost);

    // From the first Legal Entity that commit is not there: the same answer as an id nobody ever used.
    for (const actionInvocationId of [invocationId, yield* nextId]) {
      expect(yield* lookupPriceResult(actionInvocationId)).toEqual({
        actionInvocationId,
        outcome: 'PRICE_ACTION_RESULT_ABSENT',
      });
    }
    // Control: a commit of the selected Legal Entity is found, so its lookup is not answered as absent.
    fixture.faultNextTransaction('lost-ack');
    const own = yield* manage(establish, yield* nextId).pipe(Effect.flip);
    const ownReference = yield* Schema.decodeUnknownEffect(InvocationReferenceSchema)(own);
    expect(yield* lookupPriceResult(ownReference.invocationId)).toMatchObject({
      outcome: 'PRICE_ACTION_RESULT_UNAVAILABLE',
    });
    return yield* Effect.void;
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

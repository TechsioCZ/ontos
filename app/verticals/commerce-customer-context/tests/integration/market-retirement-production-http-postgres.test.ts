import { randomUUID } from 'node:crypto';

import {
  ActionRuntime,
  ActiveApplicationCompositionSnapshotSchema,
  buildApplicationCompositionCatalog,
  closeApplicationCompositionDurableAdmission,
  ContextAccessLive,
  DatabaseConfigLive,
  drainApplicationCompositionAuthority,
  findPostgresFailure,
  GatewayAssertionRedemptionService,
  GatewayAssertionReplayError,
  loadDatabaseConnectionPair,
  lockApplicationCompositionPublication,
  makeActiveApplicationCompositionService,
  publishApplicationCompositionAuthority,
} from '@app/core-runtime';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { environmentTestAccessTarget, grantTestTenantRoleAccess } from '@app/core-runtime/testing/tenant-access';
import { EXTERNAL_GATEWAY_ASSERTION_VERSION, GATEWAY_ASSERTION_TTL_SECONDS } from '@app/shared-contracts';
import {
  MarketAffectedUseAssessmentResponseSchema,
  ReserveMarketRetirementConflictProblemSchema,
  ReserveMarketRetirementResultSchema,
} from '@app/customer-market-retirement-contracts';
import type {
  MarketAffectedUseAssessmentRequest,
  MarketAffectedUseAssessmentResponse,
  ReserveMarketRetirementPayload,
  ReserveMarketRetirementResult,
} from '@app/customer-market-retirement-contracts';
import { eq, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { NodeServices } from '@effect/platform-node';
import {
  Array as EffectArray,
  ConfigProvider,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Order,
  Redacted,
  Result,
  Schema,
} from 'effect';
import { FetchHttpClient } from 'effect/http';
import { assert, expect, it } from 'effect-rstest';
import { SignJWT } from 'jose';

import {
  applicationCompositionAuthority,
  coreRelations,
  outboxMessages,
} from '../../../../packages/core-runtime/src/db/schema.ts';
import { loadSpiceDbConfig } from '../../../../packages/core-runtime/src/permissions/config.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import {
  makeCommerceCustomerContextApiRuntime,
  productionActionRuntimeLive,
  productionReadRuntimeLive,
} from '../../api/index.ts';
import { commercePortalAuthPlatformCryptoLive } from '../../api/portal-auth/deployment.ts';
import { commercePortalAuthRealmUnavailableLive } from '../../api/portal-auth/realm-unavailable.ts';
import { MarketBootstrapPolicyAdministrationPayloadSchema } from '../../shared/domain/customer-commerce-policy-administration.ts';
import { administerMarketBootstrapPolicyAction } from '../../src/actions/administer-market-bootstrap-policy.action.ts';
import { commerceCustomerContextRelations } from '../../src/database/schema.ts';
import { commerceCustomerContextOwnerAuthorizationOverlayLive } from '../../src/persistence/owner-authorization-overlay.ts';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';
import { makeAcceptanceGatewayIssuer } from '../support/enrollment-acceptance-identity-gateway-assertion.ts';
import type { AcceptanceGatewayIssuer } from '../support/enrollment-acceptance-identity-gateway-assertion.ts';
import { makeEnrollmentApplicationCompositionSnapshot } from '../support/enrollment-application-composition.ts';
import { jsonBody } from '../support/response.ts';

const ORIGIN = 'http://commerce-customer-context.retirement.test';
const AUDIENCE = 'commerce-customer-context';
const ISSUER = 'http://market-retirement-owner-acceptance.test';
const KEY_ID = 'market-retirement-owner-acceptance';
const ACTION_KEY = 'commerce.customer-context.reserve-market-retirement';
const COMPOSITION_SOURCE_URL = 'https://composition.market-retirement-acceptance.test/active';

type CommerceCustomerContextDatabase = TestDatabaseFromClient<typeof commerceCustomerContextRelations>;
type VerifiedAssessment = Extract<MarketAffectedUseAssessmentResponse, { readonly outcome: 'VERIFIED' }>;

interface AcceptanceClockRow extends Record<string, unknown> {
  readonly evaluated_at: string;
  readonly expired_observed_at: string;
  readonly expired_valid_until: string;
  readonly observed_at: string;
  readonly valid_until: string;
}

interface ReservationRow extends Record<string, unknown> {
  readonly assessment_digest: string;
  readonly lifecycle: string;
  readonly reservation_version: number;
  readonly source_evidence: readonly { readonly sourceId: string }[];
}

const one = <Value>(values: readonly Value[], description: string): Value => {
  const [value] = values;
  if (value === undefined) {
    throw new Error(`Expected one ${description}`);
  }
  return value;
};

const singleUseRedemptionLive = Layer.sync(GatewayAssertionRedemptionService, () => {
  const consumed = new Set<string>();
  return {
    consume: ({ jti }) =>
      consumed.has(jti)
        ? Effect.fail(new GatewayAssertionReplayError({ reason: 'The Bearer assertion was already redeemed' }))
        : Effect.sync(() => {
            consumed.add(jti);
          }),
  };
});

const compositionSnapshot = Effect.fnUntraced(function* compositionSnapshot(
  clock: AcceptanceClockRow,
  options: Readonly<{ readonly expired?: boolean; readonly installedOwner?: boolean }> = {},
) {
  const snapshot = yield* makeEnrollmentApplicationCompositionSnapshot(
    ultramodernApiMarker.buildMarker,
    options.installedOwner === true ? ['commerce-cart'] : [],
  );
  const expired = options.expired === true;
  const decodedSnapshot = yield* Schema.decodeUnknownEffect(ActiveApplicationCompositionSnapshotSchema)({
    composition: snapshot.composition,
    observedAt: expired ? clock.expired_observed_at : clock.observed_at,
    validUntil: expired ? clock.expired_valid_until : clock.valid_until,
  });
  yield* buildApplicationCompositionCatalog(decodedSnapshot.composition).pipe(
    Effect.mapError((cause) => new Error(cause.reason, { cause })),
  );
  return decodedSnapshot;
});

const readAcceptanceClock = (database: CommerceCustomerContextDatabase) =>
  database.transaction((transaction) =>
    transaction
      .execute<AcceptanceClockRow>(
        sql`select
              to_char(statement_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as evaluated_at,
              to_char((statement_timestamp() - interval '2 hours') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as expired_observed_at,
              to_char((statement_timestamp() - interval '1 hour') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as expired_valid_until,
              to_char((statement_timestamp() - interval '1 minute') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as observed_at,
              to_char((statement_timestamp() + interval '1 hour') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as valid_until`,
        'objects',
      )
      .pipe(Effect.map((rows) => one(rows, 'acceptance clock row'))),
  );

const cleanupOwnerRows = (database: CommerceCustomerContextDatabase, tenantId: string) => () =>
  database.transaction((transaction) =>
    Effect.gen(function* cleanRetirementRows() {
      yield* transaction.execute(
        sql`delete from commerce_customer_context.market_retirement_reservations
             where tenant_id = ${tenantId}::uuid`,
        'objects',
      );
    }),
  );

const activateCustomerContext = (database: CommerceCustomerContextDatabase, tenantId: string) =>
  database.transaction((transaction) =>
    transaction.execute(
      sql`insert into core.tenant_module_states (tenant_id, module_key, state)
          values (${tenantId}::uuid, 'commerce.customer-context', 'active')
          on conflict (tenant_id, module_key) do update set state = excluded.state`,
      'objects',
    ),
  );

const seedBootstrapReference = (
  database: CommerceCustomerContextDatabase,
  input: Readonly<{
    readonly evaluatedAt: VerifiedAssessment['evaluatedAt'];
    readonly legalEntityId: string;
    readonly lifecycle: 'ACTIVE' | 'RETIRED';
    readonly marketId: string;
    readonly principalId: string;
    readonly tenantId: string;
  }>,
) =>
  database.transaction((transaction) => {
    const retained = input.lifecycle === 'RETIRED';
    return transaction.execute(
      sql`insert into commerce_customer_context.market_bootstrap_policy_revisions (
            policy_revision_id, legal_entity_id, tenant_id, scope_kind,
            effective_from, effective_to, lifecycle, idempotency_key,
            action_invocation_id, actor_principal_id, reason, default_channel_id,
            default_commerce_market_id, default_selling_legal_entity_id,
            applicable_from, applicable_to
          ) values (
            gen_random_uuid(), ${input.legalEntityId}::uuid, ${input.tenantId}::uuid, 'SELLER',
            (${input.evaluatedAt}::timestamptz - interval '2 days'),
            ${retained ? sql`(${input.evaluatedAt}::timestamptz - interval '1 day')` : sql`null`},
            ${input.lifecycle}, ${`market-retirement-http-${randomUUID()}`}, gen_random_uuid(),
            ${input.principalId}::uuid, 'Production HTTP Market retirement acceptance fixture',
            'web', ${input.marketId}, ${input.legalEntityId}::uuid,
            ${retained ? sql`null` : sql`(${input.evaluatedAt}::timestamptz - interval '2 days')`},
            ${retained ? sql`(${input.evaluatedAt}::timestamptz - interval '1 day')` : sql`null`}
          )`,
      'objects',
    );
  });

/**
 * The manager's access through the one gate: membership of the Tenant and its company, and a role of the
 * assessment Read and the reservation Action, projected into the SpiceDB the production runtime is pointed at.
 */
const installAssessmentPermission = Effect.fnUntraced(function* installAssessmentPermission(input: {
  readonly legalEntityId: string;
  readonly principalId: string;
  readonly tenantId: string;
}) {
  const configuration = yield* loadSpiceDbConfig({ envPath: '/dev/null' });
  const { caCertificate } = configuration;
  if (caCertificate === undefined) {
    return yield* Effect.die('SPICEDB_CA_CERT is required to reach SpiceDB over TLS');
  }
  yield* grantTestTenantRoleAccess({
    ...(yield* environmentTestAccessTarget),
    holders: [
      {
        capabilityKeys: [
          'commerce.customer-context.market-use.assess',
          'commerce.customer-context.market-retirement.reserve',
        ],
        principalId: input.principalId,
      },
    ],
    legalEntityIds: [input.legalEntityId],
    tenantId: input.tenantId,
  });
  return { caCertificate, endpoint: configuration.endpoint, preSharedKey: configuration.preSharedKey };
});

const configuredRuntime = (
  gateway: AcceptanceGatewayIssuer,
  environment: Readonly<Record<string, string>>,
  snapshotDocument: string | null,
) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const configuration = {
        ...environment,
        ONTOS_GATEWAY_ISSUER: gateway.issuer,
        ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({ keys: [gateway.publicJwk] }),
      };
      const sourceConfiguration =
        snapshotDocument === null
          ? configuration
          : { ...configuration, ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: COMPOSITION_SOURCE_URL };
      return makeCommerceCustomerContextApiRuntime(
        productionReadRuntimeLive,
        productionActionRuntimeLive,
        singleUseRedemptionLive,
        commercePortalAuthRealmUnavailableLive([ORIGIN]),
        Layer.mergeAll(
          ConfigProvider.layer(ConfigProvider.fromUnknown(sourceConfiguration)),
          Layer.succeed(FetchHttpClient.Fetch, async (input, init) => {
            const request = new Request(input, init);
            return request.url === COMPOSITION_SOURCE_URL
              ? new Response(snapshotDocument, { headers: { 'content-type': 'application/json' } })
              : await fetch(request);
          }),
        ),
        DatabaseConfigLive,
        ContextAccessLive,
      ).createHandler();
    }),
    (runtime) => Effect.promise(() => runtime.dispose()).pipe(Effect.orDie),
  );

type CommerceApiRuntime = Effect.Success<ReturnType<typeof configuredRuntime>>;

const send = (runtime: CommerceApiRuntime, request: Request) => Effect.promise(() => runtime.handler(request));

const authorizedRequest = Effect.fnUntraced(function* authorizedRequest(
  database: CommerceCustomerContextDatabase,
  gateway: AcceptanceGatewayIssuer,
  compositionRevision: string,
  principal: Readonly<{
    readonly authBindingId: string;
    readonly legalEntityId: string;
    readonly principalId: string;
    readonly tenantId: string;
  }>,
  path: string,
  payload: MarketAffectedUseAssessmentRequest | ReserveMarketRetirementPayload,
  idempotencyKey?: string,
) {
  const epochRows = yield* database.execute<{ readonly epoch: string }>(
    sql`select floor(extract(epoch from statement_timestamp()))::bigint::text as epoch`,
    'objects',
  );
  const issuedAt = Math.trunc(Number(one(epochRows, 'gateway deployment clock row').epoch));
  const gatewayPrincipal = {
    authBindingId: principal.authBindingId,
    authContextRef: `portal-session:${principal.authBindingId}`,
    authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
    authMethod: 'session',
    legalEntityId: principal.legalEntityId,
    principalId: principal.principalId,
    tenantId: principal.tenantId,
  };
  const assertion = yield* Effect.promise(
    async () =>
      await new SignJWT({
        compositionRevision,
        principal: gatewayPrincipal,
        targetBuildMarker: ultramodernApiMarker.buildMarker,
        ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
      })
        .setProtectedHeader({ alg: 'EdDSA', kid: gateway.keyId, typ: 'JWT' })
        .setAudience(AUDIENCE)
        .setExpirationTime(issuedAt + GATEWAY_ASSERTION_TTL_SECONDS)
        .setIssuedAt(issuedAt)
        .setIssuer(gateway.issuer)
        .setJti(randomUUID())
        .setSubject(principal.principalId)
        .sign(gateway.privateKey),
  );
  const requestHeaders = {
    authorization: `Bearer ${assertion}`,
    'content-type': 'application/json',
    origin: ORIGIN,
    'x-correlation-id': `market-retirement-${randomUUID()}`,
  };
  return new Request(`${ORIGIN}${path}`, {
    body: JSON.stringify(payload),
    headers: idempotencyKey === undefined ? requestHeaders : { ...requestHeaders, 'idempotency-key': idempotencyKey },
    method: 'POST',
  });
});

const reservePayload = (assessment: VerifiedAssessment): ReserveMarketRetirementPayload => ({
  assessmentDigest: assessment.assessmentDigest,
  evaluatedAt: assessment.evaluatedAt,
  marketRef: assessment.marketRef,
  marketRevision: assessment.marketRevision,
  operation: 'RESERVE',
  reason: 'Production HTTP Market retirement acceptance.',
  sourceEvidence: assessment.sourceEvidence,
  tenantId: assessment.tenantId,
});

const commitPayload = (reservation: ReserveMarketRetirementResult): ReserveMarketRetirementPayload => ({
  marketRef: reservation.marketRef,
  marketRevision: reservation.marketRevision,
  operation: 'COMMIT',
  reason: 'Production HTTP Market retirement acceptance committed.',
  reservationToken: reservation.reservationToken,
  reservationVersion: reservation.reservationVersion,
  tenantId: reservation.tenantId,
});

it.live(
  'serves production HTTP assessment and persists a retained-history-safe reservation through commit',
  () =>
    Effect.scoped(
      Effect.gen(function* productionHttpReservation() {
        const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
        const { admin: adminClient } = yield* testDatabaseClients;
        const database = yield* makeTestDatabaseFromClient(adminClient, commerceCustomerContextRelations);
        const coreDatabase = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
        const clock = yield* readAcceptanceClock(database);
        const snapshot = yield* compositionSnapshot(clock);
        yield* coreDatabase.transaction((transaction) =>
          Effect.gen(function* publishMarketComposition() {
            yield* lockApplicationCompositionPublication(transaction);
            const [predecessor] = yield* transaction
              .select({ revision: applicationCompositionAuthority.revision })
              .from(applicationCompositionAuthority)
              .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
            if (predecessor !== undefined && predecessor.revision !== snapshot.composition.revision) {
              yield* closeApplicationCompositionDurableAdmission(transaction, predecessor.revision);
              yield* drainApplicationCompositionAuthority(transaction, predecessor.revision);
            }
            yield* publishApplicationCompositionAuthority(transaction, snapshot);
          }),
        );
        const fixture = yield* makeLiveOperationFixture({
          access: 'allowed',
          actionKeys: [ACTION_KEY],
          authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
          compositionRevision: snapshot.composition.revision,
          runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
        });
        yield* Effect.addFinalizer(() => fixture.close().pipe(Effect.orDie));
        yield* Effect.addFinalizer(() =>
          coreDatabase.delete(outboxMessages).where(eq(outboxMessages.tenantId, fixture.tenantId)).pipe(Effect.orDie),
        );
        const cleanup = cleanupOwnerRows(database, fixture.tenantId);
        yield* Effect.addFinalizer(() => cleanup().pipe(Effect.orDie));
        yield* cleanup();
        yield* activateCustomerContext(database, fixture.tenantId);
        const spiceDb = yield* installAssessmentPermission({
          legalEntityId: fixture.legalEntityId,
          principalId: fixture.manager.principalId,
          tenantId: fixture.tenantId,
        });
        const marketId = randomUUID();
        yield* seedBootstrapReference(database, {
          evaluatedAt: clock.evaluated_at,
          legalEntityId: fixture.legalEntityId,
          lifecycle: 'RETIRED',
          marketId,
          principalId: fixture.manager.principalId,
          tenantId: fixture.tenantId,
        });
        const gateway = yield* makeAcceptanceGatewayIssuer(ISSUER, KEY_ID);
        const runtime = yield* configuredRuntime(
          gateway,
          {
            DATABASE_URL: connections.runtime.connectionString,
            SPICEDB_CA_CERT: spiceDb.caCertificate,
            SPICEDB_ENDPOINT: spiceDb.endpoint,
            SPICEDB_PRESHARED_KEY: spiceDb.preSharedKey,
          },
          yield* Schema.encodeEffect(Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema))(snapshot),
        );
        const principal = {
          authBindingId: fixture.manager.authBindingId,
          legalEntityId: fixture.legalEntityId,
          principalId: fixture.manager.principalId,
          tenantId: fixture.tenantId,
        };
        const marketRef = {
          moduleId: 'commerce.market-catalog',
          resourceId: marketId,
          resourceType: 'commerce.market-catalog.market',
          tenantId: fixture.tenantId,
        } as const;
        yield* fixture.grantResourceAccess(marketRef, fixture.manager.principalId, 'reader');
        const assessmentResponse = yield* send(
          runtime,
          yield* authorizedRequest(
            database,
            gateway,
            snapshot.composition.revision,
            principal,
            '/reads/market-affected-use-assessment',
            {
              evaluatedAt: clock.evaluated_at,
              marketRef,
              marketRevision: 7,
              tenantId: fixture.tenantId,
            },
          ),
        );
        const assessmentBody = yield* jsonBody(assessmentResponse);
        expect(assessmentResponse.status, JSON.stringify(assessmentBody)).toBe(200);
        const assessment = yield* Schema.decodeUnknownEffect(MarketAffectedUseAssessmentResponseSchema)(assessmentBody);
        expect(assessment.outcome).toBe('VERIFIED');
        const verified = yield* assessment.outcome === 'VERIFIED'
          ? Effect.succeed(assessment)
          : Effect.die(`Expected VERIFIED assessment, received ${assessment.outcome}`);
        expect(verified.liveBlockingReferences).toEqual({ bootstrapDefaults: [], currentProposals: [] });
        expect(verified.retainedHistoryReferences).toHaveLength(1);
        expect(
          EffectArray.sort(
            verified.sourceEvidence.map(({ sourceId }) => sourceId),
            Order.String,
          ),
        ).toEqual([
          'application-composition:commerce.cart:UNIMPLEMENTED',
          'application-composition:commerce.order:UNIMPLEMENTED',
          'commerce.customer-context.market-bootstrap-policy',
          'commerce.customer-context.purchase-proposals',
        ]);

        const reserveResponse = yield* send(
          runtime,
          yield* authorizedRequest(
            database,
            gateway,
            snapshot.composition.revision,
            principal,
            '/commerce-customer-context/actions/reserve-market-retirement',
            reservePayload(verified),
            randomUUID(),
          ),
        );
        expect(reserveResponse.status).toBe(200);
        const reservation = yield* jsonBody(reserveResponse).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(ReserveMarketRetirementResultSchema)),
        );
        expect(reservation.lifecycle).toBe('RESERVED');
        expect(reservation.reservationVersion).toBe(1);

        const commitResponse = yield* send(
          runtime,
          yield* authorizedRequest(
            database,
            gateway,
            snapshot.composition.revision,
            principal,
            '/commerce-customer-context/actions/reserve-market-retirement',
            commitPayload(reservation),
            randomUUID(),
          ),
        );
        expect(commitResponse.status).toBe(200);
        const committed = yield* jsonBody(commitResponse).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(ReserveMarketRetirementResultSchema)),
        );
        expect(committed).toMatchObject({ lifecycle: 'COMMITTED', reservationVersion: 2 });

        const rows = yield* database.transaction((transaction) =>
          transaction.execute<ReservationRow>(
            sql`select assessment_digest, lifecycle, reservation_version, source_evidence
                  from commerce_customer_context.market_retirement_reservations
                 where tenant_id = ${fixture.tenantId}::uuid
                   and market_resource_id = ${marketId}`,
            'objects',
          ),
        );
        const row = one(rows, 'Market retirement reservation row');
        expect(row).toMatchObject({
          assessment_digest: verified.assessmentDigest,
          lifecycle: 'COMMITTED',
          reservation_version: 2,
        });
        expect(
          EffectArray.sort(
            row.source_evidence.map(({ sourceId }) => sourceId),
            Order.String,
          ),
        ).toEqual(
          EffectArray.sort(
            verified.sourceEvidence.map(({ sourceId }) => sourceId),
            Order.String,
          ),
        );
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, commercePortalAuthPlatformCryptoLive))),
  30_000,
);

it.live(
  'fails production composition closed for missing, invalid, installed-owner, and expired global evidence',
  () =>
    Effect.scoped(
      Effect.gen(function* failClosedComposition() {
        const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
        const { admin: adminClient } = yield* testDatabaseClients;
        const database = yield* makeTestDatabaseFromClient(adminClient, commerceCustomerContextRelations);
        const coreDatabase = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
        const clock = yield* readAcceptanceClock(database);
        const snapshot = yield* compositionSnapshot(clock);
        yield* coreDatabase.transaction((transaction) =>
          Effect.gen(function* publishMarketComposition() {
            yield* lockApplicationCompositionPublication(transaction);
            const [predecessor] = yield* transaction
              .select({ revision: applicationCompositionAuthority.revision })
              .from(applicationCompositionAuthority)
              .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
            if (predecessor !== undefined && predecessor.revision !== snapshot.composition.revision) {
              yield* closeApplicationCompositionDurableAdmission(transaction, predecessor.revision);
              yield* drainApplicationCompositionAuthority(transaction, predecessor.revision);
            }
            yield* publishApplicationCompositionAuthority(transaction, snapshot);
          }),
        );
        const fixture = yield* makeLiveOperationFixture({
          access: 'allowed',
          actionKeys: [ACTION_KEY],
          authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
          compositionRevision: snapshot.composition.revision,
          runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
        });
        yield* Effect.addFinalizer(() => fixture.close().pipe(Effect.orDie));
        yield* Effect.addFinalizer(() =>
          coreDatabase.delete(outboxMessages).where(eq(outboxMessages.tenantId, fixture.tenantId)).pipe(Effect.orDie),
        );
        const cleanup = cleanupOwnerRows(database, fixture.tenantId);
        yield* Effect.addFinalizer(() => cleanup().pipe(Effect.orDie));
        yield* cleanup();
        yield* activateCustomerContext(database, fixture.tenantId);
        const spiceDb = yield* installAssessmentPermission({
          legalEntityId: fixture.legalEntityId,
          principalId: fixture.manager.principalId,
          tenantId: fixture.tenantId,
        });
        const gateway = yield* makeAcceptanceGatewayIssuer(ISSUER, `${KEY_ID}-fail-closed`);
        const principal = {
          authBindingId: fixture.manager.authBindingId,
          legalEntityId: fixture.legalEntityId,
          principalId: fixture.manager.principalId,
          tenantId: fixture.tenantId,
        };
        const commonEnvironment = {
          DATABASE_URL: connections.runtime.connectionString,
          SPICEDB_CA_CERT: spiceDb.caCertificate,
          SPICEDB_ENDPOINT: spiceDb.endpoint,
          SPICEDB_PRESHARED_KEY: spiceDb.preSharedKey,
        };
        const installedSnapshot = yield* compositionSnapshot(clock, { installedOwner: true });
        const expiredSnapshot = yield* compositionSnapshot(clock, { expired: true });
        const snapshotJson = Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema);
        const cases = [
          {
            authority: snapshot,
            label: 'missing',
            snapshotDocument: null,
            status: 503,
          },
          {
            authority: snapshot,
            label: 'invalid',
            snapshotDocument: '{"not":"a composition"}',
            status: 503,
          },
          {
            authority: installedSnapshot,
            label: 'installed owner',
            snapshotDocument: yield* Schema.encodeEffect(snapshotJson)(installedSnapshot),
            status: 503,
          },
          {
            authority: snapshot,
            label: 'expired global composition',
            snapshotDocument: yield* Schema.encodeEffect(snapshotJson)(expiredSnapshot),
            status: 503,
          },
        ] as const;
        let admittedRevision = snapshot.composition.revision;
        for (const scenario of cases) {
          if (admittedRevision !== scenario.authority.composition.revision) {
            const expectedRevision = admittedRevision;
            yield* coreDatabase.transaction((transaction) =>
              Effect.gen(function* publishCapturedOwnerCatalog() {
                yield* closeApplicationCompositionDurableAdmission(transaction, expectedRevision);
                yield* drainApplicationCompositionAuthority(transaction, expectedRevision);
                yield* publishApplicationCompositionAuthority(transaction, scenario.authority);
              }),
            );
            admittedRevision = scenario.authority.composition.revision;
          }
          const authorityRows = yield* coreDatabase.execute<{ readonly phase: string; readonly revision: string }>(
            sql`select phase, revision from core.application_composition_authority where authority_key = 'active'`,
            'objects',
          );
          expect(one(authorityRows, 'published composition authority'), scenario.label).toMatchObject({
            phase: 'active',
            revision: scenario.authority.composition.revision,
          });
          const runtime = yield* configuredRuntime(gateway, commonEnvironment, scenario.snapshotDocument);
          const marketId = randomUUID();
          const marketRef = {
            moduleId: 'commerce.market-catalog',
            resourceId: marketId,
            resourceType: 'commerce.market-catalog.market',
            tenantId: fixture.tenantId,
          } as const;
          yield* fixture.grantResourceAccess(marketRef, fixture.manager.principalId, 'reader');
          const response = yield* send(
            runtime,
            yield* authorizedRequest(
              database,
              gateway,
              scenario.authority.composition.revision,
              principal,
              '/reads/market-affected-use-assessment',
              {
                evaluatedAt: clock.evaluated_at,
                marketRef,
                marketRevision: 1,
                tenantId: fixture.tenantId,
              },
            ),
          );
          expect(response.status, scenario.label).toBe(scenario.status);
          expect(yield* Effect.promise(() => response.clone().json())).toMatchObject({
            retryable: true,
            status: 503,
            type: 'https://ontos.dev/problems/read-unavailable',
          });
          const reservations = yield* database.execute<{ readonly count: string }>(
            sql`select count(*)::text as count from commerce_customer_context.market_retirement_reservations
                where tenant_id = ${fixture.tenantId}::uuid`,
            'objects',
          );
          expect(one(reservations, 'native reservation count').count, scenario.label).toBe('0');
        }
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, commercePortalAuthPlatformCryptoLive))),
  30_000,
);

it.live(
  'rejects a live bootstrap reference through the production HTTP reservation',
  () =>
    Effect.scoped(
      Effect.gen(function* liveReferenceRejection() {
        const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
        const { admin: adminClient } = yield* testDatabaseClients;
        const database = yield* makeTestDatabaseFromClient(adminClient, commerceCustomerContextRelations);
        const coreDatabase = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
        const clock = yield* readAcceptanceClock(database);
        const snapshot = yield* compositionSnapshot(clock);
        yield* coreDatabase.transaction((transaction) =>
          Effect.gen(function* publishMarketComposition() {
            yield* lockApplicationCompositionPublication(transaction);
            const [predecessor] = yield* transaction
              .select({ revision: applicationCompositionAuthority.revision })
              .from(applicationCompositionAuthority)
              .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
            if (predecessor !== undefined && predecessor.revision !== snapshot.composition.revision) {
              yield* closeApplicationCompositionDurableAdmission(transaction, predecessor.revision);
              yield* drainApplicationCompositionAuthority(transaction, predecessor.revision);
            }
            yield* publishApplicationCompositionAuthority(transaction, snapshot);
          }),
        );
        const fixture = yield* makeLiveOperationFixture({
          access: 'allowed',
          actionKeys: [ACTION_KEY],
          authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
          compositionRevision: snapshot.composition.revision,
          runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
        });
        yield* Effect.addFinalizer(() => fixture.close().pipe(Effect.orDie));
        yield* Effect.addFinalizer(() =>
          coreDatabase.delete(outboxMessages).where(eq(outboxMessages.tenantId, fixture.tenantId)).pipe(Effect.orDie),
        );
        const cleanup = cleanupOwnerRows(database, fixture.tenantId);
        yield* Effect.addFinalizer(() => cleanup().pipe(Effect.orDie));
        yield* cleanup();
        yield* activateCustomerContext(database, fixture.tenantId);
        const spiceDb = yield* installAssessmentPermission({
          legalEntityId: fixture.legalEntityId,
          principalId: fixture.manager.principalId,
          tenantId: fixture.tenantId,
        });
        const marketId = randomUUID();
        yield* seedBootstrapReference(database, {
          evaluatedAt: clock.evaluated_at,
          legalEntityId: fixture.legalEntityId,
          lifecycle: 'ACTIVE',
          marketId,
          principalId: fixture.manager.principalId,
          tenantId: fixture.tenantId,
        });
        const gateway = yield* makeAcceptanceGatewayIssuer(ISSUER, `${KEY_ID}-live-reference`);
        const runtime = yield* configuredRuntime(
          gateway,
          {
            DATABASE_URL: connections.runtime.connectionString,
            SPICEDB_CA_CERT: spiceDb.caCertificate,
            SPICEDB_ENDPOINT: spiceDb.endpoint,
            SPICEDB_PRESHARED_KEY: spiceDb.preSharedKey,
          },
          yield* Schema.encodeEffect(Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema))(snapshot),
        );
        const marketRef = {
          moduleId: 'commerce.market-catalog',
          resourceId: marketId,
          resourceType: 'commerce.market-catalog.market',
          tenantId: fixture.tenantId,
        } as const;
        yield* fixture.grantResourceAccess(marketRef, fixture.manager.principalId, 'reader');
        const response = yield* send(
          runtime,
          yield* authorizedRequest(
            database,
            gateway,
            snapshot.composition.revision,
            {
              authBindingId: fixture.manager.authBindingId,
              legalEntityId: fixture.legalEntityId,
              principalId: fixture.manager.principalId,
              tenantId: fixture.tenantId,
            },
            '/reads/market-affected-use-assessment',
            {
              evaluatedAt: clock.evaluated_at,
              marketRef,
              marketRevision: 1,
              tenantId: fixture.tenantId,
            },
          ),
        );
        expect(response.status).toBe(200);
        const assessment = yield* jsonBody(response).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(MarketAffectedUseAssessmentResponseSchema)),
        );
        expect(assessment.outcome, JSON.stringify(assessment)).toBe('VERIFIED');
        const verified = yield* assessment.outcome === 'VERIFIED'
          ? Effect.succeed(assessment)
          : Effect.die(`Expected VERIFIED assessment, received ${assessment.outcome}`);
        expect(verified.liveBlockingReferences.bootstrapDefaults).toHaveLength(1);
        const reserveResponse = yield* send(
          runtime,
          yield* authorizedRequest(
            database,
            gateway,
            snapshot.composition.revision,
            {
              authBindingId: fixture.manager.authBindingId,
              legalEntityId: fixture.legalEntityId,
              principalId: fixture.manager.principalId,
              tenantId: fixture.tenantId,
            },
            '/commerce-customer-context/actions/reserve-market-retirement',
            reservePayload(verified),
            randomUUID(),
          ),
        );
        expect(reserveResponse.status).toBe(409);
        expect(
          yield* jsonBody(reserveResponse).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(ReserveMarketRetirementConflictProblemSchema)),
          ),
        ).toMatchObject({ code: 'LIVE_REFERENCE_CONFLICT', status: 409 });
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, commercePortalAuthPlatformCryptoLive))),
  30_000,
);

const reservationPath = '/commerce-customer-context/actions/reserve-market-retirement';

/**
 * One Legal Entity that administers its Market bootstrap defaults through the owner Action and assesses and
 * reserves retirement through the production HTTP runtime.
 */
const retirementOwner = Effect.fnUntraced(function* retirementOwner() {
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const { admin: adminClient } = yield* testDatabaseClients;
  const database = yield* makeTestDatabaseFromClient(adminClient, commerceCustomerContextRelations);
  const coreDatabase = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
  const clock = yield* readAcceptanceClock(database);
  const snapshot = yield* compositionSnapshot(clock);
  yield* coreDatabase.transaction((transaction) =>
    Effect.gen(function* publishMarketComposition() {
      yield* lockApplicationCompositionPublication(transaction);
      const [predecessor] = yield* transaction
        .select({ revision: applicationCompositionAuthority.revision })
        .from(applicationCompositionAuthority)
        .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
      if (predecessor !== undefined && predecessor.revision !== snapshot.composition.revision) {
        yield* closeApplicationCompositionDurableAdmission(transaction, predecessor.revision);
        yield* drainApplicationCompositionAuthority(transaction, predecessor.revision);
      }
      yield* publishApplicationCompositionAuthority(transaction, snapshot);
    }),
  );
  const fixture = yield* makeLiveOperationFixture({
    access: 'allowed',
    actionKeys: [ACTION_KEY, administerMarketBootstrapPolicyAction.descriptor.actionKey],
    applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
    authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
    compositionRevision: snapshot.composition.revision,
    expectedDeployment: ultramodernApiMarker,
    moduleKeys: ['commerce.customer-context'],
    ownerRegistration: commerceCustomerContextRegistration,
    runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
  });
  yield* Effect.addFinalizer(() => fixture.close().pipe(Effect.orDie));
  yield* Effect.addFinalizer(() =>
    coreDatabase.delete(outboxMessages).where(eq(outboxMessages.tenantId, fixture.tenantId)).pipe(Effect.orDie),
  );
  const cleanup = cleanupOwnerRows(database, fixture.tenantId);
  yield* Effect.addFinalizer(() => cleanup().pipe(Effect.orDie));
  yield* activateCustomerContext(database, fixture.tenantId);
  const spiceDb = yield* installAssessmentPermission({
    legalEntityId: fixture.legalEntityId,
    principalId: fixture.manager.principalId,
    tenantId: fixture.tenantId,
  });
  const context = yield* Layer.build(
    fixture.layer.pipe(Layer.provideMerge(commerceCustomerContextOwnerAuthorizationOverlayLive)),
  );
  const actions = Context.get(context, ActionRuntime);
  const principal = {
    authBindingId: fixture.manager.authBindingId,
    legalEntityId: fixture.legalEntityId,
    principalId: fixture.manager.principalId,
    tenantId: fixture.tenantId,
  };
  const administer = (change: typeof MarketBootstrapPolicyAdministrationPayloadSchema.Encoded) =>
    Schema.decodeEffect(MarketBootstrapPolicyAdministrationPayloadSchema)(change).pipe(
      Effect.flatMap((payload) =>
        actions.runAction({
          payload,
          principal: { ...fixture.manager, legalEntityId: fixture.legalEntityId },
          registration: administerMarketBootstrapPolicyAction,
          transport: {
            correlationId: randomUUID(),
            idempotencyKey: randomUUID(),
            targetModuleKey: 'commerce.customer-context',
          },
        }),
      ),
      Effect.provideContext(context),
    );
  const [startsAt, endsAt] = yield* database
    .execute<{ readonly ends_at: string; readonly starts_at: string }>(
      sql`select
            to_char((${clock.evaluated_at}::timestamptz - interval '2 days') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as starts_at,
            to_char((${clock.evaluated_at}::timestamptz - interval '1 day') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as ends_at`,
      'objects',
    )
    .pipe(Effect.map((rows) => [one(rows, 'start').starts_at, one(rows, 'end').ends_at] as const));
  const defaultFor = (revisionId: string, marketId: string, channelId?: string) => ({
    effectiveFrom: startsAt,
    effectiveTo: null,
    field: 'MARKET_BOOTSTRAP' as const,
    idempotencyKey: `market-retirement-cleanup-${revisionId}`,
    lifecycle: 'ACTIVE' as const,
    reason: 'Reference an exact Market as the default.',
    revisionId,
    scope:
      channelId === undefined
        ? { kind: 'SELLER' as const, sellingLegalEntityId: fixture.legalEntityId }
        : { channelId, kind: 'CHANNEL_SELLER' as const, sellingLegalEntityId: fixture.legalEntityId },
    value: {
      defaultChannelId: channelId ?? 'web',
      defaultCommerceMarketId: marketId,
      defaultSellingLegalEntityId: fixture.legalEntityId,
      kind: 'DEFAULT_MARKET_TUPLE' as const,
    },
  });
  const retire = (revisionId: string, expectedGeneration: number) =>
    administer({
      _tag: 'RETIRE_REVISION',
      effectiveAt: endsAt,
      expectedGeneration,
      idempotencyKey: `market-retirement-cleanup-end-${revisionId}`,
      reason: 'End the default so the Market can retire.',
      revisionId,
    });
  const gateway = yield* makeAcceptanceGatewayIssuer(ISSUER, `${KEY_ID}-cleanup`);
  const runtime = yield* configuredRuntime(
    gateway,
    {
      DATABASE_URL: connections.runtime.connectionString,
      SPICEDB_CA_CERT: spiceDb.caCertificate,
      SPICEDB_ENDPOINT: spiceDb.endpoint,
      SPICEDB_PRESHARED_KEY: spiceDb.preSharedKey,
    },
    yield* Schema.encodeEffect(Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema))(snapshot),
  );
  const marketRefFor = (resourceId: string) =>
    ({
      moduleId: 'commerce.market-catalog',
      resourceId,
      resourceType: 'commerce.market-catalog.market',
      tenantId: fixture.tenantId,
    }) as const;
  const grantMarket = (marketId: string) =>
    fixture.grantResourceAccess(marketRefFor(marketId), fixture.manager.principalId, 'reader');
  const post = (path: string, payload: MarketAffectedUseAssessmentRequest | ReserveMarketRetirementPayload) =>
    authorizedRequest(
      database,
      gateway,
      snapshot.composition.revision,
      principal,
      path,
      payload,
      path.startsWith('/reads/') ? undefined : randomUUID(),
    ).pipe(Effect.flatMap((request) => send(runtime, request)));
  const assess = Effect.fnUntraced(function* assess(marketId: string) {
    const response = yield* post('/reads/market-affected-use-assessment', {
      evaluatedAt: clock.evaluated_at,
      marketRef: marketRefFor(marketId),
      marketRevision: 1,
      tenantId: fixture.tenantId,
    });
    expect(response.status).toBe(200);
    const assessment = yield* jsonBody(response).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(MarketAffectedUseAssessmentResponseSchema)),
    );
    return yield* assessment.outcome === 'VERIFIED'
      ? Effect.succeed(assessment)
      : Effect.die(`Expected VERIFIED assessment, received ${assessment.outcome}`);
  });
  return {
    administer,
    assess,
    clock,
    database,
    defaultFor,
    endsAt,
    fixture,
    grantMarket,
    post,
    retire,
    startsAt,
  };
});

// #1806: a retirement reservation freezes the retained defaults of its own Market only. The seller keeps
// changing every other bootstrap default, including the history that still names the retired Market.
it.live(
  'closes a live default before retirement and keeps every other bootstrap default changeable afterwards',
  () =>
    Effect.scoped(
      Effect.gen(function* referenceCleanupBeforeRetirement() {
        const { administer, assess, database, defaultFor, endsAt, grantMarket, post, retire, startsAt } =
          yield* retirementOwner();
        const retiringMarketId = randomUUID();
        const otherMarketId = randomUUID();
        const retiringRevisionId = randomUUID();
        const otherRevisionId = randomUUID();
        yield* grantMarket(retiringMarketId);
        yield* grantMarket(otherMarketId);
        yield* administer({
          _tag: 'CREATE_REVISION',
          expectedGeneration: 0,
          revision: defaultFor(retiringRevisionId, retiringMarketId),
        });
        yield* administer({
          _tag: 'CREATE_REVISION',
          expectedGeneration: 1,
          revision: defaultFor(otherRevisionId, otherMarketId, 'mobile'),
        });

        const live = yield* assess(retiringMarketId);
        expect(live.liveBlockingReferences.bootstrapDefaults).toHaveLength(1);
        expect((yield* post(reservationPath, reservePayload(live))).status).toBe(409);

        // The owner's own Action ends the default; it asks nothing about the Market's lifecycle.
        expect(yield* retire(retiringRevisionId, 2)).toMatchObject({ changed: true, generation: 3 });
        const closed = yield* assess(retiringMarketId);
        expect(closed.liveBlockingReferences).toEqual({ bootstrapDefaults: [], currentProposals: [] });
        expect(closed.retainedHistoryReferences).toHaveLength(1);
        const reserved = yield* post(reservationPath, reservePayload(closed));
        expect(reserved.status).toBe(200);
        const reservation = yield* jsonBody(reserved).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(ReserveMarketRetirementResultSchema)),
        );

        // New use of the retiring Market and a rewrite of its retained default both stay refused. The Action
        // boundary drops the database cause, so the retained row is also changed in SQL to name the guard.
        const rewriteRetainedRow = Effect.exit(
          database.execute(
            sql`update commerce_customer_context.market_bootstrap_policy_revisions
                   set applicable_to = applicable_to - interval '1 hour'
                 where policy_revision_id = ${retiringRevisionId}::uuid`,
            'objects',
          ),
        );
        const expectRetiringMarketFrozen = Effect.fnUntraced(function* expectRetiringMarketFrozen(state: string) {
          const writes = [
            administer({
              _tag: 'CREATE_REVISION',
              expectedGeneration: 4,
              revision: defaultFor(randomUUID(), retiringMarketId, 'pos'),
            }),
            administer({
              _tag: 'RETIRE_REVISION',
              effectiveAt: startsAt,
              expectedGeneration: 4,
              idempotencyKey: `market-retirement-cleanup-backdate-${state}`,
              reason: 'Rewrite the retained default of a retiring Market.',
              revisionId: retiringRevisionId,
            }),
          ];
          for (const write of writes) {
            const refused = yield* Effect.result(write);
            assert(Result.isFailure(refused));
            expect(refused.failure, state).toMatchObject({
              code: 'PERSISTENCE_UNAVAILABLE',
              reason:
                'Customer Commerce Policy routine failed (customer-commerce-policy.persist-market-bootstrap-policy-state)',
              retryable: true,
            });
          }
          const rewritten = yield* rewriteRetainedRow;
          expect(
            Exit.isFailure(rewritten) &&
              Option.exists(
                findPostgresFailure(rewritten.cause),
                ({ constraint }) => constraint === 'market_retirement_reservation_conflict',
              ),
            state,
          ).toBe(true);
        });

        const kioskRevisionId = randomUUID();
        expect(
          yield* administer({
            _tag: 'CREATE_REVISION',
            expectedGeneration: 3,
            revision: defaultFor(kioskRevisionId, randomUUID(), 'kiosk'),
          }),
        ).toMatchObject({ changed: true, generation: 4 });
        yield* expectRetiringMarketFrozen('RESERVED');
        expect((yield* post(reservationPath, commitPayload(reservation))).status).toBe(200);
        yield* expectRetiringMarketFrozen('COMMITTED');

        // A replacement updates its predecessor and inserts its successor next to the retired Market's history.
        expect(
          yield* administer({
            _tag: 'REPLACE_REVISION',
            expectedGeneration: 4,
            replacedRevisionId: otherRevisionId,
            replacement: { ...defaultFor(randomUUID(), randomUUID(), 'mobile'), effectiveFrom: endsAt },
          }),
        ).toMatchObject({ changed: true, generation: 5 });
        // The replaced Market now holds retained history only, so it can retire as well.
        const released = yield* assess(otherMarketId);
        expect(released.liveBlockingReferences).toEqual({ bootstrapDefaults: [], currentProposals: [] });
        const secondReserved = yield* post(reservationPath, reservePayload(released));
        expect(secondReserved.status).toBe(200);
        const secondReservation = yield* jsonBody(secondReserved).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(ReserveMarketRetirementResultSchema)),
        );
        expect((yield* post(reservationPath, commitPayload(secondReservation))).status).toBe(200);
        // Two retired Markets in the history do not freeze the seller.
        expect(yield* retire(kioskRevisionId, 5)).toMatchObject({ changed: true, generation: 6 });
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, commercePortalAuthPlatformCryptoLive))),
  60_000,
);

/** Waits, polling in SQL for about ten seconds, until `count` sessions the query selects wait for a lock. */
const lockWaiters = (
  database: CommerceCustomerContextDatabase,
  query: SQL,
  count: number,
  polls = 500,
): Effect.Effect<void, unknown> =>
  database.execute<{ readonly waiting: number }>(query, 'objects').pipe(
    Effect.flatMap((rows) => {
      if (one(rows, 'waiter count').waiting === count) {
        return Effect.void;
      }
      return polls === 0
        ? Effect.die(`Expected ${count} sessions waiting for a lock`)
        : lockWaiters(database, query, count, polls - 1);
    }),
  );

const advisoryWaiters = (key: string) =>
  sql`select pg_sleep(0.02), count(*)::int as waiting from pg_locks
       where locktype = 'advisory' and not granted and objsubid = 1
         and ((classid::bigint << 32) | objid::bigint) = hashtextextended(${key}, 0)`;

const blockedSessions = sql`select pg_sleep(0.02), count(*)::int as waiting from pg_stat_activity
       where datname = current_database() and wait_event_type = 'Lock'`;

/**
 * Queues `first` on the held lock of `key`, then `second` behind it, and releases the lock once both wait. Core
 * orders the Actions of one Tenant on the Tenant row, so `second` waits there while `first` holds it. The lock is
 * held on its own connection, so the poll and both requests keep theirs.
 */
const queuedOnLock = Effect.fnUntraced(function* queuedOnLock<
  First,
  FirstError,
  FirstServices,
  Second,
  SecondError,
  SecondServices,
>(
  database: CommerceCustomerContextDatabase,
  lockConnection: CommerceCustomerContextDatabase,
  key: string,
  first: Effect.Effect<First, FirstError, FirstServices>,
  second: Effect.Effect<Second, SecondError, SecondServices>,
) {
  const held = yield* Deferred.make<boolean>();
  const release = yield* Deferred.make<boolean>();
  const holder = yield* Effect.forkChild(
    lockConnection.transaction((transaction) =>
      transaction
        .execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`, 'objects')
        .pipe(Effect.andThen(Deferred.succeed(held, true)), Effect.andThen(Deferred.await(release))),
    ),
  );
  yield* Deferred.await(held);
  // The release also runs when a wait fails, so the held transaction never outlives the test.
  const [firstAttempt, secondAttempt] = yield* Effect.gen(function* queueBoth() {
    const queuedFirst = yield* Effect.forkChild(Effect.exit(first));
    yield* lockWaiters(database, advisoryWaiters(key), 1);
    const queuedSecond = yield* Effect.forkChild(Effect.exit(second));
    yield* lockWaiters(database, blockedSessions, 2);
    return [queuedFirst, queuedSecond] as const;
  }).pipe(Effect.ensuring(Deferred.succeed(release, true)));
  yield* Fiber.join(holder);
  return [yield* Fiber.join(firstAttempt), yield* Fiber.join(secondAttempt)] as const;
});

// #1806: the two writers of a Market's new use meet at its retirement lock. The test holds that lock until both
// requests wait, so each order is forced and neither can slip past the other.
it.live(
  'serializes the production HTTP reservation with a concurrent new default, in either order',
  () =>
    Effect.scoped(
      Effect.gen(function* concurrentReservationAndNewUse() {
        const { administer, assess, database, defaultFor, endsAt, fixture, grantMarket, post, retire } =
          yield* retirementOwner();
        const lockConnection = yield* makeTestDatabaseFromClient(
          (yield* testDatabaseClients).admin,
          commerceCustomerContextRelations,
        );

        const closedMarket = Effect.fnUntraced(function* closedMarket(generation: number, channelId: string) {
          const marketId = randomUUID();
          const revisionId = randomUUID();
          yield* grantMarket(marketId);
          yield* administer({
            _tag: 'CREATE_REVISION',
            expectedGeneration: generation,
            revision: defaultFor(revisionId, marketId, channelId),
          });
          yield* retire(revisionId, generation + 1);
          return { assessment: yield* assess(marketId), marketId };
        });

        const retirementLockKey = (marketId: string) =>
          `${fixture.tenantId}:${fixture.legalEntityId}:market-retirement:${marketId}`;
        const durableUse = (marketId: string) =>
          database
            .execute<{ readonly live_defaults: number; readonly reservations: number }>(
              sql`select
                    (select count(*)::int from commerce_customer_context.market_bootstrap_policy_revisions
                      where tenant_id = ${fixture.tenantId}::uuid and default_commerce_market_id = ${marketId}
                        and lifecycle = 'ACTIVE' and applicable_to is null) as live_defaults,
                    (select count(*)::int from commerce_customer_context.market_retirement_reservations
                      where tenant_id = ${fixture.tenantId}::uuid and market_resource_id = ${marketId}) as reservations`,
              'objects',
            )
            .pipe(Effect.map((rows) => one(rows, 'durable Market use')));

        const newDefault = (generation: number, marketId: string, channelId: string) =>
          administer({
            _tag: 'CREATE_REVISION',
            expectedGeneration: generation,
            revision: { ...defaultFor(randomUUID(), marketId, channelId), effectiveFrom: endsAt },
          });

        // Reservation first: the late default is refused.
        const reservedFirst = yield* closedMarket(0, 'web');
        const [reservation, lateDefault] = yield* queuedOnLock(
          database,
          lockConnection,
          retirementLockKey(reservedFirst.marketId),
          post(reservationPath, reservePayload(reservedFirst.assessment)),
          newDefault(2, reservedFirst.marketId, 'pos'),
        );
        assert(Exit.isSuccess(reservation));
        expect(reservation.value.status).toBe(200);
        expect(Exit.isFailure(lateDefault)).toBe(true);
        expect(yield* durableUse(reservedFirst.marketId)).toEqual({ live_defaults: 0, reservations: 1 });

        // New default first: the assessment is no longer true, so nothing is reserved.
        const usedFirst = yield* closedMarket(2, 'mobile');
        const [earlierDefault, refused] = yield* queuedOnLock(
          database,
          lockConnection,
          retirementLockKey(usedFirst.marketId),
          newDefault(4, usedFirst.marketId, 'kiosk'),
          post(reservationPath, reservePayload(usedFirst.assessment)),
        );
        assert(Exit.isSuccess(earlierDefault));
        assert(Exit.isSuccess(refused));
        expect(refused.value.status).toBe(409);
        expect(yield* durableUse(usedFirst.marketId)).toEqual({ live_defaults: 1, reservations: 0 });
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, commercePortalAuthPlatformCryptoLive))),
  60_000,
);

import { randomUUID } from 'node:crypto';

import {
  closeApplicationCompositionDurableAdmission,
  ContextAccessLive,
  DatabaseConfigLive,
  drainApplicationCompositionAuthority,
  GatewayAssertionRedemptionService,
  GatewayAssertionReplayError,
  loadDatabaseConnectionPair,
  lockApplicationCompositionPublication,
  publishApplicationCompositionAuthority,
} from '@app/core-runtime';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { environmentTestAccessTarget, grantTestTenantRoleAccess } from '@app/core-runtime/testing/tenant-access';
import { eq, sql } from 'drizzle-orm';
import { NodeServices } from '@effect/platform-node';
import { DateTime, Effect, Layer, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';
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
import {
  makeCommerceCustomerContextApiRuntime,
  productionActionRuntimeLive,
  productionReadRuntimeLive,
} from '../../api/index.ts';
import { commercePortalAuthPlatformCryptoLive } from '../../api/portal-auth/deployment.ts';
import { commercePortalAuthRealmUnavailableLive } from '../../api/portal-auth/realm-unavailable.ts';
import { commerceCustomerContextRelations } from '../../src/database/schema.ts';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import {
  issueAcceptanceGatewayAssertion,
  makeAcceptanceGatewayIssuer,
} from '../support/enrollment-acceptance-identity-gateway-assertion.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';

import {
  enrollmentApplicationCompositionSnapshot,
  enrollmentApplicationCompositionVerificationLayer,
} from '../support/enrollment-application-composition.ts';
import { executeAdministerPurchaseCurrencyPolicyWithAuthorization } from '../../src/api/administer-purchase-currency-policy-action-client.ts';
import { executePurchaseCurrencyPolicyCurrentWithAuthorization } from '../../src/api/purchase-currency-policy-current-client.ts';
import { PurchaseCurrencyPolicyCurrentRequestSchema } from '../../shared/apis/purchase-currency-policy-current.ts';
import { PurchaseCurrencyPolicyAdministrationPayloadSchema } from '../../shared/domain/customer-commerce-policy-administration.ts';

const ORIGIN = 'http://commerce-customer-context.currency.test';
const AUDIENCE = 'commerce-customer-context';
const ISSUER = 'http://purchase-currency-owner-acceptance.test';
const KEY_ID = 'purchase-currency-owner-acceptance';
const ACTION_KEY = 'commerce.customer-context.administer-purchase-currency-policy';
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

it.live(
  'restricts currency administration, replays one write and reads the same seller policy after runtime restart',
  () =>
    Effect.scoped(
      Effect.gen(function* productionCurrencyPolicy() {
        const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
        const { admin: adminClient } = yield* testDatabaseClients;
        const database = yield* makeTestDatabaseFromClient(adminClient, commerceCustomerContextRelations);
        const coreDatabase = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
        const snapshot = yield* enrollmentApplicationCompositionSnapshot;
        yield* coreDatabase.transaction((transaction) =>
          Effect.gen(function* publishComposition() {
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
          databaseIdentities: FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
          runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
        });
        yield* Effect.addFinalizer(() => fixture.close().pipe(Effect.orDie));
        yield* Effect.addFinalizer(() =>
          coreDatabase.delete(outboxMessages).where(eq(outboxMessages.tenantId, fixture.tenantId)).pipe(Effect.orDie),
        );

        const { legalEntityId, legalEntityOnly: reader, manager, tenantId } = fixture;
        yield* database.transaction((transaction) =>
          transaction.execute(
            sql`insert into core.tenant_module_states (tenant_id, module_key, state)
          values (${tenantId}::uuid, 'commerce.customer-context', 'active')
          on conflict (tenant_id, module_key) do update set state = excluded.state`,
            'objects',
          ),
        );
        const spice = yield* loadSpiceDbConfig({ envPath: '/dev/null' });
        const caCertificate = yield* spice.caCertificate === undefined
          ? Effect.die('SPICEDB_CA_CERT is required')
          : Effect.succeed(spice.caCertificate);
        const read = 'commerce.customer-context.purchase-currency-policy.read';
        yield* grantTestTenantRoleAccess({
          ...(yield* environmentTestAccessTarget),
          holders: [
            {
              capabilityKeys: [read, 'commerce.customer-context.purchase-currency-policy.administer'],
              principalId: manager.principalId,
            },
            { capabilityKeys: [read], principalId: reader.principalId },
          ],
          legalEntityIds: [legalEntityId],
          tenantId,
        });
        const gateway = yield* makeAcceptanceGatewayIssuer(ISSUER, KEY_ID, snapshot);
        const configuration = enrollmentApplicationCompositionVerificationLayer(snapshot, {
          DATABASE_URL: connections.runtime.connectionString,
          ONTOS_GATEWAY_ISSUER: gateway.issuer,
          ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({ keys: [gateway.publicJwk] }),
          SPICEDB_CA_CERT: caCertificate,
          SPICEDB_ENDPOINT: spice.endpoint,
          SPICEDB_PRESHARED_KEY: spice.preSharedKey,
        });
        const start = Effect.acquireRelease(
          Effect.sync(() =>
            makeCommerceCustomerContextApiRuntime(
              productionReadRuntimeLive,
              productionActionRuntimeLive,
              singleUseRedemptionLive,
              commercePortalAuthRealmUnavailableLive([ORIGIN]),
              configuration,
              DatabaseConfigLive,
              ContextAccessLive,
            ).createHandler(),
          ),
          (runtime) => Effect.promise(() => runtime.dispose()).pipe(Effect.orDie),
        );
        const options = { baseUrl: ORIGIN, compositionRevision: snapshot.composition.revision };
        const credential = (actor: typeof manager) =>
          issueAcceptanceGatewayAssertion(
            coreDatabase,
            gateway,
            AUDIENCE,
            {
              authBindingId: actor.authBindingId,
              authContextRef: `portal-session:${actor.authBindingId}`,
              authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
              authMethod: 'session',
              legalEntityId,
              principalId: actor.principalId,
              tenantId,
            },
            undefined,
            { compositionRevision: options.compositionRevision, targetBuildMarker: ultramodernApiMarker.buildMarker },
          ).pipe(Effect.map((token) => `Bearer ${token}`));
        const at = DateTime.formatIso(yield* DateTime.now);
        const request = yield* Schema.decodeUnknownEffect(PurchaseCurrencyPolicyCurrentRequestSchema)({ at });
        const revisionId = randomUUID();
        const idempotencyKey = randomUUID();
        const scope = { kind: 'SELLER', sellingLegalEntityId: legalEntityId };
        const currencies = Intl.supportedValuesOf('currency');
        const value = {
          currencyCode: currencies[Number.parseInt(revisionId.slice(0, 8), 16) % currencies.length],
          kind: 'DEFAULT_CURRENCY',
        };
        const payload = yield* Schema.decodeUnknownEffect(PurchaseCurrencyPolicyAdministrationPayloadSchema)({
          _tag: 'CREATE_REVISION',
          expectedGeneration: 0,
          revision: {
            effectiveFrom: at,
            effectiveTo: null,
            field: 'PURCHASE_CURRENCY',
            idempotencyKey,
            lifecycle: 'ACTIVE',
            reason: 'Configure the fixture seller currency',
            revisionId,
            scope,
            value,
          },
        });
        const administer = (actor: typeof manager) =>
          credential(actor).pipe(
            Effect.flatMap((token) =>
              executeAdministerPurchaseCurrencyPolicyWithAuthorization(payload, token, randomUUID(), {
                ...options,
                idempotencyKey,
              }),
            ),
          );
        const current = credential(reader).pipe(
          Effect.flatMap((token) =>
            executePurchaseCurrencyPolicyCurrentWithAuthorization(request, token, randomUUID(), options),
          ),
        );
        const inFreshRuntime = <A, E>(program: Effect.Effect<A, E>) =>
          Effect.scoped(
            Effect.gen(function* runClient() {
              const runtime = yield* start;
              return yield* program.pipe(
                Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
                  runtime.handler(new Request(input, init)),
                ),
              );
            }),
          );
        const before = yield* inFreshRuntime(
          Effect.gen(function* configure() {
            expect(yield* Effect.flip(administer(reader))).toMatchObject({
              code: 'action_permission_denied',
              status: 403,
            });
            expect((yield* current).candidates).toEqual([]);
            const result = yield* administer(manager);
            expect(result).toMatchObject({ changed: true, generation: 1, revisionIds: [revisionId] });
            expect(yield* administer(manager)).toEqual(result);
            const configured = yield* current;
            expect(configured.candidates).toEqual([
              { effectiveFrom: at, effectiveTo: null, policyRevisionId: revisionId, scope, value },
            ]);
            expect(configured.completeness.ownerRevision).toBe('PURCHASE_CURRENCY:1');
            return configured;
          }),
        );
        expect(yield* inFreshRuntime(current)).toEqual(before);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, commercePortalAuthPlatformCryptoLive))),
  30_000,
);

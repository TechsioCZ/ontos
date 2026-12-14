// @effect-diagnostics nodeBuiltinImport:off -- Test-owned Ed25519 Assertion signing; expires: 2027-06-30.
// @effect-diagnostics strictEffectProvide:off -- Test-owned application root layers; expires: 2027-06-30.
import { generateKeyPairSync, sign } from 'node:crypto';

import { GatewayAssertionRedemptionService } from '@app/core-runtime';
import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import { makeActiveApplicationCompositionLayer } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { publishTestApplicationCompositionAuthority, testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { EXTERNAL_GATEWAY_ASSERTION_VERSION, GATEWAY_ASSERTION_TTL_SECONDS } from '@app/shared-contracts';
import { NodeCrypto } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { HttpApi, HttpApiBuilder, HttpRouter, HttpServer } from '@modern-js/bff-effect/effect-edge';
import { Clock, ConfigProvider, Context, DateTime, Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Base64Url } from 'effect/encoding';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { ModuleKeySchema, RecordKeySchema } from '@app/core-runtime/access/ids';
import { CoreDatabase } from '@app/core-runtime/db/client';
import { ReadRuntime, makeReadRuntime } from '../../packages/core-runtime/src/reads/runtime.ts';
import { testOperationalScopeResolver } from '../../packages/core-runtime/tests/fixtures/operational-scope.ts';
import { openModuleEntrypointGateway } from '../../packages/core-runtime/tests/support/open-module-entrypoint-gateway.ts';
import { ActionPrincipalVerifierLive } from '../../verticals/party-registry/api/auth/action-principal.ts';
import { organizationBusinessNameExportReadApiLive } from '../../verticals/party-registry/api/organization-business-name-export-read-server.ts';
import { partyRegistryApi } from '../../verticals/party-registry/shared/api.ts';
import { OrganizationBusinessNameExportRequestSchema } from '../../verticals/party-registry/shared/apis/organization-business-name-export.ts';
import { ultramodernApiMarker } from '../../verticals/party-registry/shared/ultramodern-build.ts';
import { executeOrganizationBusinessNameExportWithAuthorization } from '../../verticals/party-registry/src/api/organization-business-name-export-client.ts';
import { organizationBusinessNameExportRead } from '../../verticals/party-registry/src/api/organization-business-name-export.read.ts';
import { partyRegistryBackendRegistration } from '../../verticals/party-registry/vertical.runtime-declaration.ts';
import {
  openRuntimeCoreDatabase,
  templateDatabaseLayer,
  withAccessAdminCase,
} from '../../apps/shell-super-app/tests/support/access-admin-real-gate-fixture.ts';
import type {
  AccessAdminCase,
  Persona,
} from '../../apps/shell-super-app/tests/support/access-admin-real-gate-fixture.ts';

/*
 * The public organisation business-name export route (PRIV-02-T07, #1779) over its generated client, gateway
 * assertion verification and Core's Read runtime, decided by the REAL access gate: the decision engine over this
 * case's intent and the integration SpiceDB. What a caller may do is one real role assignment, added and ended through
 * the case's own tables, so each status below is the engine's answer and not a scripted outcome.
 *
 * The route's carrier admits the registered `party.registry.source-read` workload and the Commerce Customer Context
 * caller acting for a rights subject, so a person holding the export capability is refused as well. Substituted: the
 * assertion redemption store and the signing key. Not exercised: a seeded Party name, a source enrolment, Privacy's
 * approval and the Customer Context caller with a relayed subject. The admitted workload therefore stops at the owner
 * (503) and no name is ever returned: this shows that the engine, not a stub, keeps a refused caller out of the owner,
 * not a name flowing to an admitted one.
 */

const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const emptyContext = Context.makeUnsafe<unknown>(new Map());
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const EXPORT_CAPABILITY = 'party.registry.organization-business-name-export.read';
const PARTY_MODULE_KEY = 'party.registry';

const WORKLOAD_KEY = 'party.registry.source-read';

/** Registers the persona as the bound `party.registry.source-read` workload, as the owner's enrolment does. */
const registerWorkloadBinding = (accessCase: AccessAdminCase, persona: Persona) =>
  accessCase.admin
    .unsafe(
      `insert into core.access_workload_bindings (binding_id, incarnation, principal_id, status, tenant_id, workload_key)
       values (gen_random_uuid(), gen_random_uuid(), '${accessCase.ids.get(persona)?.principalId ?? ''}', 'active',
               '${accessCase.tenantId}', '${WORKLOAD_KEY}')`,
    )
    .pipe(Effect.orDie);

const revokeWorkloadBindings = (accessCase: AccessAdminCase, persona: Persona) =>
  accessCase.admin
    .unsafe(
      `update core.access_workload_bindings set status = 'revoked', revoked_at = now()
        where tenant_id = '${accessCase.tenantId}'
          and principal_id = '${accessCase.ids.get(persona)?.principalId ?? ''}'`,
    )
    .pipe(Effect.orDie);

/** The real gate's answer for the export Read's own carrier, as Core's Read runtime asks it. */
const decideExportRead = Effect.fn('BusinessNameExportRealGrant.decide')(function* decideExportRead(
  accessCase: AccessAdminCase,
  persona: Persona,
  company: string,
  partyId: string,
) {
  const { descriptor } = organizationBusinessNameExportRead;
  const decision = yield* accessCase.boundGate
    .decide({
      carrier: {
        accessActor: descriptor.accessActor,
        accessDeclaration: descriptor.accessDeclaration,
        accessWorkload: descriptor.accessWorkload,
        entrypoint: descriptor.entrypoint,
        schemaVersion: descriptor.schemaVersion,
      },
      legalEntityScope: descriptor.legalEntityScope,
      now: yield* DateTime.nowAsDate,
      scope: yield* accessCase.scopeFor(persona, company),
      target: { moduleKey: ModuleKeySchema.make(PARTY_MODULE_KEY), recordKey: RecordKeySchema.make(partyId) },
    })
    .pipe(Effect.orDie);
  return decision.outcome;
});

it.layer(templateDatabaseLayer, { excludeTestServices: true, timeout: '180 seconds' })(
  'the organisation name export route is decided by the real access gate',
  (suite) => {
    suite.effect(
      'refuses a caller without the grant over HTTP, admits one real grant to the owner and refuses again once it ends',
      () =>
        withAccessAdminCase((accessCase) =>
          Effect.scoped(
            Effect.gen(function* realGrantExportRoute() {
              const clock = yield* Clock.Clock;
              const composition = yield* makeApplicationCompositionSnapshotFixture(
                [ultramodernApiMarker.appId],
                ultramodernApiMarker.buildMarker,
              );
              yield* publishTestApplicationCompositionAuthority(
                yield* testCoreDatabase.pipe(Effect.provideService(PgClient.PgClient, accessCase.admin)),
                composition,
              );
              const company = accessCase.companies[0] ?? '';
              const principalOf = (persona: Persona) =>
                accessCase
                  .scopeFor(persona, company)
                  .pipe(Effect.flatMap(Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)), Effect.orDie);
              const member = yield* principalOf('member');
              const workload = yield* principalOf('workload');

              // The Read runtime the owner's Core host composes, over the case database, deciding at the real gate.
              const database = yield* openRuntimeCoreDatabase(accessCase);
              const readRuntime = makeReadRuntime(
                database,
                openModuleEntrypointGateway,
                testOperationalScopeResolver,
                {
                  legalEntities: () => Effect.succeed([]),
                  modules: () => Effect.succeed([]),
                  resources: () => Effect.succeed([]),
                  tenants: () => Effect.succeed([]),
                },
                { accessDecision: accessCase.boundGate, ownerRegistration: partyRegistryBackendRegistration },
              );
              const accessLayer = Layer.mergeAll(
                Layer.succeed(ReadRuntime, readRuntime),
                Layer.succeed(CoreDatabase, database),
              );

              const issuer = 'https://disposable-shell.ontos.test';
              const kid = 'party-business-name-export-real-grant';
              const trusted = yield* Effect.sync(() => generateKeyPairSync('ed25519'));
              const forged = yield* Effect.sync(() => generateKeyPairSync('ed25519'));
              const jwks = yield* encodeJson({
                keys: [{ ...trusted.publicKey.export({ format: 'jwk' }), alg: 'EdDSA', kid, use: 'sig' }],
              });
              const authorization = Effect.fn('BusinessNameExportRealGrant.authorization')(function* authorization(
                key: typeof trusted.privateKey,
                principal: typeof member,
              ) {
                const now = Math.floor((yield* clock.currentTimeMillis) / 1000);
                const header = Base64Url.encode(yield* encodeJson({ alg: 'EdDSA', kid, typ: 'JWT' }));
                const claims = Base64Url.encode(
                  yield* encodeJson({
                    aud: 'party-registry',
                    compositionRevision: composition.composition.revision,
                    exp: now + GATEWAY_ASSERTION_TTL_SECONDS,
                    iat: now,
                    iss: issuer,
                    jti: yield* nextId,
                    principal,
                    sub: principal.principalId,
                    targetBuildMarker: ultramodernApiMarker.buildMarker,
                    ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
                  }),
                );
                const content = `${header}.${claims}`;
                return `Bearer ${content}.${Base64Url.encode(sign(null, new TextEncoder().encode(content), key))}`;
              });

              const api = HttpApi.make('PartyRegistryApi').add(partyRegistryApi.groups.organizationBusinessNameExport);
              const handlers = organizationBusinessNameExportReadApiLive.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    ActionPrincipalVerifierLive,
                    makeActiveApplicationCompositionLayer(Effect.succeed(composition)),
                  ).pipe(Layer.provide(ActiveApplicationCompositionSourceLive), Layer.provide(FetchHttpClient.layer)),
                ),
                Layer.provide(Layer.succeed(GatewayAssertionRedemptionService, { consume: () => Effect.void })),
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
              const payload = yield* Schema.decodeEffect(OrganizationBusinessNameExportRequestSchema)({
                partyRef: {
                  moduleId: PARTY_MODULE_KEY,
                  resourceId: yield* nextId,
                  resourceType: 'party.registry.party',
                  tenantId: accessCase.tenantId,
                },
                sourceReference: {
                  occurrenceId: 'occurrence',
                  recordId: 'record',
                  source: { issuer: 'fixture', namespace: 'customers', recordType: 'organization', routeRef: 'route' },
                },
              });
              const exportName = Effect.fn('BusinessNameExportRealGrant.export')(function* exportName(
                key: typeof trusted.privateKey,
                principal: typeof member,
              ) {
                return yield* executeOrganizationBusinessNameExportWithAuthorization(
                  payload,
                  yield* authorization(key, principal),
                  yield* nextId,
                  { baseUrl: 'https://party.ontos.test', compositionRevision: composition.composition.revision },
                ).pipe(Effect.provideService(FetchHttpClient.Fetch, nativeFetch), Effect.flip);
              });

              // The Party record, as its owner's projection puts it in the company.
              yield* accessCase.writeRecord({
                moduleKey: PARTY_MODULE_KEY,
                persona: 'member',
                recordKey: payload.partyRef.resourceId,
              });
              const decideRead = (persona: Persona) =>
                decideExportRead(accessCase, persona, company, payload.partyRef.resourceId);

              // An assertion the Shell did not sign is not a caller.
              expect(yield* exportName(forged.privateKey, member)).toMatchObject({ status: 401 });
              // A signed-in person who holds nothing is refused before the owner.
              expect(yield* decideRead('member')).toBe('DENIED');
              expect(yield* exportName(trusted.privateKey, member)).toMatchObject({ status: 403 });
              // A grant of another capability is no grant of this one.
              yield* accessCase.assignRole({
                capabilityKeys: ['party.registry.contact-point.read'],
                legalEntityId: company,
                persona: 'member',
              });
              expect(yield* exportName(trusted.privateKey, member)).toMatchObject({ status: 403 });
              // The route admits the registered source-read workload, not a person: even a real grant of the export
              // capability to a person does not open it.
              yield* accessCase.assignRole({
                capabilityKeys: [EXPORT_CAPABILITY],
                legalEntityId: company,
                persona: 'member',
              });
              expect(yield* decideRead('member')).toBe('DENIED');
              expect(yield* exportName(trusted.privateKey, member)).toMatchObject({ status: 403 });
              // The same workload unregistered is refused; registered, the engine admits it and it reaches the owner, which answers 503 for want of a source enrolment.
              expect(yield* decideRead('workload')).toBe('DENIED');
              expect(yield* exportName(trusted.privateKey, workload)).toMatchObject({ status: 403 });
              yield* registerWorkloadBinding(accessCase, 'workload');
              expect(yield* decideRead('workload')).toBe('ALLOWED');
              expect(yield* exportName(trusted.privateKey, workload)).toMatchObject({ status: 503 });
              // Once the binding ends, the next request is refused again.
              yield* revokeWorkloadBindings(accessCase, 'workload');
              expect(yield* decideRead('workload')).toBe('DENIED');
              expect(yield* exportName(trusted.privateKey, workload)).toMatchObject({ status: 403 });
            }),
          ).pipe(Effect.provide(NodeCrypto.layer)),
        ),
      { timeout: 150_000 },
    );
  },
);

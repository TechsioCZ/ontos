import { Reactivity } from 'effect/reactivity';
import { PgClient } from '@effect/sql-pg';
// @rstest-environment happy-dom
// @rstest-environment-options {"url":"https://party.ontos.test"}
import { PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT } from '@app/party-registry-identity-contracts';
import { DatabaseConfig } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeGatewayScopeGrantRegistrar, makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makePartyDeniedAccess } from '../support/live-access-authority.ts';
import { addTestGatewayScopeGrantCleanup } from '@app/core-runtime/testing/gateway-scope-grant';
import { makeActiveApplicationCompositionLayer } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { HttpApi, HttpApiBuilder, HttpRouter, HttpServer } from '@modern-js/bff-effect/effect-edge';
import { eq } from 'drizzle-orm';
import { ConfigProvider, Context, DateTime, Effect, Layer, Match, Option, Redacted, Schema, Predicate } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { assert, expect, it } from 'effect-rstest';
import { FetchHttpClient, HttpClient, HttpClientResponse } from 'effect/http';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

import { EXTERNAL_GATEWAY_ASSERTION_VERSION, pinDocumentCompositionRevision } from '@app/shared-contracts';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { testCoreDatabase, deleteTestCoreOutbox } from '@app/core-runtime/testing/owner-evidence';
import { aresLookupReadApiLive } from '../../api/ares-lookup-read-server.ts';
import { ActionPrincipalVerifierLive } from '../../api/auth/action-principal.ts';
import {
  GatewayAssertionRedemptionDatabaseLive,
  GatewayAssertionRedemptionLive,
  gatewayAssertionRedemptionPgClient,
} from '../../api/auth/gateway-assertion-redemption.ts';
import { partyRegistryCommandsLive } from '../../api/party-command-server.ts';
import { partyContactPointsReadApiLive } from '../../api/party-contact-points-read-server.ts';
import { partyDetailReadApiLive } from '../../api/party-detail-read-server.ts';
import { partyOfficialIdentifierHistoryReadApiLive } from '../../api/party-official-identifier-history-read-server.ts';
import { partyRegistryApi } from '../../shared/api.ts';
import { partyRegistryBackendRegistration } from '../../vertical.runtime-declaration.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { deriveAresEvidenceApplication, makeAresAppliedEvidence } from '../../shared/domain/ares-application.ts';
import { AresSubjectEvidenceSchema, AresSubjectLookupIcoSchema } from '../../shared/domain/ares-evidence.ts';
import { IdentityCorrectionCommandSchema } from '../../shared/domain/correction-contracts.ts';
import { partySubjectKeyFromString } from '../../shared/domain/identity-contracts.ts';
import type { PartyRef } from '../../shared/resources/party.ts';
import { addContactPointAction } from '../../src/actions/add-contact-point.action.ts';
import { addPartyOfficialIdentifierAction } from '../../src/actions/add-party-official-identifier.action.ts';
import { correctPartyFactAction } from '../../src/actions/correct-party-fact.action.ts';
import { createPartyAction } from '../../src/actions/create-party.action.ts';
import { updatePartyAction } from '../../src/actions/update-party.action.ts';
import type { AresApplyRequest } from '../../src/api/action-gateway.ts';
import { makeOperationGateway } from '../../src/api/action-gateway.ts';
import { executeAresLookupWithAuthorization } from '../../src/api/ares-lookup-client.ts';
import {
  correctPartyFactWithAuthorization,
  createPartyWithAuthorization,
  updatePartyWithAuthorization,
} from '../../src/api/party-command-client.ts';
import { executePartyDetailWithAuthorization } from '../../src/api/party-detail-client.ts';
import { applyAresObservation } from '../../src/api/party-registry-client.ts';
import {
  partyContactPoints,
  partyFactAssertions,
  partyOfficialIdentifiers,
  partyRelations,
} from '../../src/db/schema.ts';
import { AresSubjectServiceLive } from '../../src/integrations/ares/ares-subject.service.ts';
import { preparePartyReconciliationNative } from '../support/party-reconciliation-native.fixture.ts';
import { partyCompositionSnapshot } from './application-composition.setup.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const nextUuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());

const subjectEvidence = [
  {
    kind: 'ACTOR_ATTESTATION' as const,
    basis: 'REVIEWED_DOCUMENT' as const,
    evidenceRef: 'live-review/ares',
    observedSubject: 'ORGANIZATION' as const,
    subjectKey: 'external-subject',
    statement: 'Reviewed a concrete external organization in its document',
  },
];
const withFreshSubjectKey = (item: (typeof subjectEvidence)[number]) =>
  nextUuid.pipe(Effect.map((subjectKey) => ({ ...item, subjectKey: partySubjectKeyFromString(subjectKey) })));
const rawSubject = {
  datumAktualizace: '2026-09-01',
  datumVzniku: '2020-01-01',
  ico: '27074358',
  icoId: 'live-provider-record',
  obchodniJmeno: 'Governed ARES organization',
  pravniForma: '112',
  sidlo: {
    cisloDomovni: 10,
    kodStatu: 'CZ',
    nazevObce: 'Praha',
    nazevUlice: 'Main',
    psc: '11000',
    textovaAdresa: 'Main 10, Praha',
  },
};
const emptyRequestContext = Context.makeUnsafe<unknown>(new Map());
const lookupIco = Schema.decodeSync(AresSubjectLookupIcoSchema)('27074358');

const nativeServices = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);

it.layer(Layer.merge(nativeServices, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'exported ARES coordinator uses real authorized HTTP commands, canonical persistence and reviewed correction',
    () =>
      Effect.gen(function* aresGovernedTestEffect() {
        const compositionSnapshot = yield* partyCompositionSnapshot;
        const isolated = yield* makeIsolatedNativeDatabaseFixture({
          compositionSnapshot,
          mode: 'schema-only',
          purpose: 'implementation-1096-address-source',
        });
        const native = yield* preparePartyReconciliationNative(isolated.connections);
        // The Party request identity serves every Action, Read and redemption in this owned clone.
        const connections = { ...isolated.connections, runtime: native.partyConfiguration };
        const grantRegistrar = makeGatewayScopeGrantRegistrar(
          native.issuer,
          PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT,
        );
        const fixture = yield* Effect.acquireRelease(
          makeLiveOperationFixture({
            access: 'allowed',
            actionKeys: [
              addContactPointAction,
              addPartyOfficialIdentifierAction,
              correctPartyFactAction,
              createPartyAction,
              updatePartyAction,
            ].map(({ descriptor }) => descriptor.actionKey),
            adminConnectionString: Redacted.make(connections.admin.connectionString),
            // The runtime's action boundary registers the staff namespace Shell-issued assertions name.
            authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
            compositionRevision: compositionSnapshot.composition.revision,
            ownerRegistration: partyRegistryBackendRegistration,
            runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
            bootstrapConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
            databaseIdentities: PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT,
          }).pipe(Effect.orDie),
          (resource) => resource.close().pipe(Effect.orDie),
        );
        const deniedAccess = makePartyDeniedAccess();
        const fixtureLayer = fixture.layer.pipe(Layer.provide(deniedAccess.layer));
        const adminClient = yield* makeTestPgClient(connections.admin.connectionString);
        const admin = yield* makeTestDatabaseFromClient(adminClient, partyRelations);
        const coreAdmin = yield* testCoreDatabase.pipe(Effect.provideService(PgClient.PgClient, adminClient));
        // Release only this disposable tenant's dispatch queue; retain append-only Core evidence.
        yield* Effect.addFinalizer(() => deleteTestCoreOutbox(adminClient, fixture.tenantId).pipe(Effect.orDie));
        // The registrar persists a gateway grant per issued assertion; remove this tenant's grants.
        yield* addTestGatewayScopeGrantCleanup(adminClient, [fixture.tenantId]);
        const managerWithLegalEntity = { ...fixture.manager, legalEntityId: fixture.legalEntityId };
        const compositionRevision = compositionSnapshot.composition.revision;
        const apiBaseUrl = '/party-registry-api';
        yield* pinDocumentCompositionRevision(compositionRevision);
        const { privateKey, publicKey } = yield* Effect.promise(() => generateKeyPair('Ed25519'));
        const kid = `ares-live-${yield* nextUuid}`;
        const issuer = 'https://disposable-shell.ontos.test';
        const publicJwk = yield* Effect.promise(exportJWK.bind(undefined, publicKey));
        const jwk = { ...publicJwk, alg: 'EdDSA', kid, use: 'sig' };
        const encodedPublicJwks = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
          keys: [jwk],
        });
        // The operation gateway issuer contract has no requirements, so assertion IDs come from the captured service.
        const crypto = yield* SecureRandom.SecureRandom;
        const sign = Effect.fn('AresGovernedTest.sign')(function* signAssertion(
          principal: typeof fixture.manager & { readonly legalEntityId?: string },
        ) {
          const assertionId = yield* Effect.orDie(crypto.uuidV4());
          // Grants use PostgreSQL time; derive both claims from it to preserve the exact 300-second JWT lifetime.
          const [databaseNow] = yield* adminClient<{ readonly nowSeconds: number }>`
            select floor(extract(epoch from now()))::int as "nowSeconds"
          `.pipe(Effect.orDie);
          assert.isOk(databaseNow);
          const issuedAtEpochSeconds = databaseNow.nowSeconds;
          const expiresAtEpochSeconds = issuedAtEpochSeconds + 300;
          const token = yield* Effect.promise(() =>
            new SignJWT({
              principal,
              compositionRevision: compositionSnapshot.composition.revision,
              targetBuildMarker: ultramodernApiMarker.buildMarker,
              ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
            })
              .setProtectedHeader({ kid, alg: 'EdDSA', typ: 'JWT' })
              .setIssuer(issuer)
              .setAudience('party-registry')
              .setSubject(principal.principalId)
              .setIssuedAt(issuedAtEpochSeconds)
              .setExpirationTime(expiresAtEpochSeconds)
              .setJti(assertionId)
              .sign(privateKey),
          );
          // Shell registers each issued assertion before the token leaves the issuer.
          const grant = {
            assertion: Redacted.make(token),
            audience: 'party-registry',
            expiresAtEpochSeconds,
            jti: assertionId,
            principalId: principal.principalId,
            tenantId: principal.tenantId,
          };
          yield* grantRegistrar
            .register(
              principal.legalEntityId === undefined ? grant : { ...grant, legalEntityId: principal.legalEntityId },
            )
            .pipe(Effect.orDie);
          return token;
        });
        const authorization = () => sign(managerWithLegalEntity).pipe(Effect.map((token) => `Bearer ${token}`));
        const gateway = makeOperationGateway(({ compositionRevision: requestedRevision }) => {
          expect(requestedRevision).toBe(compositionRevision);
          return sign(managerWithLegalEntity).pipe(
            Effect.map((signedToken) => ({ apiBaseUrl, compositionRevision, expiresAt: 0, token: signedToken })),
          );
        });
        let providerRequests = 0;
        const provider = HttpClient.make((request, url) => {
          expect(url.href).toBe('https://ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty/27074358');
          providerRequests += 1;
          return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(rawSubject)));
        });
        const upstream = AresSubjectServiceLive.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, provider)));
        const redemption = GatewayAssertionRedemptionLive.pipe(
          Layer.provide(GatewayAssertionRedemptionDatabaseLive),
          Layer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient)),
          Layer.provide(Reactivity.layer),
          Layer.provide(Layer.succeed(DatabaseConfig, connections.runtime)),
        );
        const api = HttpApi.make('PartyRegistryApi')
          .add(partyRegistryApi.groups.partyCommands)
          .add(partyRegistryApi.groups.aresLookup)
          .add(partyRegistryApi.groups.partyDetail)
          .add(partyRegistryApi.groups.partyOfficialIdentifierHistory)
          .add(partyRegistryApi.groups.partyContactPoints);
        const handlers = Layer.mergeAll(
          partyRegistryCommandsLive,
          partyDetailReadApiLive,
          partyOfficialIdentifierHistoryReadApiLive,
          partyContactPointsReadApiLive,
          aresLookupReadApiLive.pipe(Layer.provide(upstream)),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              ActionPrincipalVerifierLive,
              makeActiveApplicationCompositionLayer(Effect.succeed(compositionSnapshot)),
            ).pipe(Layer.provide(ActiveApplicationCompositionSourceLive), Layer.provide(FetchHttpClient.layer)),
          ),
          Layer.provide(redemption),
          Layer.provide(fixtureLayer),
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                ONTOS_GATEWAY_ISSUER: issuer,
                ONTOS_GATEWAY_PUBLIC_JWKS: encodedPublicJwks,
              }),
            ),
          ),
        );
        const app = yield* Effect.acquireRelease(
          Effect.sync(() =>
            HttpRouter.toWebHandler(
              HttpApiBuilder.layer(api).pipe(
                Layer.provide(handlers),
                Layer.provideMerge(fixtureLayer),
                Layer.provideMerge(upstream),
                Layer.provide(HttpServer.layerServices),
                Layer.provide(
                  Layer.effect(
                    HttpRouter.HttpRouter,
                    HttpRouter.HttpRouter.pipe(Effect.map((router) => router.prefixed(apiBaseUrl))),
                  ),
                ),
                Layer.provide(NodeCrypto.layer),
              ),
              { disableLogger: true },
            ),
          ),
          (resource) => Effect.promise(resource.dispose.bind(resource)).pipe(Effect.orDie),
        );
        const inMemoryFetch: typeof fetch = (input, init) => {
          const request = new Request(input, init);
          expect(new URL(request.url).pathname.startsWith(`${apiBaseUrl}/`)).toBe(true);
          expect(request.headers.get('x-ontos-composition-revision')).toBe(compositionRevision);
          return app.handler(request, emptyRequestContext);
        };
        const runHttpEffect = <Success, Failure>(effect: Effect.Effect<Success, Failure>) =>
          effect.pipe(Effect.provideService(FetchHttpClient.Fetch, inMemoryFetch));
        const baseUrl = `https://party.ontos.test${apiBaseUrl}`;
        const options = Effect.gen(function* commandOptions() {
          return {
            baseUrl,
            compositionRevision,
            correlationId: yield* nextUuid,
            idempotencyKey: yield* nextUuid,
          };
        });
        const create = Effect.fn('AresGovernedTest.create')(function* createEffect() {
          const created = yield* runHttpEffect(
            createPartyWithAuthorization(
              {
                candidate: {
                  partyType: 'ORGANIZATION',
                  firstName: 'Personal source',
                  lastName: 'Retained surname',
                  officialIdentifiers: [],
                  evidenceRefs: ['live-review/ares'],
                  subjectEvidence: yield* Effect.all(subjectEvidence.map((item) => withFreshSubjectKey(item))),
                  provenance: { method: 'DOCUMENT', source: 'live-acceptance' },
                  validFrom: DateTime.makeUnsafe('2020-01-01T00:00:00.000Z'),
                },
              },
              yield* authorization(),
              yield* options,
            ),
          );
          assert.isOk(created.outcome === 'CREATED');
          return created.partyRef;
        });
        const lookup = Effect.fn('AresGovernedTest.lookup')(function* lookupEffect() {
          return yield* runHttpEffect(
            executeAresLookupWithAuthorization({ ico: lookupIco }, yield* authorization(), yield* nextUuid, {
              baseUrl,
              compositionRevision,
            }),
          );
        });
        const detail = Effect.fn('AresGovernedTest.detail')(function* detailEffect(partyRef: PartyRef) {
          return yield* runHttpEffect(
            executePartyDetailWithAuthorization(
              { partyRef, includeFactHistory: true },
              yield* authorization(),
              yield* nextUuid,
              { baseUrl, compositionRevision },
            ),
          );
        });
        const state = Effect.fn('AresGovernedTest.state')(() =>
          Effect.all(
            {
              assertions: admin
                .select()
                .from(partyFactAssertions)
                .where(eq(partyFactAssertions.tenantId, fixture.tenantId)),
              contacts: admin
                .select()
                .from(partyContactPoints)
                .where(eq(partyContactPoints.tenantId, fixture.tenantId)),
              core: fixture.evidence(coreAdmin),
              identifiers: admin
                .select()
                .from(partyOfficialIdentifiers)
                .where(eq(partyOfficialIdentifiers.tenantId, fixture.tenantId)),
            },
            { concurrency: 4 },
          ),
        );
        const partyRef = yield* create();
        const replayAuthorization = yield* authorization();
        const replayLookup = () =>
          nextUuid.pipe(
            Effect.flatMap((correlationId) =>
              runHttpEffect(
                executeAresLookupWithAuthorization({ ico: lookupIco }, replayAuthorization, correlationId, {
                  baseUrl,
                  compositionRevision,
                }),
              ),
            ),
          );
        yield* replayLookup();
        const providerRequestsBeforeReplay = providerRequests;
        const replayRejected = yield* replayLookup().pipe(
          Effect.as(false),
          Effect.catchTag('AresLookupAuthenticationProblem', () => Effect.succeed(true)),
        );
        expect(replayRejected).toBe(true);
        expect(providerRequests).toBe(providerRequestsBeforeReplay);
        const observation = yield* lookup();
        const encodedObservation = yield* Schema.encodeEffect(AresSubjectEvidenceSchema)(observation);
        const requestFor = (target: PartyRef) =>
          Effect.gen(function* aresApplyRequest() {
            const applyRequest: AresApplyRequest = {
              correlationId: yield* nextUuid,
              observation: encodedObservation,
              partyRef: target,
              userConfirmed: true,
              selections: [
                {
                  fact: 'BUSINESS_NAME',
                  route: 'PARTY_UPDATE',
                  idempotencyKey: yield* nextUuid,
                  payload: {
                    partyRef: target,
                    businessName: rawSubject.obchodniJmeno,
                    expectedRevision: 1,
                    validFrom: observation.observedAt,
                    provenanceMethod: 'ARES_USER_CONFIRMED',
                    provenanceSource: 'ARES',
                  },
                },
                {
                  fact: 'ICO',
                  route: 'IDENTIFIER_ADD',
                  idempotencyKey: yield* nextUuid,
                  payload: {
                    partyRef: target,
                    identifier: {
                      identifierType: 'ICO',
                      value: '27074358',
                    },
                    validFrom: observation.observedAt,
                    provenanceMethod: 'ARES_USER_CONFIRMED',
                    provenanceSource: 'ARES',
                  },
                },
                {
                  fact: 'REGISTERED_ADDRESS',
                  route: 'CONTACT_POINT_ADD',
                  idempotencyKey: yield* nextUuid,
                  payload: {
                    partyRef: target,
                    privacyClassification: 'PUBLIC',
                    validFrom: observation.observedAt,
                    contactPoint: {
                      type: 'ADDRESS',
                      address: {
                        addressLine1: 'Main 10',
                        city: 'Praha',
                        countryCode: 'CZ',
                        postalCode: '11000',
                      },
                      purposes: [
                        {
                          preferred: false,
                          purpose: 'REGISTERED',
                          registryContext: {
                            jurisdiction: 'CZ',
                            registryKey: 'ARES',
                          },
                        },
                      ],
                    },
                    provenance: {
                      authoritative: true,
                      evidenceReference: 'live-review/ares',
                      method: 'PROVIDER_OBSERVATION',
                      source: 'EXTERNAL_EVIDENCE',
                    },
                  },
                },
              ],
            };
            return applyRequest;
          });
        const request = yield* requestFor(partyRef);
        const beforeUnconfirmed = yield* state();
        const unconfirmed = yield* runHttpEffect(
          applyAresObservation({ ...request, userConfirmed: false }, { gateway, baseUrl }).pipe(Effect.result),
        );
        assert.isOk('failure' in unconfirmed && Predicate.isTagged(unconfirmed.failure, 'AresApplySelectionInvalid'));

        const afterUnconfirmed = yield* state();
        expect(afterUnconfirmed.core.invocations.length).toBe(beforeUnconfirmed.core.invocations.length);
        const applied = yield* runHttpEffect(applyAresObservation(request, { gateway, baseUrl }));
        const appliedMessage = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(applied);
        assert.isOk(Predicate.isTagged(applied, 'AresApplyCompleted'), appliedMessage);

        expect(applied.completed.length).toBe(3);
        const persisted = yield* state();
        expect(persisted.identifiers.length).toBe(1);
        expect(persisted.contacts.length).toBe(1);
        const identifierEvidence = persisted.identifiers[0]?.externalEvidence;
        const contactEvidence = persisted.contacts[0]?.externalEvidence;
        assert.ok(identifierEvidence);
        assert.ok(contactEvidence);
        expect(identifierEvidence.queryIco).toBe('27074358');
        expect(identifierEvidence.observedAt).toBe(encodedObservation.observedAt);
        expect(identifierEvidence.servedAt).toBe(encodedObservation.servedAt);
        expect(identifierEvidence.providerChangedOn).toBe(encodedObservation.providerChangedOn);
        expect(identifierEvidence.providerRecordRef).toBe(encodedObservation.providerRecordRef);
        expect(contactEvidence.observedAt).toBe(encodedObservation.observedAt);
        expect(contactEvidence.providerChangedOn).toBe(encodedObservation.providerChangedOn);
        expect(contactEvidence.providerRecordRef).toBe(encodedObservation.providerRecordRef);
        expect(
          persisted.assertions.find((item) => item.factKind === 'BUSINESS_NAME')?.externalEvidence?.decidedAt,
        ).toBe(encodedObservation.servedAt);
        expect(persisted.core.events.length).toBe(4);
        expect(persisted.core.outbox.length).toBe(4);
        assert.isOk(persisted.core.invocations.every((item) => item.status === 'succeeded'));

        const replay = yield* runHttpEffect(applyAresObservation(request, { gateway, baseUrl }));
        assert.isOk(Predicate.isTagged(replay, 'AresApplyCompleted'));

        expect(replay.completed.length).toBe(0);
        expect(replay.skipped.length).toBe(3);
        const afterReplay = yield* state();
        expect(afterReplay.core.events.length).toBe(persisted.core.events.length);
        // v2: the one access gate decides this ARES read (O62); a principal it does not admit is
        // refused before any provider work. The fixture scripts its gate per capability, so the
        // refusal of this one principal is named on the fixture's own per-request owner seam.
        deniedAccess.deny(fixture.denied.principalId);
        const deniedGateway = makeOperationGateway(({ compositionRevision: requestedRevision }) => {
          expect(requestedRevision).toBe(compositionRevision);
          return sign(fixture.denied).pipe(
            Effect.map((signedToken) => ({ apiBaseUrl, compositionRevision, expiresAt: 0, token: signedToken })),
          );
        });
        const denied = yield* runHttpEffect(
          applyAresObservation(request, { gateway: deniedGateway, baseUrl }).pipe(Effect.result),
        );
        assert.isOk('failure' in denied && Predicate.isTagged(denied.failure, 'AresLookupForbiddenProblem'));

        const afterDenied = yield* state();
        expect(afterDenied.core.invocations.length).toBe(persisted.core.invocations.length);

        const collisionParty = yield* create();
        const collision = yield* runHttpEffect(
          applyAresObservation(yield* requestFor(collisionParty), { gateway, baseUrl }),
        );
        const collisionOutcome = Match.value(collision).pipe(
          Match.tag('AresApplyCompleted', (outcome) => outcome),
          Match.orElse(() => assert.fail(`Expected independent fact acceptance, received ${collision._tag}`)),
        );
        expect(collisionOutcome.completed.length).toBe(3);
        expect(collisionParty).not.toEqual(partyRef);
        const afterCollision = yield* state();
        expect(afterCollision.identifiers.filter((item) => item.normalizedValue === lookupIco)).toHaveLength(2);
        expect(afterCollision.contacts.length).toBe(2);
        const collisionDetail = yield* detail(collisionParty);
        expect(collisionDetail.party.partyRef).toEqual(collisionParty);
        expect(Option.getOrUndefined(collisionDetail.party.businessName ?? Option.none())).toBe(
          rawSubject.obchodniJmeno,
        );
        expect(Option.getOrUndefined(collisionDetail.party.firstName ?? Option.none())).toBe('Personal source');
        expect(Option.getOrUndefined(collisionDetail.party.lastName ?? Option.none())).toBe('Retained surname');
        expect(collisionDetail.party.partyType).toBe('ORGANIZATION');
        expect(Option.getOrUndefined(collisionDetail.party.displayName ?? Option.none())).toBe(
          rawSubject.obchodniJmeno,
        );

        const erroneousParty = yield* create();
        const logical = deriveAresEvidenceApplication({
          canonical: {
            archived: false,
            businessName: null,
            icoValues: [],
            identityAmbiguous: false,
            partyType: 'ORGANIZATION',
            registeredAddresses: [],
          },
          decidedAt: encodedObservation.servedAt,
          evidence: encodedObservation,
          selectedFacts: ['BUSINESS_NAME'],
          userConfirmed: true,
        });
        const [decision] = logical.factDecisions;
        assert.isOk(decision);

        yield* runHttpEffect(
          updatePartyWithAuthorization(
            {
              partyRef: erroneousParty,
              businessName: 'Clerical wrong name',
              expectedRevision: 1,
              validFrom: observation.observedAt,
              provenanceMethod: 'ARES_USER_CONFIRMED',
              provenanceSource: 'ARES',
              externalEvidence: makeAresAppliedEvidence(logical, decision),
            },
            yield* authorization(),
            yield* options,
          ),
        );
        const erroneous = yield* detail(erroneousParty);
        const assertion = erroneous.currentFactAssertions.find((item) => item.factKind === 'BUSINESS_NAME');
        assert.isOk(assertion);

        const correctionPayload = yield* Schema.decodeEffect(IdentityCorrectionCommandSchema)({
          partyId: erroneousParty.resourceId,
          factKind: 'BUSINESS_NAME' as const,
          targetAssertionId: assertion.assertionId,
          replacementValue: rawSubject.obchodniJmeno,
          evidenceRefs: ['live-review/ares'],
          evidenceSource: 'MANUAL_REVIEW' as const,
          policyVersion: 'party-correction.v1' as const,
          reasonCode: 'WRONG_IDENTITY_VALUE' as const,
          provenance: { method: 'DOCUMENT_REVIEW', source: 'live-acceptance' },
          subjectEvidence,
        });
        const beforeReview = yield* state();
        const review = yield* runHttpEffect(
          applyAresObservation(
            {
              correlationId: yield* nextUuid,
              observation: encodedObservation,
              partyRef: erroneousParty,
              userConfirmed: true,
              selections: [
                {
                  fact: 'BUSINESS_NAME',
                  route: 'PARTY_CORRECTION',
                  idempotencyKey: yield* nextUuid,
                  payload: correctionPayload,
                },
              ],
            },
            { gateway, baseUrl },
          ),
        );
        const reviewOutcome = Match.value(review).pipe(
          Match.tag('AresApplyDeferred', (outcome) => outcome),
          Match.orElse(() => assert.fail(`Expected deferred review, received ${review._tag}`)),
        );
        expect(reviewOutcome.application.outcome).toBe('CORRECTION_CANDIDATE');
        expect(reviewOutcome.correctionCandidates[0]?.targetAssertionId).toBe(assertion.assertionId);
        const afterReview = yield* state();
        expect(afterReview.core.invocations.length).toBe(beforeReview.core.invocations.length);
        yield* runHttpEffect(
          correctPartyFactWithAuthorization(correctionPayload, yield* authorization(), yield* options),
        );
        const corrected = yield* detail(erroneousParty);
        expect(Option.getOrUndefined(corrected.party.displayName ?? Option.none())).toBe(rawSubject.obchodniJmeno);
        expect(Option.getOrUndefined(corrected.party.businessName ?? Option.none())).toBe(rawSubject.obchodniJmeno);
        expect(Option.getOrUndefined(corrected.party.firstName ?? Option.none())).toBe('Personal source');
        expect(Option.getOrUndefined(corrected.party.lastName ?? Option.none())).toBe('Retained surname');
        expect(corrected.party.partyType).toBe('ORGANIZATION');
        const correctedState = yield* state();
        assert.isOk(
          correctedState.assertions.some(
            (item) => item.assertionId === assertion.assertionId && item.state !== 'ACTIVE',
          ),
        );

        assert.isOk(providerRequests >= 1);
      }),
    120_000,
  );
});

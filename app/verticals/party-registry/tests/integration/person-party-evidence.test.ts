import {
  makeActiveApplicationCompositionLayer,
  ReadRuntime,
  runAction,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import { makeGatewayScopeGrantRegistrar, makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { bindGatewayPrincipalVerifier } from '@app/gateway-principal-verifier/server';
import { DELEGATED_GATEWAY_ASSERTION_VERSION, GATEWAY_ASSERTION_TTL_SECONDS } from '@app/shared-contracts';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { DateTime, Effect, Layer, Predicate, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';
import { eq } from 'drizzle-orm';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { createPartyAction } from '../../src/actions/create-party.action.ts';
import { personPartyEvidenceRead } from '../../src/api/person-party-evidence.read.ts';
import { makeGatewayAssertionRedemption } from '../../src/auth/gateway-assertion-redemption-runtime.ts';
import { makePartyDatabase } from '../../src/db/client.ts';
import { parties } from '../../src/db/schema.ts';
import { partyRegistryBackendRegistration } from '../../vertical.runtime-declaration.ts';
import { makePartyDeniedAccess } from '../support/live-access-authority.ts';
import { preparePartyReconciliationNative } from '../support/party-reconciliation-native.fixture.ts';

/*
 * The narrow PERSON evidence Privacy reads for a signed-in shop customer it relays: a delegated assertion, real
 * PostgreSQL under the Party request role, and no name or contact data in any answer. The fixture's access gate is
 * scripted; that a delegated `identity` call asks no Permission is Core's own rule and is proven there.
 */

// The CCC-owned portal namespace as deployment data; Party Registry takes no dependency on that module for it.
const COMMERCE_NAMESPACE = 'ontos.commerce.portal.better-auth.v1';
const capability = 'party.registry.person-party-evidence.read';
const names = ['Evidence', 'Archived', 'Organization proof'] as const;
const privacyBuildMarker = 'privacy-fixture-build';

const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);

it.layer(services, { excludeTestServices: true })((suite) => {
  suite.effect(
    'answers a relayed storefront customer only whether a Party is a current person',
    () =>
      Effect.gen(function* personPartyEvidence() {
        // The two deployments this call involves, as an in-memory composition: no built output is read.
        const snapshot = yield* makeApplicationCompositionSnapshotFixture(['party-registry', 'privacy'], {
          'party-registry': ultramodernApiMarker.buildMarker,
          privacy: privacyBuildMarker,
        });
        // Its own database, so the composition authority this call publishes is nobody else's.
        const isolated = yield* makeIsolatedNativeDatabaseFixture({
          compositionSnapshot: snapshot,
          mode: 'schema-only',
          purpose: 'github-1412-consent-owner-reads',
        });
        const native = yield* preparePartyReconciliationNative(isolated.connections);
        const fixture = yield* Effect.acquireRelease(
          makeLiveOperationFixture({
            access: { 'party.registry.party.create': 'allowed', [capability]: 'allowed' },
            actionKeys: [createPartyAction.descriptor.actionKey],
            adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
            allowedAudiences: ['party-registry'],
            authenticationNamespaceId: COMMERCE_NAMESPACE,
            compositionRevision: snapshot.composition.revision,
            ownerRegistration: partyRegistryBackendRegistration,
            runtimeConnectionString: Redacted.make(native.partyConfiguration.connectionString),
          }),
          (resource) => resource.close().pipe(Effect.orDie),
        );
        const { executor: admin } = yield* makePartyDatabase(isolated.connections.admin);
        const partyDatabase = yield* makePartyDatabase(native.partyConfiguration);
        const redemption = makeGatewayAssertionRedemption(partyDatabase.executor);
        const registrar = makeGatewayScopeGrantRegistrar(native.issuer);
        const compositionContext = yield* Layer.build(makeActiveApplicationCompositionLayer(Effect.succeed(snapshot)));
        const pair = yield* Effect.tryPromise(() => generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true }));
        const publicJwk = yield* Effect.tryPromise(() => exportJWK(pair.publicKey));
        const issuer = 'https://person-party-evidence.ontos.test';
        const keyId = 'person-party-evidence';
        const verifier = bindGatewayPrincipalVerifier('party-registry', ultramodernApiMarker);
        const deniedAccess = makePartyDeniedAccess();
        const context = yield* Layer.build(fixture.layer.pipe(Layer.provide(deniedAccess.layer)));
        const runtime = yield* ReadRuntime.pipe(Effect.provideContext(context));
        const crypto = yield* SecureRandom.SecureRandom;
        const decodePrincipal = Schema.decodeEffect(TrustedPrincipalContextSchema);
        const operator = yield* decodePrincipal({ ...fixture.manager, legalEntityId: fixture.legalEntityId });
        // A person of the portal namespace who came through a storefront, holding no Party Registry right.
        const customer = yield* decodePrincipal({
          ...fixture.manager,
          legalEntityId: fixture.legalEntityId,
          trustedStorefrontId: yield* crypto.uuidV4(),
        });
        const withoutStorefront = operator;
        const relay = { appId: 'privacy', buildMarker: privacyBuildMarker, principalId: yield* crypto.uuidV4() };
        // Only the real verifier may attach the assertion's calling module and private database-scope provenance.
        const verify = Effect.fn('PersonPartyEvidenceTest.verify')(function* verify(
          actor: typeof operator,
          act?: typeof relay,
        ) {
          const [databaseClock] = yield* native.issuer<{
            readonly nowSeconds: number;
          }>`select floor(extract(epoch from clock_timestamp()))::int as "nowSeconds"`;
          const issuedAt = yield* Schema.decodeUnknownEffect(Schema.Number)(databaseClock?.nowSeconds);
          const expiresAt = issuedAt + GATEWAY_ASSERTION_TTL_SECONDS;
          const jti = yield* crypto.uuidV4();
          const principal = yield* Schema.encodeEffect(TrustedPrincipalContextSchema)(actor);
          const claims = {
            compositionRevision: snapshot.composition.revision,
            principal,
            targetBuildMarker: ultramodernApiMarker.buildMarker,
          };
          const assertion = Redacted.make(
            yield* Effect.tryPromise(() =>
              new SignJWT(
                act === undefined
                  ? { ...claims, ver: 2 }
                  : { ...claims, act, ver: DELEGATED_GATEWAY_ASSERTION_VERSION },
              )
                .setProtectedHeader({ alg: 'EdDSA', kid: keyId, typ: 'JWT' })
                .setIssuer(issuer)
                .setAudience('party-registry')
                .setSubject(actor.principalId)
                .setIssuedAt(issuedAt)
                .setExpirationTime(expiresAt)
                .setJti(jti)
                .sign(pair.privateKey),
            ),
          );
          yield* registrar.register({
            assertion,
            audience: 'party-registry',
            expiresAtEpochSeconds: expiresAt,
            jti,
            legalEntityId: fixture.legalEntityId,
            principalId: actor.principalId,
            tenantId: actor.tenantId,
          });
          return yield* verifier
            .verifyAndRedeem(Redacted.make(`Bearer ${Redacted.value(assertion)}`), {
              environment: {
                ONTOS_GATEWAY_ISSUER: issuer,
                ONTOS_GATEWAY_PUBLIC_JWKS: yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
                  keys: [{ ...publicJwk, alg: 'EdDSA', kid: keyId, use: 'sig' }],
                }),
              },
              redemption,
            })
            .pipe(Effect.provideContext(compositionContext));
        });

        const createParty = Effect.fnUntraced(function* createParty(
          partyType: 'ORGANIZATION' | 'PERSON',
          name: (typeof names)[number],
        ) {
          const subject = {
            basis: 'DIRECT_INTERACTION' as const,
            evidenceRef: 'person-evidence',
            kind: 'ACTOR_ATTESTATION' as const,
            observedSubject: partyType,
            statement: 'Met this concrete external party',
            subjectKey: yield* crypto.uuidV4(),
          };
          const identity =
            partyType === 'PERSON'
              ? { firstName: name, officialIdentifiers: [] }
              : { businessName: name, officialIdentifiers: [{ identifierType: 'ICO' as const, value: '27074358' }] };
          const created = yield* runAction({
            payload: {
              candidate: {
                ...identity,
                evidenceRefs: ['person-evidence'],
                partyType,
                provenance: { method: 'DIRECT_INTERACTION', source: 'person-party-evidence' },
                subjectEvidence: [subject],
                validFrom: '2020-01-01T00:00:00.000Z',
              },
            },
            principal: yield* verify(operator),
            registration: createPartyAction,
            transport: {
              correlationId: yield* crypto.uuidV4(),
              idempotencyKey: yield* crypto.uuidV4(),
              targetModuleKey: 'party.registry',
            },
          }).pipe(Effect.provideContext(context));
          return created.outcome === 'CREATED'
            ? created.partyRef
            : yield* Effect.die(`Expected a new ${partyType} Party, not ${created.outcome}`);
        });
        const person = yield* createParty('PERSON', 'Evidence');
        const archived = yield* createParty('PERSON', 'Archived');
        const organization = yield* createParty('ORGANIZATION', 'Organization proof');
        yield* admin
          .update(parties)
          .set({ archivedAt: DateTime.toDateUtc(yield* DateTime.now) })
          .where(eq(parties.partyId, archived.resourceId));

        const read = (reader: typeof operator, partyRef: typeof person) =>
          verify(reader, relay).pipe(
            Effect.flatMap((principal) =>
              runtime.runRead({
                input: { partyRef },
                principal,
                registration: personPartyEvidenceRead,
                transport: { correlationId: 'person-party-evidence' },
              }),
            ),
            Effect.provideContext(context),
          );

        const current = yield* read(customer, person);
        const encoded = yield* Schema.encodeEffect(personPartyEvidenceRead.descriptor.resultSchema)(current);
        expect(Object.keys(encoded).toSorted()).toEqual(['_tag', 'ownerRevision', 'partyRef', 'typeAssertions']);
        const [notCurrent, currentPerson] = personPartyEvidenceRead.descriptor.resultSchema.members;
        expect(Schema.is(currentPerson)(current)).toBe(true);
        expect(encoded).toMatchObject({ ownerRevision: 1, partyRef: person });
        const serialized = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(encoded);
        for (const name of names) {
          expect(serialized).not.toContain(name);
        }

        const absent = { ...person, resourceId: yield* crypto.uuidV4() };
        for (const partyRef of [absent, archived, organization]) {
          expect(Schema.is(notCurrent)(yield* read(customer, partyRef))).toBe(true);
        }
        // A relayed requester who did not come through a storefront is refused alike for any Party.
        for (const partyRef of [person, absent]) {
          const refused = yield* Effect.flip(read(withoutStorefront, partyRef));
          expect(Predicate.isTagged(refused, 'ReadPermissionDenied')).toBe(true);
        }
      }),
    400_000,
  );
});

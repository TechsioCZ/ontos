import { GatewayAssertionRedemptionService } from '@app/core-runtime/auth/gateway-assertion-redemption';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { loadDatabaseConnectionPair, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { ActiveApplicationCompositionSnapshotSchema } from '@app/core-runtime/modules/active-application-composition';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { ActiveApplicationCompositionSource } from '@app/core-runtime/testing/application-composition-source';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { EXTERNAL_GATEWAY_ASSERTION_VERSION, GATEWAY_ASSERTION_TTL_SECONDS } from '@app/shared-contracts';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import { HttpApi, HttpApiBuilder, HttpRouter, HttpServer } from '@modern-js/bff-effect/effect-edge';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Clock, ConfigProvider, Context, Effect, Layer, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import { ActionPrincipalVerifierLive } from '../../api/auth/action-principal.ts';
import { evaluateProcessingEligibilityActionApiLive } from '../../api/evaluate-processing-eligibility-action-server.ts';
import { processingEligibilityReadApiLive } from '../../api/processing-eligibility-read-server.ts';
import { privacyApi } from '../../shared/api.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { evaluateProcessingEligibilityAction } from '../../src/actions/evaluate-processing-eligibility.action.ts';
import { PrivacyApplicabilityBusinessFactAuthorityLive } from '../../src/actions/privacy-applicability-business-fact-authority-service.ts';
import { eligibilityEvidence } from '../../src/database/schema.ts';
import { privacyRegistration } from '../../vertical.registration.ts';

/*
 * #1781 A: the default generic eligibility authority is not configured.
 *
 * REAL: the Action and Read HTTP handlers, the Privacy principal verifier, Core's Action and Read runtimes on native
 * PostgreSQL, the owner service factories and repository, and the default `PrivacyApplicabilityBusinessFactAuthorityLive`.
 * SUBSTITUTED: the access gate's answer, the composition authority lock (the fixture's own), the gateway signing key,
 * the composition snapshot and its source, and assertion redemption.
 * NOT run: the deployed `api/index.ts` assembly.
 */

const nativeServices = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Reactivity.layer);
const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());

it.live(
  'answers 503 on the Action and the Read and commits nothing while the eligibility authority is unavailable',
  () =>
    Effect.scoped(
      Effect.gen(function* unavailableEligibility() {
        const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
        const composition = yield* makeApplicationCompositionSnapshotFixture(
          ['privacy'],
          ultramodernApiMarker.buildMarker,
        );
        const fixture = yield* Effect.acquireRelease(
          makeLiveOperationFixture({
            access: 'allowed',
            authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
            compositionRevision: composition.composition.revision,
            moduleKeys: ['privacy.core'],
            ownerRegistration: privacyRegistration,
            runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
          }),
          (value) => value.close().pipe(Effect.orDie),
        );
        const context = yield* Layer.build(fixture.layer);
        const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
          ...fixture.manager,
          legalEntityId: fixture.legalEntityId,
        });

        const issuer = 'https://shell.privacy-eligibility.test';
        const { privateKey, publicKey } = yield* Effect.promise(() => generateKeyPair('Ed25519'));
        const publicJwk = {
          ...(yield* Effect.promise(() => exportJWK(publicKey))),
          alg: 'EdDSA',
          kid: 'privacy-eligibility',
          use: 'sig',
        };
        const configuration = Layer.mergeAll(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              ONTOS_GATEWAY_ISSUER: issuer,
              ONTOS_GATEWAY_PUBLIC_JWKS: yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
                keys: [publicJwk],
              }),
            }),
          ),
          Layer.succeed(ActiveApplicationCompositionSource, {
            load: Effect.succeed(
              yield* Schema.encodeEffect(Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema))(
                composition,
              ),
            ),
          }),
        );
        const redemption = Layer.succeed(GatewayAssertionRedemptionService, { consume: () => Effect.void });
        const api = HttpApi.make('PrivacyApi')
          .add(privacyApi.groups.evaluateProcessingEligibilityAction)
          .add(privacyApi.groups.processingEligibility);
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            HttpRouter.toWebHandler(
              HttpApiBuilder.layer(api).pipe(
                Layer.provide(
                  Layer.mergeAll(evaluateProcessingEligibilityActionApiLive, processingEligibilityReadApiLive),
                ),
                Layer.provideMerge(RequestSchemaProblemLive),
                Layer.provideMerge(ActionPrincipalVerifierLive.pipe(Layer.provide(configuration))),
                Layer.provideMerge(
                  Layer.mergeAll(
                    Layer.succeedContext(context),
                    PrivacyApplicabilityBusinessFactAuthorityLive.pipe(Layer.provide(NodeCrypto.layer)),
                    redemption,
                    NodeCrypto.layer,
                    HttpServer.layerServices,
                  ),
                ),
              ),
              { disableLogger: true },
            ),
          ),
          (resource) => Effect.promise(() => resource.dispose()).pipe(Effect.orDie),
        );

        const post = Effect.fn('EligibilityUnavailable.post')(function* post(
          path: string,
          body: string,
          idempotencyKey?: string,
          claimed: typeof principal = principal,
        ) {
          const issuedAt = Math.floor((yield* Clock.currentTimeMillis) / 1000);
          const jti = yield* nextId;
          const token = yield* Effect.promise(() =>
            new SignJWT({
              compositionRevision: composition.composition.revision,
              principal: claimed,
              targetBuildMarker: ultramodernApiMarker.buildMarker,
              ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
            })
              .setProtectedHeader({ alg: 'EdDSA', kid: publicJwk.kid, typ: 'JWT' })
              .setIssuer(issuer)
              .setAudience('privacy')
              .setSubject(claimed.principalId)
              .setIssuedAt(issuedAt)
              .setExpirationTime(issuedAt + GATEWAY_ASSERTION_TTL_SECONDS)
              .setJti(jti)
              .sign(privateKey),
          );
          const headers = new Headers({
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            'x-correlation-id': 'privacy-eligibility-unavailable',
          });
          if (idempotencyKey !== undefined) {
            headers.set('idempotency-key', idempotencyKey);
          }
          const response = yield* Effect.promise(() =>
            server.handler(
              new Request(`https://privacy.example${path}`, { body, headers, method: 'POST' }),
              Context.empty(),
            ),
          );
          return { body: yield* Effect.promise(() => response.text()), status: response.status };
        });

        const intendedScope = {
          controllerRef: 'controller:one',
          dataCategoryRefs: ['category:email'],
          operation: 'send-email',
          processingScopeRef: { scopeId: 'scope:one', scopeType: 'privacy.processing-scope' },
          purposeRef: 'purpose:marketing',
          purposeVersionId: yield* nextId,
          recipientRefs: ['recipient:mail'],
          subjectRef: {
            moduleId: 'privacy.core',
            resourceId: 'subject:one',
            resourceType: 'privacy.core.privacy-subject',
            tenantId: fixture.tenantId,
          },
        };
        const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
        const actionBody = yield* encode({ evidenceId: 'eligibility-evidence:one', intendedScope });
        const idempotencyKey = yield* nextId;
        // The second send is the same operation under the same key: still unavailable, never "already committed".
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const action = yield* post('/privacy/actions/evaluate-processing-eligibility', actionBody, idempotencyKey);
          expect(action.status).toBe(503);
          expect(action.body).toContain('"code":"privacy_operation_persistence_unavailable"');
          expect(action.body).toContain('"retryable":true');
          expect(action.body).not.toContain('not configured');
        }
        const read = yield* post('/reads/processing-eligibility', yield* encode({ intendedScope }));
        expect(read.status).toBe(503);
        // The Read's own problem, so an unrelated infrastructure 503 cannot pass.
        expect(read.body).toContain('ProcessingEligibilityUnavailableProblem');

        // A validly signed assertion for another Tenant, Legal Entity or Principal is refused before any invocation.
        const strangers = {
          legalEntity: { ...principal, legalEntityId: yield* nextId },
          principal: { ...principal, principalId: yield* nextId },
          tenant: { ...principal, tenantId: yield* nextId },
        };
        const refusals: Record<string, number> = {};
        for (const [kind, claimed] of Object.entries(strangers)) {
          const claim = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)(claimed);
          const action = yield* post(
            '/privacy/actions/evaluate-processing-eligibility',
            actionBody,
            yield* nextId,
            claim,
          );
          refusals[kind] = action.status;
        }
        expect(refusals).toEqual({ legalEntity: 403, principal: 403, tenant: 403 });

        const rows = yield* fixture
          .prepareOwner((transaction) => transaction.select().from(eligibilityEvidence), 'required')
          .pipe(Effect.provideContext(context));
        expect(rows).toEqual([]);
        const admin = yield* Layer.build(
          PgClient.layer({ url: Redacted.make(connections.admin.connectionString) }).pipe(
            Layer.provideMerge(Reactivity.layer),
          ),
        );
        const evidence = yield* fixture.evidence(yield* testCoreDatabase.pipe(Effect.provide(admin)));
        // The Action reached Core's invocation ledger, so the empty owner and effect tables are not an early refusal.
        expect(evidence.invocations.map(({ actionKey }) => actionKey)).toEqual([
          evaluateProcessingEligibilityAction.descriptor.actionKey,
        ]);
        // `received` stays executable under the same key; `rejected` would burn it.
        expect(evidence.invocations[0]?.status).toBe('received');
        expect(evidence.events).toEqual([]);
        expect(evidence.outbox).toEqual([]);
      }),
    ).pipe(Effect.provide(nativeServices)),
  180_000,
);

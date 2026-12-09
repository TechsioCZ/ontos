import { randomUUID } from 'node:crypto';

import {
  ActionRuntime,
  ContextAccess,
  DatabaseConfig,
  GatewayAssertionRedemptionService,
  extractVerticalRuntimeSafeDescriptors,
  OntosModuleDeploymentContractSchema,
  ReadRuntime,
} from '@app/core-runtime';
import type { ActionRuntimeService, ReadRuntimeService } from '@app/core-runtime';
import { ActiveApplicationCompositionSnapshotSchema } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSource } from '@app/core-runtime/testing/application-composition-source';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { Clock, ConfigProvider, Effect, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { assert, expect, it } from 'effect-rstest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import { makeCommerceCustomerContextApiRuntime } from '../../api/index.ts';
import { commercePortalAuthRealmUnavailableLive } from '../../api/portal-auth/realm-unavailable.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { commerceCustomerContextManifest } from '../../vertical.manifest.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';
import { enrollmentApplicationCompositionSnapshot } from '../support/enrollment-application-composition.ts';
import { makeRootOwnerApprovals } from '../support/root-owner-approvals.ts';

const origin = 'http://localhost:3020';
const tenantId = '11111111-1111-4111-8111-111111111111';
const principalId = '22222222-2222-4222-8222-222222222222';
const unusedContextAccess = () => Effect.die('unused context authorization');

/** HTTP composition only: no business runtime, SQL query or production authorization is simulated as success. */
it.live('provides host Crypto to a deferred business Read without a portal realm', () =>
  Effect.scoped(
    Effect.gen(function* verifyDeferredReadCrypto() {
      const snapshot = yield* makeApplicationCompositionSnapshotFixture(
        ['commerce-customer-context'],
        ultramodernApiMarker.buildMarker,
      );
      const document = yield* Schema.encodeEffect(Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema))(
        snapshot,
      );
      const ownerApprovals = yield* makeRootOwnerApprovals(snapshot, {
        authBindingId: '66666666-6666-4666-8666-666666666666',
        authContextRef: 'better-auth-session:ccc-crypto-composition',
        authMethod: 'session',
        correlationId: 'ccc-crypto-composition',
        principalId,
        tenantId,
      });
      const issuer = 'https://shell.ccc-crypto-composition.test';
      const { privateKey, publicKey } = yield* Effect.promise(async () => await generateKeyPair('Ed25519'));
      const publicJwk = {
        ...(yield* Effect.promise(async () => await exportJWK(publicKey))),
        alg: 'EdDSA',
        kid: 'ccc-native-crypto-composition',
        use: 'sig',
      };
      const issuedAt = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      const token = yield* Effect.promise(
        async () =>
          await new SignJWT({
            compositionRevision: snapshot.composition.revision,
            principal: {
              authBindingId: '66666666-6666-4666-8666-666666666666',
              authContextRef: 'better-auth-session:ccc-crypto-composition',
              authMethod: 'session',
              principalId,
              tenantId,
            },
            targetBuildMarker: ultramodernApiMarker.buildMarker,
            ver: 1,
          })
            .setProtectedHeader({ alg: 'EdDSA', kid: publicJwk.kid, typ: 'JWT' })
            .setIssuer(issuer)
            .setAudience('commerce-customer-context')
            .setSubject(principalId)
            .setIssuedAt(issuedAt)
            .setExpirationTime(issuedAt + 300)
            .setJti(randomUUID())
            .sign(privateKey),
      );
      let readCalls = 0;
      const readRuntime: ReadRuntimeService = {
        runRead: () =>
          Effect.gen(function* executeDeferredBusinessRead() {
            const crypto = yield* Effect.serviceOption(SecureRandom.SecureRandom);
            if (Option.isNone(crypto)) {
              return yield* Effect.die('HTTP execution context has no native Crypto');
            }
            const generatedId = yield* crypto.value.uuidV4().pipe(Effect.orDie);
            expect(Schema.is(Schema.String.check(Schema.isUUID(4)))(generatedId)).toBe(true);
            readCalls += 1;
            return yield* Effect.die('stopped after deferred native Crypto proof');
          }),
      };
      const actionRuntime: ActionRuntimeService = {
        resolveActionCommit: () => Effect.die('unused Action commit'),
        resolveActionExecution: () => Effect.die('unused Action execution'),
        runAction: () => Effect.die('unused Action'),
      };
      const configuration = ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          ONTOS_GATEWAY_ISSUER: issuer,
          ONTOS_GATEWAY_PUBLIC_JWKS: yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
            keys: [publicJwk],
          }),
        }),
      );
      const assembled = makeCommerceCustomerContextApiRuntime(
        Layer.succeed(ReadRuntime, readRuntime),
        Layer.mergeAll(
          Layer.succeedContext(ownerApprovals),
          Layer.succeed(ActionRuntime, actionRuntime),
          Layer.succeed(ActiveApplicationCompositionSource, { load: Effect.succeed(document) }),
          configuration,
        ),
        Layer.succeed(GatewayAssertionRedemptionService, { consume: () => Effect.void }),
        commercePortalAuthRealmUnavailableLive([origin]),
        configuration,
        // Unused enrollment pools are lazy (SDK minConnections=0); no business SQL is invoked.
        Layer.succeed(DatabaseConfig, {
          connectionString: 'postgresql://ontos_runtime:unit-only@127.0.0.1:1/unused',
          expectedRole: 'ontos_runtime',
        }),
        Layer.succeed(ContextAccess, {
          legalEntities: unusedContextAccess,
          modules: unusedContextAccess,
          resources: unusedContextAccess,
          tenants: unusedContextAccess,
        }),
      );
      const runtime = yield* Effect.acquireRelease(
        Effect.sync(() => assembled.createHandler()),
        (resource) => Effect.promise(async () => await resource.dispose()).pipe(Effect.orDie),
      );
      const response = yield* Effect.promise(
        async () =>
          await runtime.handler(
            new Request(`${origin}/reads/saved-address-list`, {
              body: JSON.stringify({
                profile: {
                  kind: 'RETAIL',
                  profileRef: {
                    moduleId: 'commerce.customer-context',
                    resourceId: '44444444-4444-4444-8444-444444444444',
                    resourceType: 'commerce.customer-context.retail-customer-profile',
                    tenantId,
                  },
                },
              }),
              headers: {
                authorization: `Bearer ${token}`,
                'content-type': 'application/json',
                'x-correlation-id': 'ccc-native-crypto-composition',
              },
              method: 'POST',
            }),
          ),
      );
      expect(response.status).toBe(500);
      expect(readCalls).toBe(1);
    }),
  ),
);

/** Validate the actual source fixture protocol before any native database or receiver is started. */
it.live('projects the actual enrollment owner into a closed composition with a stable revision', () =>
  Effect.gen(function* verifyEnrollmentFixtureContract() {
    const first = yield* enrollmentApplicationCompositionSnapshot;
    const second = yield* enrollmentApplicationCompositionSnapshot;
    const owner = first.composition.modules.find((module) => module.deployment.appId === ultramodernApiMarker.appId);
    assert.isOk(owner !== undefined);
    const contract = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(OntosModuleDeploymentContractSchema))(
      owner.contractDocument,
    );
    const authored = extractVerticalRuntimeSafeDescriptors(commerceCustomerContextRegistration);
    expect(contract.manifest.publicSurface.components).toHaveLength(
      Object.keys(commerceCustomerContextManifest.publicSurface.components).length,
    );
    expect(contract.manifest.requirements).toEqual(authored.requirements);
    expect(contract.manifest.publicSurface.operationContracts).toEqual(authored.operationContracts);
    expect(first.composition.revision).toBe(second.composition.revision);
  }),
);

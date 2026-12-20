import {
  ActionAlreadyCommitted,
  ActionRuntime,
  ActionTransactionError,
  GatewayAssertionRedemptionService,
  OperationContextUnavailable,
  ReadRuntime,
} from '@app/core-runtime';
import type { ActionRuntimeService } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { ActiveApplicationCompositionSnapshotSchema } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSource } from '@app/core-runtime/testing/application-composition-source';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { EXTERNAL_GATEWAY_ASSERTION_VERSION, GATEWAY_ASSERTION_TTL_SECONDS } from '@app/shared-contracts';
import { NodeCrypto } from '@effect/platform-node';
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { ConfigProvider, DateTime, Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { HttpApi } from 'effect/http-api';
import { describe, expect, it } from 'effect-rstest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import { admitSymmySyncActionApiLive } from '../../api/admit-symmy-sync-action-server.ts';
import { ActionPrincipalVerifierLive } from '../../api/auth/action-principal.ts';
import { AdmitSymmySyncPayloadSchema, AdmitSymmySyncResultSchema } from '../../shared/actions/admit-symmy-sync.ts';
import {
  AdmitSymmySyncActionCommitIndeterminateProblemSchema,
  AdmitSymmySyncActionUnavailableProblemSchema,
  admitSymmySyncActionGroupDefinition,
} from '../../shared/apis/admit-symmy-sync-action.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { executeAdmitSymmySyncWithAuthorization } from '../../src/api/admit-symmy-sync-action-client.ts';
import { SymmyCatalogPricingInventoryAdapters } from '../../src/services/symmy-catalog-pricing-inventory-adapters.ts';
import { SymmyPartyCommerceAdapters } from '../../src/services/symmy-party-commerce-adapters.ts';
import { SymmyPolicyFixtureAdapters } from '../../src/services/symmy-policy-fixture-adapters.ts';
import { SymmyOrderAdapters } from '../../src/services/symmy-order-adapters.ts';
import { SymmyCategoryAdapters } from '../../src/services/symmy-category-adapters.ts';
import { SymmyAssortmentAdapters } from '../../src/services/symmy-assortment-adapters.ts';
import { SymmyMediaAdapters } from '../../src/services/symmy-media-adapters.registry.ts';
import type { SymmyEffectAdapter } from '../../src/services/symmy-effect-adapters.service.ts';

const origin = 'https://symmy-sync-owner.test';
const tenantId = '10000000-0000-4000-8000-000000000001';
const effectId = '10000000-0000-4000-8000-000000000002';
const principalId = '10000000-0000-4000-8000-000000000003';
const admissionId = '10000000-0000-4000-8000-000000000004';
const routeId = '10000000-0000-4000-8000-000000000006';
const itemId = '10000000-0000-4000-8000-000000000007';
const operation = {
  entrypointKey: 'commerce.customer-context.create-customer-group',
  moduleId: 'commerce.customer-context',
  schemaVersion: '1',
};
const group = {
  businessCode: 'INTERNAL',
  code: 'internal',
  description: 'Internal group',
  meaningKey: 'internal.group',
  membershipCriteria: 'Explicit internal source criteria',
  name: 'Internal group',
  purpose: 'Internal classification',
};
const admitted = Schema.decodeUnknownSync(AdmitSymmySyncResultSchema)({
  admissionId,
  plan: {
    items: [
      {
        effects: [
          {
            authContextRef: `job:integration.symmy.execute-symmy-job:run:${admissionId}`,
            effectKey: 'group-create',
            executorBindingIncarnation: '10000000-0000-4000-8000-000000000008',
            executorPrincipalId: principalId,
            intent: {
              _tag: 'CustomerGroupCreate',
              payload: {
                businessCode: group.businessCode,
                description: group.description,
                initialState: 'ACTIVE',
                meaningKey: group.meaningKey,
                membershipCriteria: group.membershipCriteria,
                name: group.name,
                purpose: group.purpose,
                reason: 'Explicit source definition',
                source: {
                  definitionEvidence: { kind: 'SOURCE_RECORD', reference: 'internal:group-1', revision: 'source-1' },
                  effectId,
                  issuer: 'INTERNAL',
                  mappingRevision: 'mapping-1',
                  namespace: 'groups',
                  order: 1,
                  recordId: 'group-1',
                  revision: 'source-1',
                  route: { id: routeId, revision: 'route-1' },
                  sourceCode: 'INTERNAL',
                },
              },
            },
            itemId,
            ref: {
              effectId,
              mappingVersion: 'mapping-1',
              occurrence: {
                occurrenceId: 'group-occurrence',
                record: {
                  entityKind: 'CUSTOMER_GROUP',
                  issuerId: 'INTERNAL',
                  route: { integrationRouteId: routeId, tenantId },
                  sourceNamespace: 'groups',
                  sourceRecordId: 'group-1',
                },
              },
              operation,
              routeRevision: 'route-1',
            },
            requestHash: 'a'.repeat(64),
          },
        ],
        itemId,
        itemKey: 'group',
        unsupportedBranches: [],
      },
    ],
  },
  replayed: false,
  tenantId,
});

/** An owner call that ran and answered something the public item outcome cannot hold. */
const ranWithUnreadableOutcome = (calls: string[]): SymmyEffectAdapter => ({
  execute: ({ effect }) =>
    Effect.sync(() => {
      calls.push(effect.effectKey);
      return { effectId: effect.ref.effectId, owner: effect.ref.operation.moduleId, status: 'indeterminate' as const };
    }).pipe(Effect.map((outcome) => Object.assign(outcome, { status: 'unreadable' }))),
  operation,
  recover: () => Effect.die('A new admission recovers nothing'),
});

const admitThroughOwner = Effect.fn('SymmySyncServerTest.admit')(function* admit(
  runAction: ActionRuntimeService['runAction'],
  adapters: readonly SymmyEffectAdapter[] = [],
) {
  const base = yield* makeApplicationCompositionSnapshotFixture(
    ['symmy-integration'],
    ultramodernApiMarker.buildMarker,
  );
  const document = yield* Schema.encodeEffect(Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema))(base);
  const { revision } = base.composition;
  const { privateKey, publicKey } = yield* Effect.promise(() => generateKeyPair('Ed25519'));
  const jwk = { ...(yield* Effect.promise(() => exportJWK(publicKey))), alg: 'EdDSA', kid: 'test', use: 'sig' };
  const jti = yield* SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
  const now = Math.floor((yield* DateTime.nowAsDate).getTime() / 1000);
  const token = yield* Effect.promise(() =>
    new SignJWT({
      compositionRevision: revision,
      principal: {
        authBindingId: '10000000-0000-4000-8000-000000000009',
        authContextRef: 'session:operator',
        authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
        authMethod: 'session',
        principalId,
        tenantId,
      },
      targetBuildMarker: ultramodernApiMarker.buildMarker,
      ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
    })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'test', typ: 'JWT' })
      .setAudience('symmy-integration')
      .setIssuer(origin)
      .setSubject(principalId)
      .setIssuedAt(now)
      .setExpirationTime(now + GATEWAY_ASSERTION_TTL_SECONDS)
      .setJti(jti)
      .sign(privateKey),
  );
  const services = Layer.mergeAll(
    Layer.succeed(ActionRuntime, { resolveActionCommit: () => Effect.die('No commit resolution'), runAction }),
    // The governed read of the committed admission is unavailable in every case that reaches it.
    Layer.succeed(ReadRuntime, {
      runRead: () =>
        Effect.fail(
          new OperationContextUnavailable({
            code: 'operation_context_unavailable',
            reason: 'The committed admission cannot be read',
          }),
        ),
    }),
    Layer.succeed(GatewayAssertionRedemptionService, { consume: () => Effect.void }),
    Layer.succeed(SymmyCatalogPricingInventoryAdapters, { adapters: [] }),
    Layer.succeed(SymmyPartyCommerceAdapters, { adapters }),
    Layer.succeed(SymmyPolicyFixtureAdapters, { adapters: [] }),
    Layer.succeed(SymmyOrderAdapters, { adapters: [] }),
    Layer.succeed(SymmyCategoryAdapters, { adapters: [] }),
    Layer.succeed(SymmyAssortmentAdapters, { adapters: [] }),
    Layer.succeed(SymmyMediaAdapters, { adapters: [] }),
    ActionPrincipalVerifierLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ActiveApplicationCompositionSource, { load: Effect.succeed(document) }),
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              ONTOS_GATEWAY_ISSUER: origin,
              ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({ keys: [jwk] }),
            }),
          ),
        ),
      ),
    ),
  );
  const api = HttpApi.make('SymmyIntegrationApi').add(admitSymmySyncActionGroupDefinition);
  const app = yield* Effect.acquireRelease(
    Effect.sync(() =>
      assembleEffectBffRuntime({
        api,
        handlers: admitSymmySyncActionApiLive.pipe(Layer.provide(services), Layer.orDie),
      }).createHandler(),
    ),
    (value) => Effect.promise(() => value.dispose()).pipe(Effect.orDie),
  );
  const fetchThrough: typeof fetch = (input, init) => app.handler(new Request(input, init));
  const payload = yield* Schema.decodeUnknownEffect(AdmitSymmySyncPayloadSchema)({
    customerGroups: [group],
    idempotencyKey: 'business-key',
    routeKey: 'customerGroupsBatch',
  });
  return yield* executeAdmitSymmySyncWithAuthorization(payload, `Bearer ${token}`, 'sync-server-correlation', {
    baseUrl: origin,
    compositionRevision: revision,
    idempotencyKey: 'transport-key',
  }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetchThrough), Effect.flip);
});

const indeterminate = {
  invocationId: admissionId,
  resolution: 'RESOLVE_COMMIT',
  retryCommand: false,
  status: 503,
};

describe('synchronous admission answers after its Action committed', () => {
  it.live('does not claim a retryable failure when the committed admission cannot be read again', () =>
    Effect.gen(function* committedUnreadable() {
      const problem = yield* admitThroughOwner(() =>
        Effect.fail(
          new ActionAlreadyCommitted({
            code: 'action_already_committed',
            invocationId: admissionId,
            reason: 'Committed',
          }),
        ),
      );
      expect(Schema.is(AdmitSymmySyncActionCommitIndeterminateProblemSchema)(problem)).toBe(true);
      expect(problem).toMatchObject(indeterminate);
    }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
  );

  it.live('does not claim a retryable failure when an owner call ran and its outcome cannot be decoded', () =>
    Effect.gen(function* committedAfterOwnerCall() {
      const calls: string[] = [];
      const problem = yield* admitThroughOwner(() => Effect.succeed(admitted), [ranWithUnreadableOutcome(calls)]);
      expect(calls).toEqual(['group-create']);
      expect(Schema.is(AdmitSymmySyncActionCommitIndeterminateProblemSchema)(problem)).toBe(true);
      expect(problem).toMatchObject(indeterminate);
    }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
  );

  it.live('keeps a rolled back admission retryable', () =>
    Effect.gen(function* rolledBack() {
      const problem = yield* admitThroughOwner(() =>
        Effect.fail(new ActionTransactionError({ code: 'action_transaction_failed', reason: 'Rolled back' })),
      );
      expect(Schema.is(AdmitSymmySyncActionUnavailableProblemSchema)(problem)).toBe(true);
      expect(problem).toMatchObject({ retryable: true, status: 503 });
    }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
  );
});

import { ActionPermissionCheckError, ActionRuntime, ActionTransactionError } from '@app/core-runtime';
import { GatewayAssertionRedemptionService } from '@app/core-runtime/auth/gateway-assertion-redemption';
import {
  ActiveApplicationCompositionService,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime/modules/active-application-composition';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { makeGatewayPrincipalVerifierLayer } from '@app/gateway-principal-verifier/server';
import { EXTERNAL_GATEWAY_ASSERTION_VERSION } from '@app/shared-contracts';
import { HttpApi, HttpApiBuilder, HttpRouter, HttpServer } from '@modern-js/bff-effect/effect-edge';
import { Clock, ConfigProvider, Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import { startCustomerImpersonationActionApiLive } from '../../api/start-customer-impersonation-action-server.ts';
import { StartCustomerImpersonationActionApi } from '../../shared/apis/start-customer-impersonation-action.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { CommerceEnrollmentOwnerTransactionRunner } from '../../src/enrollment/orchestration/owner-transition-production.ts';
import { StaffImpersonations } from '../../src/portal-auth/impersonation/staff-impersonation-service.ts';
import type { StaffRefusal } from '../../src/portal-auth/impersonation/staff-impersonation-service.ts';

/*
 * The endpoint's own half of "no record, no start": the code is armed only after the Action answered, which Core does
 * only once it has committed the start with its evidence; and a start the gate refused is on record as well.
 */

const ids = {
  binding: '30000000-0000-4000-8000-000000000003',
  company: '20000000-0000-4000-8000-000000000001',
  customer: '30000000-0000-4000-8000-000000000002',
  impersonation: '40000000-0000-4000-8000-000000000001',
  staff: '30000000-0000-4000-8000-000000000001',
  tenant: '10000000-0000-4000-8000-000000000001',
};
const started = {
  customerName: 'Jan Zákazník',
  expiresAt: new Date('2099-01-01T00:00:00Z'),
  impersonationId: ids.impersonation,
  shopOrigin: 'https://shop.example.test',
};
const notJudged = new ActionPermissionCheckError({
  code: 'action_permission_check_failed',
  reason: 'The engine did not answer',
});
const notCommitted = new ActionTransactionError({
  code: 'action_transaction_failed',
  reason: 'The audit evidence was not written',
});

const epochMillis = Date.parse('2026-01-01T00:00:00Z');
const gatewayClock: Clock.Clock = {
  currentTimeMillis: Effect.succeed(epochMillis),
  currentTimeMillisUnsafe: () => epochMillis,
  currentTimeNanos: Effect.succeed(BigInt(epochMillis) * 1_000_000n),
  currentTimeNanosUnsafe: () => BigInt(epochMillis) * 1_000_000n,
  monotonicTimeNanos: Effect.succeed(BigInt(epochMillis) * 1_000_000n),
  monotonicTimeNanosUnsafe: () => BigInt(epochMillis) * 1_000_000n,
  sleep: () => Effect.never,
};

const startThrough = Effect.fn('StartEndpoint.ask')(function* startThrough(
  failure?: ActionPermissionCheckError | ActionTransactionError,
) {
  const issuer = 'https://gateway.start-endpoint.test';
  const snapshot = yield* makeApplicationCompositionSnapshotFixture(
    [ultramodernApiMarker.appId],
    ultramodernApiMarker.buildMarker,
  ).pipe(Effect.provideService(Clock.Clock, gatewayClock));
  const now = Math.floor(epochMillis / 1000);
  const { privateKey, publicKey } = yield* Effect.promise(() => generateKeyPair('Ed25519'));
  const jwk = { ...(yield* Effect.promise(() => exportJWK(publicKey))), alg: 'EdDSA', kid: 'start', use: 'sig' };
  const assertion = yield* Effect.promise(() =>
    new SignJWT({
      compositionRevision: snapshot.composition.revision,
      principal: {
        authBindingId: ids.binding,
        authContextRef: 'better-auth-session:staff-sign-in',
        authenticationNamespaceId: 'ontos.staff.better-auth.v1',
        authMethod: 'session',
        legalEntityId: ids.company,
        principalId: ids.staff,
        tenantId: ids.tenant,
      },
      targetBuildMarker: ultramodernApiMarker.buildMarker,
      ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
    })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'start', typ: 'JWT' })
      .setIssuer(issuer)
      .setAudience('commerce-customer-context')
      .setSubject(ids.staff)
      .setIssuedAt(now)
      .setExpirationTime(now + 300)
      .setJti('00000000-0000-4000-8000-000000000009')
      .sign(privateKey),
  );
  const steps: string[] = [];
  const refusals: StaffRefusal[] = [];
  const services = Layer.mergeAll(
    Layer.mock(ActionRuntime, {
      runAction: (input) =>
        failure === undefined
          ? Schema.decodeUnknownEffect(input.registration.descriptor.resultSchema)(started).pipe(
              Effect.tap(() => Effect.sync(() => steps.push('committed'))),
              Effect.orDie,
            )
          : Effect.fail(failure),
    }),
    Layer.mock(StaffImpersonations, {
      arm: (impersonationId) =>
        Effect.sync(() => {
          steps.push(`armed ${impersonationId}`);
          return true;
        }),
      refuse: (refusal) =>
        Effect.sync(() => {
          refusals.push(refusal);
        }),
    }),
    Layer.mock(CommerceEnrollmentOwnerTransactionRunner, {
      runWorker: (operation) => operation(() => Effect.succeed([{ database_seconds: now }])),
    }),
    Layer.succeed(
      ActiveApplicationCompositionService,
      makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
    ),
    Layer.succeed(GatewayAssertionRedemptionService, { consume: () => Effect.void }),
    makeGatewayPrincipalVerifierLayer(
      ConfigProvider.fromUnknown({
        ONTOS_GATEWAY_ISSUER: issuer,
        ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({ keys: [jwk] }),
      }),
    ),
    HttpServer.layerServices,
    Layer.succeed(Clock.Clock, gatewayClock),
  );
  const context = yield* Layer.build(services);
  const api = HttpApi.make('CommerceCustomerContextApi').addHttpApi(StartCustomerImpersonationActionApi);
  const app = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        HttpApiBuilder.layer(api).pipe(
          Layer.provide(startCustomerImpersonationActionApiLive),
          Layer.provide(Layer.succeedContext(context)),
        ),
        { disableLogger: true },
      ),
    ),
    (handler) => Effect.promise(handler.dispose.bind(handler)).pipe(Effect.orDie),
  );
  const response = yield* Effect.promise(() =>
    app.handler(
      new Request('http://localhost/commerce-customer-context/actions/start-customer-impersonation', {
        body: JSON.stringify({
          customerPrincipalId: ids.customer,
          handoffDigest: 'a'.repeat(64),
          reason: 'Ověření cen',
          storefrontAppId: 'shop-a',
          testOrders: true,
        }),
        headers: {
          authorization: `Bearer ${assertion}`,
          'content-type': 'application/json',
          'idempotency-key': 'start-1',
          'x-correlation-id': 'start-endpoint',
        },
        method: 'POST',
      }),
      context,
    ),
  );
  return { refusals, status: response.status, steps };
});

it.live('arms the code only after the Action answered, which is after Core committed the start', () =>
  Effect.gen(function* armed() {
    const { refusals, status, steps } = yield* startThrough().pipe(Effect.scoped);
    expect(status).toBe(200);
    expect(steps).toEqual(['committed', `armed ${ids.impersonation}`]);
    expect(refusals).toEqual([]);
  }),
);

it.live('arms nothing when the start was not committed, and records a start the gate could not judge', () =>
  Effect.gen(function* unarmed() {
    for (const failure of [notCommitted, notJudged]) {
      const { refusals, status, steps } = yield* startThrough(failure).pipe(Effect.scoped);
      expect(status).toBe(503);
      expect(steps).toEqual([]);
      expect(refusals).toMatchObject([
        {
          attempt: {
            customerPrincipalId: ids.customer,
            legalEntityId: ids.company,
            reason: 'Ověření cen',
            staffPrincipalId: ids.staff,
            staffSessionRef: 'better-auth-session:staff-sign-in',
            storefrontAppId: 'shop-a',
            tenantId: ids.tenant,
          },
          code: failure.code,
          operation: 'start',
        },
      ]);
    }
  }),
);

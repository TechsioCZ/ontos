import { NodeFileSystem, NodePath } from '@effect/platform-node';
import { Effect, FileSystem, Layer, Predicate, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { SetupRefused, setupPlan, testKey, validateTarget } from '../../../../scripts/payment-setup/plan.mts';
import { ensureWebhook } from '../../../../scripts/payment-setup/webhook.mts';
import { GatewayConfigurationResponseSchema } from '../../shared/apis/gateway-configuration.ts';
import { STRIPE_MAPPED_EVENT_TYPES } from '../../shared/stripe-events.ts';

const target = {
  customerConfigurationId: 'akros',
  legalEntityId: '11111111-1111-4111-8111-111111111111',
  returnUrl: 'https://shop.example.test/payment',
  shellUrl: 'https://shell.example.test',
  sourcePrincipalId: '22222222-2222-4222-8222-222222222222',
  tenantId: '33333333-3333-4333-8333-333333333333',
};
const accountId = 'acct_1Test';
const observedAt = '2026-12-01T10:00:00.000Z';
const binding = {
  bindingId: '44444444-4444-4444-8444-444444444444',
  configuredAt: observedAt,
  currentCredentialRevision: 1,
  environment: 'SANDBOX',
  merchantIdentity: { _tag: 'STRIPE', accountId },
  notificationUrl: `${target.shellUrl}/api/payment/v1/notifications/stripe/${target.tenantId}/${'x'.repeat(43)}`,
  providerAccountRef: `pab_${'a'.repeat(32)}`,
  providerFamily: 'STRIPE',
  revision: 1,
  status: 'CURRENT',
};
const gateway = {
  ...binding,
  customerConfigurationId: target.customerConfigurationId,
  enabled: true,
  returnUrl: target.returnUrl,
};
const configuration = { bindings: [binding], enablements: [], observedAt, truncated: false };
const plan = (state: Schema.Json) =>
  Schema.decodeUnknownEffect(GatewayConfigurationResponseSchema)(state).pipe(
    Effect.flatMap((decoded) => setupPlan(target, accountId, decoded)),
  );
const fixtureKey = ['sk', 'test', 'fixture'].join('_');

describe('Stripe TEST operator', () => {
  it.effect('refuses live keys, a non-origin Shell and ambiguous browser return tokens', () =>
    Effect.gen(function* refusals() {
      for (const prefix of ['sk_live', 'rk_live', 'pk_test']) {
        expect((yield* testKey(`${prefix}_fixture`).pipe(Effect.flip)).reason).toContain('TEST');
      }
      expect(yield* validateTarget(target)).toEqual(target);
      for (const bad of [{ shellUrl: `${target.shellUrl}/path` }, { returnUrl: `${target.returnUrl}?r=bad` }]) {
        expect(Schema.is(SetupRefused)(yield* validateTarget({ ...target, ...bad }).pipe(Effect.flip))).toBe(true);
      }
    }),
  );
  it.effect('binds only the test account and submits both required authorities before gateway and method', () =>
    Effect.gen(function* setup() {
      expect(yield* plan({ ...configuration, bindings: [] })).toMatchObject({
        payload: {
          change: {
            environment: 'SANDBOX',
            merchantIdentity: binding.merchantIdentity,
            secretRef: `stripe.test.${target.tenantId}.${target.legalEntityId}`,
          },
        },
      });
      const pending = yield* plan({ ...configuration, onlineGatewayMethod: { enabled: false, revision: 4 } });
      expect(Predicate.isTagged(pending, 'Bound')).toBe(true);
      if (!Predicate.isTagged(pending, 'Bound')) {
        return;
      }
      expect(pending.authorities.map(({ factFamily, refundRoute }) => [factFamily, refundRoute])).toEqual([
        ['GATEWAY_OUTCOME', false],
        ['REFUND_EXECUTION', true],
      ]);
      for (const authority of pending.authorities) {
        expect(authority).toMatchObject({
          method: 'ONLINE_GATEWAY',
          source: {
            accountRef: binding.providerAccountRef,
            environment: 'SANDBOX',
            sourceKind: 'PAYMENT_GATEWAY',
            sourceSystem: 'STRIPE',
          },
          status: 'ACTIVE',
          submitterPrincipalIds: [target.sourcePrincipalId],
        });
      }
      expect(pending.gateway).toMatchObject({
        enabled: true,
        providerAccountRef: binding.providerAccountRef,
        returnUrl: target.returnUrl,
      });
      expect(pending.method).toMatchObject({ enabled: true, expectedRevision: 4, method: 'ONLINE_GATEWAY' });
      const done = yield* plan({
        ...configuration,
        enablements: [gateway],
        onlineGatewayMethod: { enabled: true, revision: 5 },
      });
      expect(Predicate.isTagged(done, 'Bound') && done.gateway === undefined && done.method === undefined).toBe(true);
    }),
  );
  it.effect('refuses incomplete state, other accounts, foreign notification URLs and live gateways', () =>
    Effect.gen(function* conflicts() {
      for (const bad of [
        { truncated: true },
        { bindings: [{ ...binding, merchantIdentity: { _tag: 'STRIPE', accountId: 'acct_other' } }] },
        { bindings: [{ ...binding, notificationUrl: binding.notificationUrl.replace('shell.', 'other.') }] },
        { enablements: [{ ...gateway, environment: 'LIVE' }] },
      ]) {
        expect(Schema.is(SetupRefused)(yield* plan({ ...configuration, ...bad }).pipe(Effect.flip))).toBe(true);
      }
    }),
  );
  it.layer(Layer.merge(NodeFileSystem.layer, NodePath.layer), { excludeTestServices: true })((suite) => {
    suite.effect(
      'subscribes exactly once, saves a private signing receipt, and refuses a missing or incorrectly permissioned one',
      () => {
        const endpoint = {
          enabled_events: STRIPE_MAPPED_EVENT_TYPES,
          id: 'we_fixture',
          livemode: false,
          status: 'enabled',
          url: binding.notificationUrl,
        };
        const requests: string[] = [];
        const http = HttpClient.make((request) =>
          Effect.sync(() => {
            const created = requests.includes('POST');
            requests.push(request.method);
            if (request.method === 'POST') {
              expect(request.headers['idempotency-key']).toBe(`ontos-stripe-test-${binding.bindingId}`);
              const form = new URLSearchParams(
                Predicate.isTagged(request.body, 'Uint8Array') ? new TextDecoder().decode(request.body.body) : '',
              );
              expect(form.getAll('enabled_events[]')).toEqual(STRIPE_MAPPED_EVENT_TYPES);
              expect(form.get('url')).toBe(binding.notificationUrl);
            }
            return HttpClientResponse.fromWeb(
              request,
              Response.json(
                request.method === 'POST'
                  ? { ...endpoint, secret: 'whsec_fixture' }
                  : { data: created ? [endpoint] : [], has_more: false },
              ),
            );
          }),
        );
        return Effect.gen(function* webhook() {
          const fs = yield* FileSystem.FileSystem;
          const directory = yield* fs.makeTempDirectoryScoped();
          const file = `${directory}/webhook`;
          const key = yield* testKey(fixtureKey);
          yield* ensureWebhook(key, binding, file, false);
          expect((yield* fs.stat(file)).mode % 0o1000).toBe(0o600);
          expect(yield* fs.readFileString(file)).toContain('whsec_fixture');
          yield* ensureWebhook(key, binding, file, true);
          expect(
            Schema.is(SetupRefused)(yield* ensureWebhook(key, binding, `${file}.missing`, false).pipe(Effect.flip)),
          ).toBe(true);
          yield* fs.chmod(file, 0o400);
          expect(Schema.is(SetupRefused)(yield* ensureWebhook(key, binding, file, true).pipe(Effect.flip))).toBe(true);
          expect(requests).toEqual(['GET', 'POST', 'GET', 'GET', 'GET']);
        }).pipe(Effect.provideService(HttpClient.HttpClient, http));
      },
    );
  });
});

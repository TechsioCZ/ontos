import { Clock, ConfigProvider, Effect, Redacted } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';
import { moduleReleaseApiBaseUrl } from '../../packages/core-runtime/src/http/module-release-identity.ts';
import { GATEWAY_ASSERTION_TTL_SECONDS } from '../../packages/shared-contracts/src/gateway-context.ts';
import { operatorSession } from './operator.mts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const sellerId = '22222222-2222-4222-8222-222222222222';
const shellOrigin = 'https://shell.example.test';
const registry = 'storefront-registry';
const readerKey = 'test-reader';
const keyConfig = ConfigProvider.fromUnknown({ ONTOS_OPERATOR_API_KEY: 'test-operator' });
it.effect('keeps Registry publication reads on the same release, with no operator retry after reader refusal', () =>
  Effect.gen(function* session() {
    const revision = 'a'.repeat(64);
    const iat = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const exp = iat + GATEWAY_ASSERTION_TTL_SECONDS;
    const requests: Request[] = [];
    const fakeFetch: typeof fetch = (input, init) => {
      requests.push(new Request(input, init));
      const call = requests.length;
      if (call === 2) {
        return Promise.resolve(new Response(null, { status: 403 }));
      }
      const aud = call === 1 ? 'inventory' : registry;
      const compositionRevision = call === 4 ? 'b'.repeat(64) : revision;
      const principalId = call === 1 ? '33333333-3333-4333-8333-333333333333' : '44444444-4444-4444-8444-444444444444';
      const principal = {
        authBindingId: '66666666-6666-4666-8666-666666666666',
        authContextRef: 'test',
        authenticationNamespaceId: 'ontos.staff.better-auth.v1',
        authMethod: 'api_key',
        principalId,
        tenantId,
      };
      const claims = {
        aud,
        compositionRevision,
        exp,
        iat,
        iss: 'test',
        jti: '55555555-5555-4555-8555-555555555555',
        principal: call === 1 ? { ...principal, legalEntityId: sellerId } : principal,
        sub: principalId,
        targetBuildMarker: 'test-build',
        ver: 2,
      };
      return Promise.resolve(
        Response.json({
          apiBaseUrl: moduleReleaseApiBaseUrl(aud, claims.targetBuildMarker),
          compositionRevision,
          expiresAt: exp,
          token: `test.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.fixture`,
        }),
      );
    };
    const issue = yield* operatorSession({ sellerId, shellOrigin, tenantId }).pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, keyConfig),
    );
    const reader = issue(registry, 'tenant', Redacted.make(readerKey));
    const exchange = Effect.provideService(FetchHttpClient.Fetch, fakeFetch);
    yield* issue('inventory').pipe(exchange);
    yield* Effect.flip(reader.pipe(exchange));
    expect(requests).toHaveLength(2);
    expect((yield* reader.pipe(exchange)).options.compositionRevision).toBe(revision);
    yield* Effect.flip(reader.pipe(exchange));
    expect(requests.map((r) => r.headers.get('x-api-key'))).toEqual(['test-operator', readerKey, readerKey, readerKey]);
    for (const request of requests.slice(1)) {
      expect(yield* Effect.promise(() => request.json())).toEqual({
        audience: registry,
        compositionRevision: revision,
      });
    }
  }),
);

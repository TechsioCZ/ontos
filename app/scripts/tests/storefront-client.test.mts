import { NodeCrypto } from '@effect/platform-node';
import { ConfigProvider, Effect, Layer, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { StorefrontClientCore } from '../storefront-client-core.mts';
import {
  changeDedicatedWorkload,
  DedicatedWorkloadCore,
  decodeDedicatedArguments,
} from '../dedicated-workload-command.mts';
import { StorefrontClientCommandError } from '../storefront-client-error.mts';
import {
  decodeRegisterArguments,
  decodeRevokeArguments,
  registerStorefrontClient,
  revokeStorefrontClient,
} from '../storefront-client.mts';
import type { RegisterFlags, RevokeFlags } from '../storefront-client.mts';

const tenantId = '0b8e7f52-41f6-4f1d-8c2e-6a5d9b3c7e10';
const principalId = '6f1c2a40-0d4b-4c6e-9a51-3b2f0e7d8c91';
const operatorId = '2d1f6a4e-7e5b-4c0a-9b7d-1c3e5a7f9b02';
const legalEntityId = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const applicationId = '4c3b2a19-8f7e-4d6c-9b5a-4e3d2c1b0a99';
const revision = 'a'.repeat(64);
const clientWorkload = 'commerce.storefront-client';
const shellOrigin = 'https://shell.example.test';
const releaseBase = '/shell-super-app-api/module-api/storefront-registry/build-1/storefront-registry-api';

const register: RegisterFlags = {
  legalEntityIds: [legalEntityId],
  principalId,
  reason: 'A new shop of the Tenant goes live.',
  shellOrigin,
  storefrontAppId: 'shop-cz',
  tenantId,
};
const revoke: RevokeFlags = {
  expectedRevision: 1,
  principalId,
  reason: 'The shop is closed.',
  shellOrigin,
  tenantId,
};

describe('storefront client operator arguments', () => {
  it.effect('accept one exact client for one Storefront application, trimming the reason', () =>
    Effect.gen(function* acceptsExactClient() {
      const decoded = yield* decodeRegisterArguments({ ...register, reason: ` ${register.reason}  ` });
      expect(decoded).toMatchObject({ legalEntityIds: [legalEntityId], principalId, storefrontAppId: 'shop-cz' });
      expect(decoded.reason).toBe(register.reason);
      expect(yield* decodeRevokeArguments(revoke)).toMatchObject({ expectedRevision: 1, principalId });
    }),
  );

  it.effect('refuse identifiers, an origin and evidence that do not name one recorded decision', () =>
    Effect.gen(function* rejectsArguments() {
      for (const invalid of [
        { ...register, tenantId: 'tenant-1' },
        { ...register, principalId: register.principalId.toUpperCase() },
        { ...register, legalEntityIds: [] },
        { ...register, legalEntityIds: [legalEntityId, legalEntityId] },
        { ...register, storefrontAppId: 'Shop CZ' },
        { ...register, shellOrigin: 'https://shell.example.test/api' },
        { ...register, shellOrigin: 'ftp://shell.example.test' },
        { ...register, shellOrigin: 'http://shell.example.test' },
        { ...register, shellOrigin: 'http://localhost.example.test' },
        { ...register, reason: '   ' },
        { ...register, reason: 'line one\nline two' },
        { ...register, reason: 'r'.repeat(501) },
      ]) {
        const error = yield* Effect.flip(decodeRegisterArguments(invalid));
        expect(Schema.is(StorefrontClientCommandError)(error)).toBe(true);
      }
      for (const invalid of [
        { ...revoke, expectedRevision: 0 },
        { ...revoke, shellOrigin: 'not a url' },
      ]) {
        expect(Schema.is(StorefrontClientCommandError)(yield* Effect.flip(decodeRevokeArguments(invalid)))).toBe(true);
      }
    }),
  );

  it.effect('sends the operator key in clear text only to a loopback Shell', () =>
    Effect.gen(function* loopback() {
      for (const loopbackOrigin of ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000']) {
        const decoded = yield* decodeRegisterArguments({ ...register, shellOrigin: loopbackOrigin });
        expect(decoded.shellOrigin.protocol).toBe('http:');
      }
    }),
  );
});

const jwt = (claims: Schema.Json) =>
  `e30.${Buffer.from(JSON.stringify(claims), 'utf-8').toString('base64url')}.signature`;

interface Observed {
  readonly core: string[];
  readonly requests: {
    readonly authorization: string;
    readonly body: string;
    readonly headers: Headers;
    readonly url: string;
  }[];
}

const gatewayContext = (tenant: string) =>
  Response.json({
    apiBaseUrl: releaseBase,
    compositionRevision: revision,
    expiresAt: 1_800_000_300,
    token: jwt({ principal: { principalId: operatorId, tenantId: tenant } }),
  });

/** The Shell and the Registry release as the command meets them, and a Core that only records what it is asked. */
const world = Effect.fnUntraced(function* world(options: {
  readonly environment?: Readonly<Record<string, string>>;
  readonly operatorTenant?: string;
  readonly preview?: Effect.Effect<readonly string[], StorefrontClientCommandError>;
  readonly registry?: Response;
}) {
  const observed: Observed = { core: [], requests: [] };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    observed.requests.push({
      authorization: request.headers.get('authorization') ?? '',
      body: await request.text(),
      headers: request.headers,
      url: request.url,
    });
    return request.url.endsWith('/auth/api-key/gateway-context')
      ? gatewayContext(options.operatorTenant ?? tenantId)
      : (options.registry ??
          Response.json({
            actingPrincipalId: operatorId,
            changed: true,
            clientPrincipalId: principalId,
            created: true,
            previousRevision: 1,
            revision: 1,
            storefrontApplicationRef: {
              moduleId: 'commerce.storefront-registry',
              resourceId: applicationId,
              resourceType: 'commerce.storefront-registry.storefront-application',
              tenantId,
            },
          }));
  };
  const layer = Layer.mergeAll(
    FetchHttpClient.layer.pipe(Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, fetch))),
    Layer.succeed(StorefrontClientCore, {
      activeCompositionRevision: Effect.sync(() => {
        observed.core.push('revision');
        return revision;
      }),
      change: (command) =>
        Effect.sync(() => {
          observed.core.push(`${command.action}:${command.operator}`);
          return { activeWorkloads: [clientWorkload], changedWorkloads: [clientWorkload] };
        }),
      preview: () =>
        Effect.suspend(() => {
          observed.core.push('preview');
          return options.preview ?? Effect.succeed([clientWorkload]);
        }),
    }),
    ConfigProvider.layer(
      ConfigProvider.fromEnvRecord(options.environment ?? { ONTOS_OPERATOR_API_KEY: 'operator-secret-key' }),
    ),
    NodeCrypto.layer,
  );
  return { context: yield* Layer.build(layer), observed };
});

const decoded = Effect.all({ registered: decodeRegisterArguments(register), revoked: decodeRevokeArguments(revoke) });

describe('storefront client operator commands', () => {
  it.effect('register as the authenticated operator and bind Core from what Registry recorded', () =>
    Effect.gen(function* registersAsOperator() {
      const { context, observed } = yield* world({});
      const { registered } = yield* decoded;
      yield* registerStorefrontClient(registered, { identityProvider: false }).pipe(Effect.provideContext(context));
      // Core's refusals come before anything is recorded; the Registry record before the Core write.
      expect(observed.core).toEqual(['preview', 'revision', `register:${operatorId}`]);
      const [gateway, action] = observed.requests;
      expect(gateway?.headers.get('x-api-key')).toBe('operator-secret-key');
      expect(JSON.parse(gateway?.body ?? '{}')).toEqual({
        audience: 'storefront-registry',
        compositionRevision: revision,
      });
      expect(action?.url).toBe(
        `${shellOrigin}${releaseBase}/storefront-registry/actions/register-storefront-client-binding`,
      );
      expect(action?.authorization).toMatch(/^Bearer /u);
      expect(action?.headers.get('idempotency-key')).toMatch(/^[\da-f-]{36}$/u);
      expect(JSON.parse(action?.body ?? '{}')).toEqual({
        clientPrincipalId: principalId,
        reason: register.reason,
        sellingLegalEntityIds: [legalEntityId],
        storefrontAppId: 'shop-cz',
      });
      // The operator's secret never reaches the Registry, and no free-text operator is sent.
      expect(action?.body).not.toContain('operator');
      expect(action?.headers.get('x-api-key')).toBeNull();
    }),
  );

  it.effect('records nothing when Core would refuse the Principal, or when the key belongs to another Tenant', () =>
    Effect.gen(function* refusesBeforeRecording() {
      const { registered } = yield* decoded;
      const refused = yield* world({
        preview: Effect.fail(new StorefrontClientCommandError({ reason: 'not a service' })),
      });
      yield* Effect.flip(
        registerStorefrontClient(registered, { identityProvider: false }).pipe(Effect.provideContext(refused.context)),
      );
      expect(refused.observed.requests).toEqual([]);

      const foreign = yield* world({ operatorTenant: '7e6d5c4b-3a29-4180-9f7e-6d5c4b3a2918' });
      const error = yield* Effect.flip(
        registerStorefrontClient(registered, { identityProvider: false }).pipe(Effect.provideContext(foreign.context)),
      );
      expect(Schema.is(StorefrontClientCommandError)(error)).toBe(true);
      expect(foreign.observed.requests).toHaveLength(1);
      expect(foreign.observed.core).toEqual(['preview', 'revision']);
    }),
  );

  it.effect('leave Core unchanged when Registry refuses, and need the operator key', () =>
    Effect.gen(function* registryRefuses() {
      const { registered } = yield* decoded;
      const stale = yield* world({
        registry: Response.json(
          {
            _tag: 'RegisterStorefrontClientBindingActionConflictProblem',
            code: 'principal_already_bound',
            detail: 'already bound',
            status: 409,
            title: 'Conflict',
            type: 'about:blank',
          },
          { headers: { 'content-type': 'application/problem+json' }, status: 409 },
        ),
      });
      const error = yield* Effect.flip(
        registerStorefrontClient(registered, { identityProvider: false }).pipe(Effect.provideContext(stale.context)),
      );
      expect(Schema.is(StorefrontClientCommandError)(error)).toBe(true);
      expect(stale.observed.core).toEqual(['preview', 'revision']);

      const keyless = yield* world({ environment: {} });
      const missing = yield* Effect.flip(
        registerStorefrontClient(registered, { identityProvider: false }).pipe(Effect.provideContext(keyless.context)),
      );
      expect(Schema.is(StorefrontClientCommandError)(missing)).toBe(true);
      expect(keyless.observed.requests).toEqual([]);
    }),
  );

  it.effect('revoke in Registry first, fenced on the revision, then end the Core workloads', () =>
    Effect.gen(function* revokesInRegistryFirst() {
      const { context, observed } = yield* world({
        registry: Response.json({
          actingPrincipalId: operatorId,
          changed: true,
          clientPrincipalId: principalId,
          previousRevision: 1,
          revision: 2,
          storefrontApplicationRef: {
            moduleId: 'commerce.storefront-registry',
            resourceId: applicationId,
            resourceType: 'commerce.storefront-registry.storefront-application',
            tenantId,
          },
        }),
      });
      const { revoked } = yield* decoded;
      yield* revokeStorefrontClient(revoked).pipe(Effect.provideContext(context));
      expect(observed.core).toEqual(['revision', `revoke:${operatorId}`]);
      expect(observed.requests[1]?.url).toBe(
        `${shellOrigin}${releaseBase}/storefront-registry/actions/revoke-storefront-client-binding`,
      );
      expect(JSON.parse(observed.requests[1]?.body ?? '{}')).toEqual({
        clientPrincipalId: principalId,
        expectedRevision: 1,
        reason: revoke.reason,
      });
    }),
  );
});

describe('dedicated workload operator command', () => {
  it.effect('binds the dedicated workload as the Principal of the operator key, and writes nothing without one', () =>
    Effect.gen(function* workloadAsOperator() {
      const commands: string[] = [];
      const enrollments = DedicatedWorkloadCore.of({
        change: (command) =>
          Effect.sync(() => {
            commands.push(`${command.action}:${command.operator}:${command.principalId}`);
            return { activeWorkloads: [], changedWorkloads: [] };
          }),
      });
      const input = yield* decodeDedicatedArguments({
        principalId,
        reason: 'D27 reads addresses.',
        shellOrigin,
        tenantId,
      });
      const { context } = yield* world({});
      yield* changeDedicatedWorkload(input, { action: 'revoke' }).pipe(
        Effect.provideContext(context),
        Effect.provideService(DedicatedWorkloadCore, enrollments),
      );
      expect(commands).toEqual([`revoke:${operatorId}:${principalId}`]);
      const keyless = yield* world({ environment: {} });
      const refused = yield* changeDedicatedWorkload(input, { action: 'register', rebindRevoked: false }).pipe(
        Effect.provideContext(keyless.context),
        Effect.provideService(DedicatedWorkloadCore, enrollments),
        Effect.flip,
      );
      expect(Schema.is(StorefrontClientCommandError)(refused)).toBe(true);
      expect(commands).toHaveLength(1);
    }),
  );
});

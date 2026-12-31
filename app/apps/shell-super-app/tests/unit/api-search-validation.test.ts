/* @rstest-environment node */
import {
  GatewayScopeGrantRegistrar,
  TrustedPrincipalContextSchema,
  makeActiveApplicationCompositionLayer,
} from '@app/core-runtime';
import type { GatewayScopeGrantInput, TrustedPrincipalContext } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { GatewayContextV2ClaimsSchema } from '@app/shared-contracts';
import { Context, ConfigProvider, Effect, Layer, Redacted, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { exportJWK, generateKeyPair, jwtVerify } from 'jose';

import {
  bindGatewayPrincipalVerifier,
  makeGatewayPrincipalVerifierLayer,
} from '../../../../packages/gateway-principal-verifier/src/server.ts';
import { GatewayIssuer, makeGatewayIssuerLayer, ShellCryptoLive } from '../../api/auth/gateway-issuer.ts';
import type { GatewayIssuerConfigValue } from '../../api/auth/gateway-issuer-config.ts';
import { issueShellSearchProviderAssertion } from '../../api/index.ts';
import { connectionPrincipalContext } from '../../api/mcp/connection.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { toGrantRow } from '../../api/oauth-connections/grant-store.ts';
import { ShellSearchPayloadSchema } from '../../shared/browser-api.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { connectionDescription } from './mcp/fixture-vertical.ts';
import { retainedGrant } from './oauth-connections/grant-registry-fixture.ts';

const principal = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
  authBindingId: '40000000-0000-4000-8000-000000000001',
  authContextRef: 'session:search-validation',
  authenticationNamespaceId: 'staff',
  authMethod: 'session',
  legalEntityId: '30000000-0000-4000-8000-000000000001',
  principalId: '20000000-0000-4000-8000-000000000001',
  tenantId: '10000000-0000-4000-8000-000000000001',
});

it('uses the Core 200-character meaningful-query contract without changing resource selectors', () => {
  const payload = { compositionRevision: 'a'.repeat(64), query: 'a'.repeat(200), resourceTypes: [] };
  expect(Schema.is(ShellSearchPayloadSchema)(payload)).toBe(true);
  for (const query of ['', '   ', '\u0301', 'a'.repeat(201)]) {
    expect(Schema.is(ShellSearchPayloadSchema)({ ...payload, query })).toBe(false);
  }
  expect(Schema.decodeUnknownSync(ShellSearchPayloadSchema)({ ...payload, query: '  ADAPTÉRY  ' })).toEqual({
    ...payload,
    query: 'ADAPTÉRY',
  });
});

const signedModule = 'signed.records';
const signedApp = 'signed-records';
const signedType = `${signedModule}.record`;
const signedIssuer = 'https://local-search-issuer.test';
const signedNow = 1_795_000_000;
const signedCorrelation = 'signed-production-search';

const oauthSearchPrincipal = (access: 'read' | 'write', agent = false) => {
  const actingPrincipalId = agent ? '00000000-0000-4000-8000-000000000007' : retainedGrant.actingPrincipalId;
  const description = connectionDescription({
    acting: { displayName: 'Verified fixture actor', kind: agent ? 'agent' : 'human', principalId: actingPrincipalId },
    client: {
      clientId: retainedGrant.clientId,
      host: retainedGrant.clientHost,
      kind: retainedGrant.clientKind,
      logoUri: null,
      name: retainedGrant.clientName,
    },
    delegatedBy: agent ? { displayName: 'Verified operator', principalId: retainedGrant.userPrincipalId } : null,
    grantId: retainedGrant.grantId,
    legalEntityId: retainedGrant.legalEntityId,
    modules: [{ label: signedModule, moduleId: signedModule, read: true, write: access === 'write' }],
    profileId: retainedGrant.profileId,
    tenantId: retainedGrant.tenantId,
    writePolicy: access === 'write' ? 'direct' : 'read_only',
  });
  return connectionPrincipalContext({
    description,
    grant: { ...toGrantRow(retainedGrant), actingKind: agent ? 'agent' : 'human', actingPrincipalId },
  });
};
const signedSessionPrincipal = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
  ...principal,
  authContextRef: 'better-auth-session:signed-search-fixture',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
});

const signedContract = () => {
  const base = makeModuleContractFixture({ appId: signedApp, moduleId: signedModule });
  return {
    ...base,
    manifest: {
      ...base.manifest,
      publicSurface: {
        ...base.manifest.publicSurface,
        resourceTypes: [
          {
            capabilities: {
              graphVisible: false,
              linkable: true,
              mediaAttachable: false,
              searchable: true,
              timelineVisible: false,
            },
            description: 'Fixture current owner record',
            key: signedType,
            label: 'Fixture record',
            owningModuleId: signedModule,
          },
        ],
        search: [
          {
            accessFiltering: 'resource_permission',
            key: `${signedModule}.search`,
            owningModuleId: signedModule,
            resourceType: signedType,
          },
        ],
        shellContributions: {
          ...base.manifest.publicSurface.shellContributions,
          search: [
            {
              accessDeclaration: {
                key: `${signedModule}.records.read`,
                kind: 'read',
                modes: ['run'],
                placement: { group: 'records', level: 'basic' },
                risk: 'routine',
                selectors: [],
              },
              contributionKey: `${signedModule}.search.contribution`,
              entrypoint: {
                access: 'read',
                authorization: { kind: 'protected' },
                entrypointKey: `${signedModule}.search`,
                moduleKey: signedModule,
                role: 'search',
                scope: 'tenant',
              },
              searchKey: `${signedModule}.search`,
            },
          ],
        },
      },
    },
  };
};
interface SignedCalls {
  issuer: number;
  jtis: number;
}

/** Owns local in-memory key material for this Effect scope. No key, JWT or credential is written to evidence.
 * Production projection + real strict issuer + registration port + signature verification + actual receiver and
 * both Core ReadRuntime lifecycles execute. SQL, permissions and module transport remain deterministic fixtures.
 */
const signedSearchFixture = Effect.fn('SearchSigningTest.fixture')(function* signedSearchFixture(
  expected: TrustedPrincipalContext,
) {
  const snapshot = yield* makeCompositionSnapshot([signedContract()]);
  const catalog = yield* makeInstalledModuleCatalogLoader(Effect.succeed(snapshot));
  const { privateKey, publicKey } = yield* Effect.promise(() =>
    generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true }),
  );
  const jwk = yield* Effect.promise(() => exportJWK(privateKey));
  const configuration: GatewayIssuerConfigValue = {
    issuer: signedIssuer,
    privateJwk: {
      alg: 'EdDSA',
      crv: 'Ed25519',
      d: yield* Effect.fromNullishOr(jwk.d),
      kid: 'owned-local-search-test-key',
      kty: 'OKP',
      use: 'sig',
      x: yield* Effect.fromNullishOr(jwk.x),
    },
  };
  const calls: SignedCalls = { issuer: 0, jtis: 0 };
  const registrations: GatewayScopeGrantInput[] = [];
  const issuerLayer = makeGatewayIssuerLayer({
    currentTimeSeconds: Effect.succeed(signedNow),
    generateJti: Effect.sync(() => {
      calls.jtis += 1;
      return `60000000-0000-4000-8000-${String(calls.jtis).padStart(12, '0')}`;
    }),
    loadAdmission: Effect.succeed({
      audiences: new Map([[signedApp, `${signedApp}-build`]]),
      revision: catalog.composition.revision,
    }),
    loadConfig: Effect.succeed(configuration),
  }).pipe(
    Layer.provide(
      Layer.succeed(GatewayScopeGrantRegistrar, {
        databaseTimeSeconds: () => Effect.succeed(signedNow),
        register: (input) =>
          Effect.sync(() => {
            registrations.push(input);
          }),
      }),
    ),
  );
  const realIssuer = Context.get(yield* Layer.build(issuerLayer), GatewayIssuer);
  const tracedIssuer: (typeof GatewayIssuer)['Service'] = {
    issue: (input) => {
      calls.issuer += 1;
      return realIssuer.issue(input);
    },
    issueDocument: realIssuer.issueDocument,
    issueSymmy: realIssuer.issueSymmy,
    now: realIssuer.now,
  };
  const providerIssuer = {
    issueAssertion: (input: Parameters<typeof issueShellSearchProviderAssertion>[0]) =>
      issueShellSearchProviderAssertion(input).pipe(Effect.provideService(GatewayIssuer, tracedIssuer)),
  };
  const receiver = bindGatewayPrincipalVerifier(signedApp, { appId: signedApp, buildMarker: `${signedApp}-build` });
  const receiverLayer = makeGatewayPrincipalVerifierLayer(
    ConfigProvider.fromUnknown({
      ONTOS_GATEWAY_ISSUER: signedIssuer,
      ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({
        keys: [
          {
            alg: 'EdDSA',
            crv: 'Ed25519',
            kid: configuration.privateJwk.kid,
            kty: 'OKP',
            use: 'sig',
            x: configuration.privateJwk.x,
          },
        ],
      }),
    }),
  );
  const compositionLayer = makeActiveApplicationCompositionLayer(Effect.succeed(snapshot));
  const verification = yield* Layer.build(Layer.merge(receiverLayer, compositionLayer));
  const verify = Effect.fn('SearchSigningTest.verify')(function* verify(authorization: string) {
    const token = authorization.slice('Bearer '.length);
    const verified = yield* Effect.promise(() =>
      jwtVerify(token, publicKey, {
        algorithms: ['EdDSA'],
        audience: signedApp,
        currentDate: new Date((signedNow + 1) * 1000),
        issuer: signedIssuer,
      }),
    );
    const claims = yield* Schema.decodeUnknownEffect(GatewayContextV2ClaimsSchema, { onExcessProperty: 'error' })(
      verified.payload,
    );
    expect(claims.principal).toEqual(expected);
    expect(claims.sub).toBe(expected.principalId);
    expect(claims.compositionRevision).toBe(catalog.composition.revision);
    expect(claims.targetBuildMarker).toBe(`${signedApp}-build`);
    expect(verified.protectedHeader).toEqual({ alg: 'EdDSA', kid: configuration.privateJwk.kid, typ: 'JWT' });
    expect(claims.principal).not.toHaveProperty('correlationId');
    expect(claims.principal).not.toHaveProperty('traceId');
    expect(claims.principal).not.toHaveProperty('audience');
    const actual = yield* receiver
      .verify(Redacted.make(authorization), { databaseTimeSeconds: Effect.succeed(signedNow + 1) })
      .pipe(Effect.provideContext(verification));
    expect(actual).toEqual(expected);
    return actual;
  });
  return { calls, catalog, providerIssuer, registrations, verify };
});

it.layer(ShellCryptoLive)((suite) => {
  for (const [label, expected] of [
    ['OAuth read', oauthSearchPrincipal('read')],
    ['OAuth write', oauthSearchPrincipal('write')],
    ['delegated OAuth agent', oauthSearchPrincipal('write', true)],
    ['session', signedSessionPrincipal],
  ] as const) {
    suite.effect(`production projection signs and verifies unchanged ${label} authority`, () =>
      Effect.gen(function* signedRoundtrip() {
        const f = yield* signedSearchFixture(expected);
        const authorization = yield* f.providerIssuer.issueAssertion({
          appId: signedApp,
          compositionRevision: f.catalog.composition.revision,
          context: { ...expected, correlationId: signedCorrelation },
        });
        expect(yield* f.verify(authorization)).toEqual(expected);
        expect(f.calls).toEqual({ issuer: 1, jtis: 1 });
        expect(f.registrations).toHaveLength(1);
        expect(f.registrations[0]).toMatchObject({
          audience: signedApp,
          expiresAtEpochSeconds: signedNow + 300,
          legalEntityId: expected.legalEntityId,
          principalId: expected.principalId,
          tenantId: expected.tenantId,
        });
      }).pipe(Effect.scoped),
    );
  }

  suite.effect(
    'production projection omits only operational fields and preserves canonical support and storefront fields',
    () =>
      Effect.gen(function* canonicalOptionals() {
        for (const expected of [
          yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
            ...signedSessionPrincipal,
            authMethod: 'support_impersonation',
            impersonatedByPrincipalId: '20000000-0000-4000-8000-000000000099',
          }),
          yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
            ...signedSessionPrincipal,
            trustedStorefrontId: 'fixture-storefront',
          }),
        ]) {
          const f = yield* signedSearchFixture(expected);
          const context = {
            ...expected,
            audience: 'operational-only',
            correlationId: signedCorrelation,
            traceId: 'operational-trace',
          };
          const authorization = yield* f.providerIssuer.issueAssertion({
            appId: signedApp,
            compositionRevision: f.catalog.composition.revision,
            context,
          });
          expect(yield* f.verify(authorization)).toEqual(expected);
          expect(f.calls.issuer).toBe(1);
          expect(f.registrations).toHaveLength(1);
        }
      }).pipe(Effect.scoped),
  );

  suite.effect('the production projection rejects malformed OAuth authority before the real issuer is called', () =>
    Effect.gen(function* invalidProjectionAuthority() {
      const expected = oauthSearchPrincipal('read');
      const { connection: _connection, ...missing } = expected;
      for (const malformed of [missing, { ...expected, authBindingId: 'malformed-binding' }]) {
        const f = yield* signedSearchFixture(expected);
        const failure = yield* f.providerIssuer
          .issueAssertion({
            appId: signedApp,
            compositionRevision: f.catalog.composition.revision,
            context: { ...malformed, correlationId: signedCorrelation },
          })
          .pipe(Effect.result);
        expect(Result.isFailure(failure)).toBe(true);
        expect(f.calls).toEqual({ issuer: 0, jtis: 0 });
        expect(f.registrations).toEqual([]);
      }
    }).pipe(Effect.scoped),
  );
});

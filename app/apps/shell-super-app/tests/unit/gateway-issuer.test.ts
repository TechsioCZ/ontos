import { Cause, ConfigProvider, DateTime, Effect, Exit, Fiber, Layer, Predicate, Redacted, Schema } from 'effect';
import { Digest, SecureRandom } from 'effect/crypto';
import { expect, rs, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';
import { decodeJwt, decodeProtectedHeader, exportJWK, generateKeyPair, jwtVerify } from 'jose';
import {
  EXTERNAL_GATEWAY_ASSERTION_VERSION,
  GatewayActorClaimSchema,
  GatewayContextClaimsSchema,
  GatewayContextV2ClaimsSchema,
  INVITATION_ACCEPTANCE_GATEWAY_OPERATION,
  STOREFRONT_ACCESS_TOKEN_USE,
} from '@app/shared-contracts';

import {
  GatewayAssertionReplayError,
  GatewayScopeGrantUnavailableError,
  makeActiveApplicationCompositionLayer,
} from '@app/core-runtime';
import { whileProcessIsBusy } from '@app/core-runtime/testing/busy-process';
import { RegisteredGatewayWorkloadSchema } from '@app/core-runtime/auth/system-principal-context-provenance';
import { makeModuleContractFixture } from '../../../../packages/core-runtime/src/testing/module-contract.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import {
  capturingScopeGrantRegistrar,
  noopScopeGrantRegistrar,
  scopeGrantRegistrarLayer,
} from '../support/gateway-issuer-layer.ts';

import type { GatewayAssertionRedemption } from '../../../../packages/core-runtime/src/auth/gateway-assertion-redemption.ts';
import {
  ActionPrincipalInvalidErrorSchema,
  ActionPrincipalScopeErrorSchema,
  assertionTimeHolds,
  bindGatewayPrincipalVerifier,
  makeGatewayPrincipalVerifierLayer,
} from '../../../../packages/gateway-principal-verifier/src/server.ts';
import { verifyModuleSourceAssertion } from '../../api/auth/gateway-assertion-evidence.ts';
import { GatewayDelegationError } from '../../api/auth/gateway-delegation-errors.ts';
import { GatewayModuleBindingSchema } from '../../api/auth/gateway-delegation-policy.ts';
import { makeGatewayDelegationVerificationLayer } from '../../api/auth/gateway-delegation-verification.ts';
import { parseGatewayIssuerConfig } from '../../api/auth/gateway-issuer-config.ts';
import type { GatewayIssuerConfigValue } from '../../api/auth/gateway-issuer-config.ts';
import {
  GatewayIssuer,
  GatewayIssuerError,
  gatewayIssuerFailureClass,
  gatewayIssuerRefusalReason,
  issueGatewayContextAssertion,
  issueOperationRestrictedGatewayContextAssertion,
  issueRouteScopedGatewayContextAssertion,
  issueStorefrontAccessTokenAssertion,
  issueSymmyGatewayContextAssertion,
  makeGatewayIssuerLayer,
  ShellCryptoLive,
  SYMMY_INGRESS_AUDIENCE,
} from '../../api/auth/gateway-issuer.ts';
import type { GatewayIssuerLayerOptions } from '../../api/auth/gateway-issuer.ts';
import {
  DOCUMENT_GATEWAY_ASSERTION_LIMIT,
  DOCUMENT_GATEWAY_ASSERTIONS_PER_AUDIENCE,
  DocumentGatewayContextsRequestSchema,
} from '../../shared/document-gateway-api.ts';

const withOptionalProperty = <Base extends object, Key extends PropertyKey, Value, Trailing extends object>(
  base: Base,
  condition: boolean,
  key: Key,
  value: Value,
  trailing: Trailing,
) => (condition ? { ...base, [key]: value, ...trailing } : { ...base, ...trailing });

it.layer(ShellCryptoLive)((suite) => {
  suite.effect('provides native randomness and payload digests for Shell-hosted Core Media', () =>
    Effect.gen(function* shellCryptoServices() {
      const random = yield* SecureRandom.SecureRandom;
      expect(Schema.is(Schema.String.check(Schema.isUUID(4)))(yield* random.uuidV4())).toBe(true);
      const digest = yield* Digest.Digest;
      expect(yield* digest.digestHex(Digest.sha256, new TextEncoder().encode('abc'))).toBe(
        'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      );
    }),
  );
});

const issuer = 'https://shell.example.test';
const compositionRevision = 'a'.repeat(64);
const principal = {
  authBindingId: '10000000-0000-4000-8000-000000000001',
  authContextRef: 'better-auth-session:safe-reference',
  authMethod: 'support_impersonation' as const,
  impersonatedByPrincipalId: '20000000-0000-4000-8000-000000000001',
  legalEntityId: '30000000-0000-4000-8000-000000000001',
  principalId: '40000000-0000-4000-8000-000000000001',
  tenantId: '50000000-0000-4000-8000-000000000001',
};
const namespacedPrincipal = {
  ...principal,
  authenticationNamespaceId: 'test.staff.better-auth.v1',
};

const makeConfiguration = (): Effect.Effect<{
  readonly configuration: GatewayIssuerConfigValue;
  readonly publicKey: CryptoKey;
}> =>
  Effect.gen(function* testProgram1() {
    const { privateKey, publicKey } = yield* Effect.promise(() =>
      generateKeyPair('EdDSA', {
        crv: 'Ed25519',
        extractable: true,
      }),
    );
    const privateJwk = yield* Effect.promise(() => exportJWK(privateKey));
    return {
      configuration: {
        issuer,
        privateJwk: {
          alg: 'EdDSA',
          crv: 'Ed25519',
          d: privateJwk.d ?? '',
          kid: 'current-2026-08',
          kty: 'OKP',
          use: 'sig',
          x: privateJwk.x ?? '',
        },
      },
      publicKey,
    };
  });

const dependencies = (
  configuration: GatewayIssuerConfigValue,
  overrides: Partial<GatewayIssuerLayerOptions> = {},
): GatewayIssuerLayerOptions => ({
  currentTimeSeconds: Effect.succeed(1_700_000_000),
  generateJti: Effect.succeed('60000000-0000-4000-8000-000000000001'),
  loadAdmission: Effect.succeed({
    audiences: new Map([['property-registry', 'property-registry-build']]),
    revision: compositionRevision,
  }),
  loadConfig: Effect.succeed(configuration),
  ...overrides,
});

const issuerContext = (
  options: GatewayIssuerLayerOptions,
  registrar?: Parameters<typeof scopeGrantRegistrarLayer>[0],
) => Layer.build(makeGatewayIssuerLayer(options).pipe(Layer.provide(scopeGrantRegistrarLayer(registrar))));

const issueGatewayContextAssertionWith = <Principal>(
  input: {
    readonly audience: string;
    readonly compositionRevision?: string;
    readonly principal: Principal;
  },
  options: GatewayIssuerLayerOptions,
) =>
  Effect.flatMap(issuerContext(options), (fixtureServices) =>
    Effect.provideContext(
      issueGatewayContextAssertion({
        ...input,
        compositionRevision: input.compositionRevision ?? compositionRevision,
      }),
      fixtureServices,
    ),
  );

it.effect('memoises configuration within the refresh window and issues signed assertions', () =>
  Effect.gen(function* testProgram2() {
    const { configuration, publicKey } = yield* makeConfiguration();
    let configurationLoads = 0;
    const services = yield* issuerContext(
      dependencies(configuration, {
        loadConfig: Effect.sync(() => {
          configurationLoads += 1;
          return configuration;
        }),
      }),
    );
    const [result] = yield* Effect.all(
      [
        issueGatewayContextAssertion({
          audience: 'property-registry',
          compositionRevision,
          principal,
        }),
        issueGatewayContextAssertion({
          audience: 'property-registry',
          compositionRevision,
          principal,
        }),
      ],
      { concurrency: 2 },
    ).pipe(Effect.provideContext(services));
    const header = decodeProtectedHeader(result.token);
    const claims = decodeJwt(result.token);
    const verified = yield* Effect.promise(() =>
      jwtVerify(result.token, publicKey, {
        algorithms: ['EdDSA'],
        audience: 'property-registry',
        currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(1_700_000_001_000)),
        issuer,
      }),
    );

    expect(result.expiresAt).toBe(1_700_000_300);
    expect(result.compositionRevision).toBe(compositionRevision);
    expect(result.apiBaseUrl).toBe(
      '/shell-super-app-api/module-api/property-registry/property-registry-build/property-registry-api',
    );
    expect(header).toEqual({
      alg: 'EdDSA',
      kid: 'current-2026-08',
      typ: 'JWT',
    });
    expect(claims).toEqual({
      aud: 'property-registry',
      compositionRevision,
      exp: 1_700_000_300,
      iat: 1_700_000_000,
      iss: issuer,
      jti: '60000000-0000-4000-8000-000000000001',
      principal,
      sub: principal.principalId,
      targetBuildMarker: 'property-registry-build',
      ver: 1,
    });
    const legacyClaims = yield* Schema.decodeUnknownEffect(GatewayContextClaimsSchema)(claims);
    expect(legacyClaims.principal.authenticationNamespaceId).toBeUndefined();
    expect(verified.payload['principal']).toEqual(principal);
    expect(JSON.stringify(claims)).not.toMatch(
      /email|displayName|credential|cookie|sessionToken|actionKey|permission|policy|businessPayload/u,
    );
    expect(configurationLoads).toBe(1);
  }),
);

it.effect('shares cached configuration across concurrent valid issuances', () =>
  Effect.gen(function* testProgram3() {
    const { configuration, publicKey } = yield* makeConfiguration();
    let loadConfigCount = 0;
    const services = yield* issuerContext(
      dependencies(configuration, {
        loadConfig: Effect.sync(() => {
          loadConfigCount += 1;
          return configuration;
        }),
      }),
    );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        rs.restoreAllMocks();
      }),
    );
    const importKey = rs.spyOn(globalThis.crypto.subtle, 'importKey');
    const results = yield* Effect.all(
      Array.from({ length: 8 }, () =>
        issueGatewayContextAssertion({
          audience: 'property-registry',
          compositionRevision,
          principal,
        }),
      ),
      { concurrency: 8 },
    ).pipe(Effect.provideContext(services));
    // The signing key is imported once and shared: the slot serialises concurrent first callers.
    expect(importKey).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(8);
    expect(loadConfigCount).toBe(1);
    yield* Effect.all(
      results.map((result) =>
        Effect.gen(function* testProgram4() {
          const verified = yield* Effect.promise(() =>
            jwtVerify(result.token, publicKey, {
              algorithms: ['EdDSA'],
              audience: 'property-registry',
              currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(1_700_000_001_000)),
              issuer,
            }),
          );
          expect(verified.payload['principal']).toEqual(principal);
        }),
      ),
      { concurrency: 'unbounded' },
    );
  }),
);

it.effect('admits a document once and signs each available audience independently', () =>
  Effect.gen(function* documentIssuance() {
    const { configuration, publicKey } = yield* makeConfiguration();
    let admissionLoads = 0;
    let signatures = 0;
    const services = yield* issuerContext(
      dependencies(configuration, {
        generateJti: Effect.sync(() => {
          signatures += 1;
          return `document-assertion-${signatures}`;
        }),
        loadAdmission: Effect.sync(() => {
          admissionLoads += 1;
          return {
            audiences: new Map([
              ['property-registry', 'property-registry-build'],
              ['tagging', 'tagging-build'],
            ]),
            revision: compositionRevision,
          };
        }),
      }),
    );
    const assertions = yield* GatewayIssuer.pipe(
      Effect.flatMap((gateway) =>
        gateway.issueDocument({
          audiences: ['property-registry', 'unavailable-owner', 'tagging'],
          compositionRevision,
          principal,
        }),
      ),
      Effect.provideContext(services),
    );
    expect(admissionLoads).toBe(1);
    expect(signatures).toBe(2);
    expect(assertions.map(({ audience }) => audience)).toEqual(['property-registry', 'tagging']);
    for (const assertion of assertions) {
      const verified = yield* Effect.promise(() =>
        jwtVerify(assertion.token, publicKey, {
          algorithms: ['EdDSA'],
          audience: assertion.audience,
          currentDate: new Date(1_700_000_001_000),
          issuer,
        }),
      );
      expect(verified.payload['principal']).toEqual(principal);
      expect(verified.payload['compositionRevision']).toBe(compositionRevision);
      expect(verified.payload['targetBuildMarker']).toBe(`${assertion.audience}-build`);
    }
  }),
);

it.effect(
  'issues several assertions of one audience as separate single-use assertions, each checked and registered',
  () =>
    Effect.gen(function* repeatedAudiences() {
      const { configuration, publicKey } = yield* makeConfiguration();
      const { inputs, registrar } = capturingScopeGrantRegistrar();
      let admissionLoads = 0;
      let jtis = 0;
      const services = yield* issuerContext(
        dependencies(configuration, {
          generateJti: Effect.sync(() => {
            jtis += 1;
            return `6${String(jtis).padStart(7, '0')}-0000-4000-8000-000000000001`;
          }),
          loadAdmission: Effect.sync(() => {
            admissionLoads += 1;
            return {
              audiences: new Map([
                ['property-registry', 'property-registry-build'],
                ['tagging', 'tagging-build'],
              ]),
              revision: compositionRevision,
            };
          }),
        }),
        registrar,
      );
      const assertions = yield* GatewayIssuer.pipe(
        Effect.flatMap((gateway) =>
          gateway.issueDocument({
            audiences: [
              'property-registry',
              'property-registry',
              'unavailable-owner',
              'property-registry',
              'unavailable-owner',
              'tagging',
            ],
            compositionRevision,
            principal,
          }),
        ),
        Effect.provideContext(services),
      );
      // One admission for the whole batch; the refused audience is left out each time it is named and fails no other.
      expect(admissionLoads).toBe(1);
      expect(assertions.map(({ audience }) => audience)).toEqual([
        'property-registry',
        'property-registry',
        'property-registry',
        'tagging',
      ]);
      // Each one is its own assertion: its own id and token, its own scope grant for this person, tenant and company.
      const ids = new Set<string>();
      for (const assertion of assertions) {
        const verified = yield* Effect.promise(() =>
          jwtVerify(assertion.token, publicKey, {
            algorithms: ['EdDSA'],
            audience: assertion.audience,
            currentDate: new Date(1_700_000_001_000),
            issuer,
          }),
        );
        expect(verified.payload['principal']).toEqual(principal);
        expect(verified.payload.exp).toBe((verified.payload.iat ?? 0) + 300);
        ids.add(verified.payload.jti ?? '');
      }
      expect(ids.size).toBe(4);
      expect(new Set(assertions.map(({ token }) => token)).size).toBe(4);
      expect(inputs.map(({ jti }) => jti).toSorted()).toEqual([...ids].toSorted());
      expect(inputs.map((input) => Redacted.value(input.assertion)).toSorted()).toEqual(
        assertions.map(({ token }) => token).toSorted(),
      );
      for (const input of inputs) {
        expect(input).toMatchObject({
          legalEntityId: principal.legalEntityId,
          principalId: principal.principalId,
          tenantId: principal.tenantId,
        });
      }
    }),
);

const documentRequest = (audiences: readonly string[]) => ({ audiences, compositionRevision });
const namedTimes = (audience: string, times: number) => Array.from({ length: times }, () => audience);

it('bounds a document batch at eight assertions of one audience and 64 in all', () => {
  const decode = Schema.decodeUnknownExit(DocumentGatewayContextsRequestSchema);
  const request = documentRequest;
  const named = namedTimes;
  expect(Exit.isSuccess(decode(request(named('property-registry', 8))))).toBe(true);
  expect(Exit.isFailure(decode(request(named('property-registry', 9))))).toBe(true);
  const sixtyFour = Array.from({ length: 8 }, (_, index) => named(`owner-${index}`, 8)).flat();
  expect(Exit.isSuccess(decode(request(sixtyFour)))).toBe(true);
  expect(Exit.isFailure(decode(request([...sixtyFour, 'owner-8'])))).toBe(true);
});

it.effect('rereads document admission after revocation and revision changes before issuing assertions', () =>
  Effect.gen(function* documentAdmissionChanges() {
    const { configuration } = yield* makeConfiguration();
    let admissionLoads = 0;
    let admitted = true;
    let revision = compositionRevision;
    const services = yield* issuerContext(
      dependencies(configuration, {
        loadAdmission: Effect.sync(() => {
          admissionLoads += 1;
          return {
            audiences: admitted
              ? new Map([['property-registry', 'property-registry-build']])
              : new Map<string, string>(),
            revision,
          };
        }),
      }),
    );
    yield* Effect.gen(function* changeAdmissionBetweenDocuments() {
      const gateway = yield* GatewayIssuer;
      const input = { audiences: ['property-registry'], compositionRevision, principal };
      expect(yield* gateway.issueDocument(input)).toHaveLength(1);
      admitted = false;
      expect(yield* gateway.issueDocument(input)).toEqual([]);
      admitted = true;
      revision = 'b'.repeat(64);
      expect((yield* Effect.flip(gateway.issueDocument(input))).code).toBe('gateway_revision_unsupported');
      const refreshed = yield* gateway.issueDocument({ ...input, compositionRevision: revision });
      expect(refreshed[0]?.compositionRevision).toBe(revision);
      expect(admissionLoads).toBe(4);
    }).pipe(Effect.provideContext(services));
  }),
);

it.effect('rejects an invalid document principal before admission and leaves an empty batch idle', () =>
  Effect.gen(function* invalidDocumentPrincipal() {
    const { configuration } = yield* makeConfiguration();
    let admissionLoads = 0;
    const services = yield* issuerContext(
      dependencies(configuration, {
        loadAdmission: Effect.sync(() => {
          admissionLoads += 1;
          return { audiences: new Map<string, string>(), revision: compositionRevision };
        }),
      }),
    );
    yield* Effect.gen(function* documentPrincipalChecks() {
      const gateway = yield* GatewayIssuer;
      const failure = yield* Effect.flip(
        gateway.issueDocument({
          audiences: ['property-registry'],
          compositionRevision,
          principal: { ...principal, principalId: 'invalid' },
        }),
      );
      expect(failure.stage).toBe('principal');
      expect(yield* gateway.issueDocument({ audiences: [], compositionRevision, principal })).toEqual([]);
      expect(admissionLoads).toBe(0);
    }).pipe(Effect.provideContext(services));
  }),
);

it.effect('issues and verifies v2 assertions for namespaced principals', () =>
  Effect.flatMap(
    Layer.build(
      makeActiveApplicationCompositionLayer(
        makeCompositionSnapshot([
          makeModuleContractFixture({ appId: 'property-registry', moduleId: 'property.registry' }),
        ]),
      ),
    ),
    (fixtureServices) =>
      Effect.provideContext(
        Effect.gen(function* testProgramNamespacedPrincipal() {
          const { configuration, publicKey } = yield* makeConfiguration();
          const snapshot = yield* makeCompositionSnapshot([
            makeModuleContractFixture({ appId: 'property-registry', moduleId: 'property.registry' }),
          ]);
          const selectedRevision = snapshot.composition.revision;
          const services = yield* issuerContext(
            dependencies(configuration, {
              loadAdmission: Effect.succeed({
                audiences: new Map([['property-registry', 'property-registry-build']]),
                revision: selectedRevision,
              }),
            }),
          );
          const [legacyResult, result] = yield* Effect.all([
            issueGatewayContextAssertion({
              audience: 'property-registry',
              compositionRevision: selectedRevision,
              principal,
            }),
            issueGatewayContextAssertion({
              audience: 'property-registry',
              compositionRevision: selectedRevision,
              principal: namespacedPrincipal,
            }),
          ]).pipe(Effect.provideContext(services));
          const verified = yield* Effect.promise(() =>
            jwtVerify(result.token, publicKey, {
              algorithms: ['EdDSA'],
              audience: 'property-registry',
              currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(1_700_000_001_000)),
              issuer,
            }),
          );
          const claims = yield* Schema.decodeUnknownEffect(GatewayContextV2ClaimsSchema)(verified.payload);

          expect(claims.ver).toBe(EXTERNAL_GATEWAY_ASSERTION_VERSION);
          expect(claims.principal).toEqual(namespacedPrincipal);
          expect(claims.sub).toBe(namespacedPrincipal.principalId);

          const receiverEnvironment = {
            ONTOS_GATEWAY_ISSUER: issuer,
            ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({
              keys: [
                {
                  alg: configuration.privateJwk.alg,
                  crv: configuration.privateJwk.crv,
                  kid: configuration.privateJwk.kid,
                  kty: configuration.privateJwk.kty,
                  use: configuration.privateJwk.use,
                  x: configuration.privateJwk.x,
                },
              ],
            }),
          } as const;
          const receiver = bindGatewayPrincipalVerifier('property-registry', {
            appId: 'property-registry',
            buildMarker: 'property-registry-build',
          });
          const receiverServices = yield* Layer.build(
            makeGatewayPrincipalVerifierLayer(ConfigProvider.fromUnknown(receiverEnvironment)),
          );
          const mappedLegacy = yield* receiver
            .verify(Redacted.make(`Bearer ${legacyResult.token}`), {
              databaseTimeSeconds: Effect.succeed(1_700_000_001),
            })
            .pipe(
              Effect.provideContext(
                yield* Layer.build(
                  makeGatewayPrincipalVerifierLayer(ConfigProvider.fromUnknown(receiverEnvironment), {
                    legacyNamespaceMapping: {
                      authenticationNamespaceId: namespacedPrincipal.authenticationNamespaceId,
                      issuer,
                    },
                  }),
                ),
              ),
            );
          expect(mappedLegacy).toEqual({
            ...principal,
            authenticationNamespaceId: namespacedPrincipal.authenticationNamespaceId,
          });
          expect(mappedLegacy.tenantId).toBe(principal.tenantId);

          const verifiedByReceiver = yield* receiver
            .verify(Redacted.make(`Bearer ${result.token}`), {
              databaseTimeSeconds: Effect.succeed(1_700_000_001),
            })
            .pipe(Effect.provideContext(receiverServices));
          expect(verifiedByReceiver).toEqual(namespacedPrincipal);
          expect(verifiedByReceiver.tenantId).toBe(namespacedPrincipal.tenantId);

          const wrongAudienceFailure = yield* Effect.flip(
            bindGatewayPrincipalVerifier('billing', { appId: 'billing', buildMarker: 'billing-build' })
              .verify(Redacted.make(`Bearer ${result.token}`), {
                databaseTimeSeconds: Effect.succeed(1_700_000_001),
              })
              .pipe(Effect.provideContext(receiverServices)),
          );
          expect(Schema.is(ActionPrincipalScopeErrorSchema)(wrongAudienceFailure)).toBe(true);

          const wrongIssuerFailure = yield* Effect.flip(
            receiver
              .verify(Redacted.make(`Bearer ${result.token}`), {
                databaseTimeSeconds: Effect.succeed(1_700_000_001),
              })
              .pipe(
                Effect.provideContext(
                  yield* Layer.build(
                    makeGatewayPrincipalVerifierLayer(
                      ConfigProvider.fromUnknown({
                        ...receiverEnvironment,
                        ONTOS_GATEWAY_ISSUER: 'https://other-shell.example.test',
                      }),
                    ),
                  ),
                ),
              ),
          );
          expect(Schema.is(ActionPrincipalScopeErrorSchema)(wrongIssuerFailure)).toBe(true);

          const tokenParts = result.token.split('.');
          const signature = tokenParts[2] ?? '';
          const tamperedToken = [
            tokenParts[0],
            tokenParts[1],
            `${signature.startsWith('A') ? 'B' : 'A'}${signature.slice(1)}`,
          ].join('.');
          const tamperedFailure = yield* Effect.flip(
            receiver
              .verify(Redacted.make(`Bearer ${tamperedToken}`), {
                databaseTimeSeconds: Effect.succeed(1_700_000_001),
              })
              .pipe(Effect.provideContext(receiverServices)),
          );
          expect(Schema.is(ActionPrincipalInvalidErrorSchema)(tamperedFailure)).toBe(true);

          const redemptionInputs: Parameters<GatewayAssertionRedemption['consume']>[0][] = [];
          const redemption: GatewayAssertionRedemption = {
            consume: (input) =>
              Effect.sync(() => {
                redemptionInputs.push(input);
              }),
          };
          const redeemed = yield* receiver
            .verifyAndRedeem(Redacted.make(`Bearer ${result.token}`), {
              redemption,
            })
            .pipe(Effect.provideContext(receiverServices));
          expect(redeemed).toEqual(namespacedPrincipal);
          expect(redemptionInputs).toHaveLength(1);
          expect(redemptionInputs[0]).toEqual({
            audience: 'property-registry',
            expiresAtEpochSeconds: 1_700_000_300,
            issuedAtEpochSeconds: 1_700_000_000,
            issuer,
            jti: '60000000-0000-4000-8000-000000000001',
          });
        }),
        fixtureServices,
      ),
  ),
);

it.effect('allows the next issuance after interrupting a pending key import', () =>
  Effect.gen(function* testProgram5() {
    const { configuration, publicKey } = yield* makeConfiguration();
    const started = Promise.withResolvers<boolean>();
    const blocked = Promise.withResolvers<CryptoKey>();
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        blocked.resolve(publicKey);
        rs.restoreAllMocks();
      }),
    );
    rs.spyOn(globalThis.crypto.subtle, 'importKey').mockImplementationOnce(() => {
      started.resolve(true);
      return blocked.promise;
    });
    const result = yield* Effect.gen(function* interruptedImport() {
      const gatewayIssuer = yield* GatewayIssuer;
      const first = yield* gatewayIssuer
        .issue({ audience: 'property-registry', compositionRevision, principal })
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => started.promise);
      yield* Fiber.interrupt(first);
      expect(Exit.isFailure(yield* Fiber.await(first))).toBe(true);
      return yield* gatewayIssuer.issue({
        audience: 'property-registry',
        compositionRevision,
        principal,
      });
    }).pipe(Effect.provideContext(yield* issuerContext(dependencies(configuration))));
    yield* Effect.promise(() =>
      jwtVerify(result.token, publicKey, {
        algorithms: ['EdDSA'],
        audience: 'property-registry',
        currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(1_700_000_001_000)),
        issuer,
      }),
    );
  }),
);

it.effect('refreshes configuration after 30 seconds and replaces the rotated signing key', () =>
  Effect.gen(function* testProgram6() {
    const { configuration: initialConfiguration, publicKey: initialPublicKey } = yield* makeConfiguration();
    const { configuration: generatedRotatedConfiguration, publicKey: rotatedPublicKey } = yield* makeConfiguration();
    const rotatedConfiguration = {
      ...generatedRotatedConfiguration,
      privateJwk: {
        ...generatedRotatedConfiguration.privateJwk,
        kid: 'rotated-2026-09',
      },
    };
    let loadConfigCount = 0;
    const services = yield* issuerContext(
      dependencies(initialConfiguration, {
        loadConfig: Effect.sync(() => {
          loadConfigCount += 1;
          return loadConfigCount === 1 ? initialConfiguration : rotatedConfiguration;
        }),
      }),
    );
    const [initialResult, rotatedResult] = yield* Effect.gen(function* gatewayRotationSequence() {
      const initial = yield* issueGatewayContextAssertion({
        audience: 'property-registry',
        compositionRevision,
        principal,
      });
      const cached = yield* issueGatewayContextAssertion({
        audience: 'property-registry',
        compositionRevision,
        principal,
      });
      expect(loadConfigCount).toBe(1);
      expect(decodeProtectedHeader(cached.token).kid).toBe(initialConfiguration.privateJwk.kid);
      yield* TestClock.adjust('31 seconds');
      const rotated = yield* issueGatewayContextAssertion({
        audience: 'property-registry',
        compositionRevision,
        principal,
      });
      return [initial, rotated] as const;
    }).pipe(Effect.provideContext(services));
    const initialHeader = decodeProtectedHeader(initialResult.token);
    const rotatedHeader = decodeProtectedHeader(rotatedResult.token);

    yield* Effect.promise(() =>
      jwtVerify(initialResult.token, initialPublicKey, {
        algorithms: ['EdDSA'],
        audience: 'property-registry',
        currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(1_700_000_001_000)),
        issuer,
      }),
    );
    yield* Effect.promise(() =>
      jwtVerify(rotatedResult.token, rotatedPublicKey, {
        algorithms: ['EdDSA'],
        audience: 'property-registry',
        currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(1_700_000_001_000)),
        issuer,
      }),
    );

    expect(loadConfigCount).toBe(2);
    expect(rotatedHeader.kid).toBe(rotatedConfiguration.privateJwk.kid);
    expect(rotatedHeader.kid).not.toBe(initialHeader.kid);
  }),
);

it.effect('does not cache configuration failures', () =>
  Effect.gen(function* testProgram7() {
    const { configuration } = yield* makeConfiguration();
    let loadConfigCount = 0;
    const services = yield* issuerContext(
      dependencies(configuration, {
        loadConfig: Effect.suspend(() => {
          loadConfigCount += 1;
          return loadConfigCount === 1 ? parseGatewayIssuerConfig({}) : Effect.succeed(configuration);
        }),
      }),
    );
    const [configurationError, result] = yield* Effect.gen(function* gatewayFailureSequence() {
      const configurationFailure = yield* Effect.flip(
        issueGatewayContextAssertion({
          audience: 'property-registry',
          compositionRevision,
          principal,
        }),
      );
      const issuedResult = yield* issueGatewayContextAssertion({
        audience: 'property-registry',
        compositionRevision,
        principal,
      });
      return [configurationFailure, issuedResult] as const;
    }).pipe(Effect.provideContext(services));
    expect(configurationError.stage).toBe('configuration');
    expect(result.token.length).toBeGreaterThan(0);
    expect(loadConfigCount).toBe(2);
  }),
);

it.effect('retries a failed key import on the next issuance', () =>
  Effect.gen(function* testProgram8() {
    const { configuration, publicKey } = yield* makeConfiguration();
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        rs.restoreAllMocks();
      }),
    );
    rs.spyOn(globalThis.crypto.subtle, 'importKey').mockRejectedValueOnce(new Error('transient import failure'));
    const [error, result] = yield* Effect.gen(function* retryImport() {
      const failed = yield* Effect.flip(
        issueGatewayContextAssertion({
          audience: 'property-registry',
          compositionRevision,
          principal,
        }),
      );
      const issued = yield* issueGatewayContextAssertion({
        audience: 'property-registry',
        compositionRevision,
        principal,
      });
      return [failed, issued] as const;
    }).pipe(Effect.provideContext(yield* issuerContext(dependencies(configuration))));
    expect(error.stage).toBe('signing');
    yield* Effect.promise(() =>
      jwtVerify(result.token, publicKey, {
        algorithms: ['EdDSA'],
        audience: 'property-registry',
        currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(1_700_000_001_000)),
        issuer,
      }),
    );
  }),
);

it.effect('fails closed for unknown audiences and invalid Effect-managed time', () =>
  Effect.gen(function* testProgram9() {
    const { configuration } = yield* makeConfiguration();
    const audienceErrors = yield* Effect.all(
      [
        Effect.flip(issueGatewayContextAssertionWith({ audience: 'billing', principal }, dependencies(configuration))),
        Effect.flip(
          issueGatewayContextAssertionWith({ audience: 'property.registry', principal }, dependencies(configuration)),
        ),
      ].map((effect) =>
        Effect.gen(function* testProgram10() {
          return yield* effect;
        }),
      ),
      { concurrency: 'unbounded' },
    );
    const timeError = yield* Effect.flip(
      issueGatewayContextAssertionWith(
        { audience: 'property-registry', compositionRevision, principal },
        dependencies(configuration, {
          currentTimeSeconds: Effect.succeed(-1),
        }),
      ),
    );

    expect(audienceErrors.every((error) => error.code === 'gateway_audience_invalid')).toBe(true);
    expect(audienceErrors.every((error) => error.stage === 'audience')).toBe(true);
    expect(timeError.code).toBe('gateway_issuer_unavailable');
    expect(timeError.stage).toBe('clock');
  }),
);

it.effect('never admits raw processing metadata or a caller-named flag through generic issuance', () =>
  Effect.gen(function* rejectRawProcessingAuthority() {
    const { configuration } = yield* makeConfiguration();
    const runReference = '70000000-0000-4000-8000-000000000001';
    const workload = yield* Schema.decodeUnknownEffect(RegisteredGatewayWorkloadSchema)({
      admissionInvocationId: runReference,
      bindingIncarnation: '70000000-0000-4000-8000-000000000002',
      claimId: 'native-claim',
      declarationKey: 'integration.symmy.symmy-source-organization-facts.read',
      entrypointKey: 'integration.symmy.api.symmy-source-organization-facts',
      jobKey: 'integration.symmy.execute-symmy-job',
      legalEntityId: principal.legalEntityId,
      legalEntityScope: 'required',
      organizationProcessingRead: { requestHash: 'a'.repeat(64) },
      originalOwnerBindingIncarnation: '70000000-0000-4000-8000-000000000003',
      originalPrincipalId: principal.principalId,
      originalWorkloadBindingIncarnation: '70000000-0000-4000-8000-000000000004',
      originalWorkloadKey: 'integration.symmy-admit',
      runReference,
      schemaVersion: '1',
      sourceAppId: 'privacy',
      sourceBuildMarker: 'privacy-build',
      sourceMode: 'worker',
      workerKey: 'integration.symmy.execute-symmy-job',
      workerModuleKey: 'integration.symmy',
      workloadKey: 'integration.symmy.source-organization-facts.read',
    });
    const input = {
      compositionRevision,
      organizationProcessingReadIssuance: true,
      principal: {
        authContextRef: `job:${workload.jobKey}:run:${runReference}`,
        authMethod: 'system' as const,
        principalId: principal.principalId,
        tenantId: principal.tenantId,
      },
      sourceValidity: { expiresAt: 1_700_000_301, issuedAt: 1_700_000_001 },
      workload,
    };
    const errors = yield* Effect.forEach([SYMMY_INGRESS_AUDIENCE, 'property-registry'], (audience) =>
      Effect.flip(issueGatewayContextAssertionWith({ ...input, audience }, dependencies(configuration))),
    );
    expect(errors[0]?.code).toBe('gateway_audience_invalid');
    expect(errors[1]?.stage).toBe('principal');
  }),
);

it.effect('reserves the Symmy audience for fresh verified Integration Principal issuance', () =>
  Effect.gen(function* requiresExactSymmyAdmission() {
    const { configuration, publicKey } = yield* makeConfiguration();
    const apiKeyPrincipal = {
      authBindingId: principal.authBindingId,
      authContextRef: 'better-auth-api-key:safe-reference',
      authMethod: 'api_key' as const,
      principalId: principal.principalId,
      tenantId: principal.tenantId,
    };
    const services = yield* issuerContext(
      dependencies(configuration, {
        loadAdmission: Effect.succeed({
          audiences: new Map([
            [SYMMY_INGRESS_AUDIENCE, 'symmy-fixture-build'],
            ['property-registry', 'property-registry-build'],
          ]),
          revision: compositionRevision,
        }),
      }),
    );
    yield* Effect.gen(function* checkSymmyAndUnchangedAudiences() {
      const generic = yield* Effect.flip(
        issueGatewayContextAssertion({
          audience: SYMMY_INGRESS_AUDIENCE,
          compositionRevision,
          principal: apiKeyPrincipal,
        }),
      );
      expect(generic.code).toBe('gateway_audience_invalid');
      const denied = yield* Effect.forEach(['human', 'service', 'system'], (principalKind) =>
        Effect.flip(
          issueSymmyGatewayContextAssertion({ compositionRevision, principal: apiKeyPrincipal, principalKind }),
        ),
      );
      expect(denied.every(({ code }) => code === 'gateway_audience_invalid')).toBe(true);
      // A staff browser session may hold the audience since fc78bb3cfe (the Integrace card's Symmy routes panel); the
      // module's own staff Read and Action decide for that person.
      const session = yield* issueSymmyGatewayContextAssertion({
        compositionRevision,
        principal: { ...apiKeyPrincipal, authMethod: 'session' },
        principalKind: 'integration',
      });
      expect(decodeJwt(session.token).aud).toBe(SYMMY_INGRESS_AUDIENCE);

      const result = yield* issueSymmyGatewayContextAssertion({
        compositionRevision,
        principal: apiKeyPrincipal,
        principalKind: 'integration',
      });
      expect(result.apiBaseUrl).toBe(
        '/shell-super-app-api/module-api/symmy-integration/symmy-fixture-build/symmy-integration-api',
      );
      yield* Effect.promise(() =>
        jwtVerify(result.token, publicKey, {
          algorithms: ['EdDSA'],
          audience: SYMMY_INGRESS_AUDIENCE,
          currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(1_700_000_001_000)),
          issuer,
        }),
      );
      const regular = yield* issueGatewayContextAssertion({
        audience: 'property-registry',
        compositionRevision,
        principal: apiKeyPrincipal,
      });
      expect(decodeJwt(regular.token).aud).toBe('property-registry');
    }).pipe(Effect.provideContext(services));
  }),
);

it.effect('rejects transport correlation or any other excess principal claim', () =>
  Effect.gen(function* testProgram11() {
    const { configuration } = yield* makeConfiguration();
    const error = yield* Effect.flip(
      issueGatewayContextAssertionWith(
        {
          audience: 'property-registry',
          compositionRevision,
          principal: { ...principal, correlationId: 'must-remain-a-header' },
        },
        dependencies(configuration),
      ),
    );
    expect(error.code).toBe('gateway_issuer_unavailable');
    expect(error.stage).toBe('principal');
  }),
);

it.effect('identifies configuration and signing failures without exposing key material', () =>
  Effect.gen(function* testProgram12() {
    const { configuration } = yield* makeConfiguration();
    const configurationError = yield* Effect.flip(
      issueGatewayContextAssertionWith(
        { audience: 'property-registry', compositionRevision, principal },
        dependencies(configuration, {
          loadConfig: parseGatewayIssuerConfig({}),
        }),
      ),
    );
    const signingError = yield* Effect.flip(
      issueGatewayContextAssertionWith(
        { audience: 'property-registry', compositionRevision, principal },
        dependencies({
          ...configuration,
          privateJwk: { ...configuration.privateJwk, d: 'invalid' },
        }),
      ),
    );

    expect(configurationError.stage).toBe('configuration');
    expect(signingError.stage).toBe('signing');
    expect(configurationError.reason).not.toContain('ONTOS_GATEWAY_PRIVATE_JWK');
    expect(signingError.reason).not.toContain(configuration.privateJwk.d);
  }),
);

it.effect('rejects missing configuration, HMAC keys, non-Ed25519 keys, and missing key IDs', () =>
  Effect.gen(function* testProgram13() {
    const invalidJwks = [
      undefined,
      {
        alg: 'HS256',
        d: 'secret',
        kid: 'hmac',
        kty: 'oct',
        use: 'sig',
        x: 'secret',
      },
      {
        alg: 'EdDSA',
        crv: 'X25519',
        d: 'private',
        kid: 'wrong-curve',
        kty: 'OKP',
        use: 'sig',
        x: 'public',
      },
      {
        alg: 'EdDSA',
        crv: 'Ed25519',
        d: 'private',
        kty: 'OKP',
        use: 'sig',
        x: 'public',
      },
    ];

    const errors = yield* Effect.all(
      invalidJwks.map((privateJwk) =>
        Effect.gen(function* testProgram14() {
          return yield* Effect.flip(
            parseGatewayIssuerConfig(
              withOptionalProperty(
                {
                  ONTOS_GATEWAY_ISSUER: issuer,
                },
                privateJwk !== undefined,
                'ONTOS_GATEWAY_PRIVATE_JWK',
                JSON.stringify(privateJwk),
                {},
              ),
            ),
          );
        }),
      ),
      { concurrency: 'unbounded' },
    );
    expect(errors.every((error) => Predicate.isTagged(error, 'GatewayIssuerConfigError'))).toBe(true);
  }),
);

it.effect('rejects stale document revisions before signing and reads admission for each issuance', () =>
  Effect.gen(function* verifyFreshReleaseAdmission() {
    const { configuration } = yield* makeConfiguration();
    let admitted = true;
    let loads = 0;
    const options = dependencies(configuration, {
      loadAdmission: Effect.sync(() => {
        loads += 1;
        return {
          audiences: admitted ? new Map([['property-registry', 'property-registry-build']]) : new Map<string, string>(),
          revision: compositionRevision,
        };
      }),
    });
    const stale = yield* Effect.flip(
      issueGatewayContextAssertionWith(
        { audience: 'property-registry', compositionRevision: 'b'.repeat(64), principal },
        options,
      ),
    );
    expect(stale.code).toBe('gateway_revision_unsupported');
    const current = yield* issueGatewayContextAssertionWith(
      { audience: 'property-registry', compositionRevision, principal },
      options,
    );
    expect(decodeJwt(current.token)['compositionRevision']).toBe(compositionRevision);
    expect(decodeJwt(current.token)['targetBuildMarker']).toBe('property-registry-build');
    admitted = false;
    const revoked = yield* Effect.flip(
      issueGatewayContextAssertionWith({ audience: 'property-registry', compositionRevision, principal }, options),
    );
    expect(revoked.code).toBe('gateway_audience_invalid');
    expect(loads).toBe(3);
  }),
);

it.effect('mints a distinct assertion for every sequential and concurrent downstream request', () =>
  Effect.gen(function* freshAssertions() {
    const { configuration } = yield* makeConfiguration();
    let minted = 0;
    const services = yield* issuerContext(
      dependencies(configuration, {
        generateJti: Effect.sync(() => {
          minted += 1;
          return `60000000-0000-4000-8000-${String(minted).padStart(12, '0')}`;
        }),
      }),
    );
    yield* Effect.gen(function* issueSequence() {
      const gateway = yield* GatewayIssuer;
      const input = { audience: 'property-registry', compositionRevision, principal };
      const first = yield* gateway.issue(input);
      const second = yield* gateway.issue(input);
      const parallel = yield* Effect.forEach([1, 2, 3, 4], () => gateway.issue(input), { concurrency: 'unbounded' });
      const issued = [first, second, ...parallel];
      expect(new Set(issued.map(({ token }) => token)).size).toBe(6);
      expect(new Set(issued.map(({ token }) => decodeJwt(token).jti)).size).toBe(6);
      expect(minted).toBe(6);
    }).pipe(Effect.provideContext(services));
  }),
);

it.effect('registers a gateway scope grant for the exact signed party-registry assertion', () =>
  Effect.gen(function* registerPartyRegistryScopeGrant() {
    const { configuration } = yield* makeConfiguration();
    const { inputs, registrar } = capturingScopeGrantRegistrar();
    const result = yield* issueGatewayContextAssertion({
      audience: 'party-registry',
      compositionRevision,
      principal,
    }).pipe(
      Effect.provideContext(
        yield* issuerContext(
          dependencies(configuration, {
            loadAdmission: Effect.succeed({
              audiences: new Map([['party-registry', 'party-registry-build']]),
              revision: compositionRevision,
            }),
          }),
          registrar,
        ),
      ),
    );
    const claims = decodeJwt(result.token);

    expect(inputs).toHaveLength(1);
    const [registered] = inputs;
    expect(registered === undefined ? undefined : Redacted.value(registered.assertion)).toBe(result.token);
    expect(registered).toEqual({
      assertion: registered?.assertion,
      audience: 'party-registry',
      expiresAtEpochSeconds: (claims.iat ?? 0) + 300,
      jti: claims.jti,
      legalEntityId: principal.legalEntityId,
      principalId: principal.principalId,
      tenantId: principal.tenantId,
    });
    expect(registered?.expiresAtEpochSeconds).toBe(result.expiresAt);
    expect(JSON.stringify(registered)).not.toContain(result.token);
  }),
);

it.effect('omits the legal entity from the scope grant when the principal has none', () =>
  Effect.gen(function* registerTenantOnlyScopeGrant() {
    const { configuration } = yield* makeConfiguration();
    const { inputs, registrar } = capturingScopeGrantRegistrar();
    const { legalEntityId: _legalEntityId, ...tenantOnlyPrincipal } = principal;
    const issued = yield* issueGatewayContextAssertion({
      audience: 'property-registry',
      compositionRevision,
      principal: tenantOnlyPrincipal,
    }).pipe(Effect.provideContext(yield* issuerContext(dependencies(configuration), registrar)));
    expect(inputs).toHaveLength(1);
    expect(inputs[0] === undefined ? undefined : Redacted.value(inputs[0].assertion)).toBe(issued.token);
    expect(Object.hasOwn(inputs[0] ?? {}, 'legalEntityId')).toBe(false);
  }),
);

it.effect('returns no token when the scope grant registration fails', () =>
  Effect.gen(function* failClosedOnScopeGrantFailure() {
    const { configuration } = yield* makeConfiguration();
    let attempts = 0;
    const error = yield* Effect.flip(
      issueGatewayContextAssertion({
        audience: 'property-registry',
        compositionRevision,
        principal,
      }).pipe(
        Effect.provideContext(
          yield* issuerContext(dependencies(configuration), {
            ...noopScopeGrantRegistrar,
            register: () =>
              Effect.suspend(() => {
                attempts += 1;
                return Effect.fail(
                  new GatewayScopeGrantUnavailableError({
                    reason: 'The gateway scope grant could not be registered',
                    sqlState: '22023',
                  }),
                );
              }),
          }),
        ),
      ),
    );

    expect(attempts).toBe(1);
    expect(error.code).toBe('gateway_issuer_unavailable');
    expect(error.stage).toBe('scope_grant');
    expect(error.reason).not.toContain('22023');
    // The refusal names the scope step, and the operator log names the database's answer, never its message.
    expect(gatewayIssuerRefusalReason(error)).toBe('scope_unavailable');
    expect(gatewayIssuerFailureClass(error)).toBe('GatewayScopeGrantUnavailableError[22023]');
    expect(JSON.stringify(error)).not.toMatch(/eyJ/u);
  }),
);

it.effect('fails the whole document batch when one entry cannot register its scope grant', () =>
  Effect.gen(function* batchFailsClosedOnScopeGrantFailure() {
    const { configuration } = yield* makeConfiguration();
    const registered: string[] = [];
    let attempts = 0;
    const services = yield* issuerContext(
      dependencies(configuration, {
        loadAdmission: Effect.succeed({
          audiences: new Map([
            ['property-registry', 'property-registry-build'],
            ['tagging', 'tagging-build'],
          ]),
          revision: compositionRevision,
        }),
      }),
      {
        ...noopScopeGrantRegistrar,
        register: (input: { readonly audience: string }) =>
          Effect.suspend(() => {
            attempts += 1;
            // The third registration of the batch cannot be written.
            if (attempts === 3) {
              return Effect.fail(
                new GatewayScopeGrantUnavailableError({
                  reason: 'The gateway scope grant could not be registered',
                }),
              );
            }
            registered.push(input.audience);
            return Effect.void;
          }),
      },
    );
    const error = yield* Effect.flip(
      GatewayIssuer.pipe(
        Effect.flatMap((gateway) =>
          gateway.issueDocument({
            audiences: [...namedTimes('property-registry', 4), 'tagging'],
            compositionRevision,
            principal,
          }),
        ),
        Effect.provideContext(services),
      ),
    );
    // No assertion of the batch is handed out, and nothing leaks the tokens that were signed before the failure.
    expect(error.code).toBe('gateway_issuer_unavailable');
    expect(error.stage).toBe('scope_grant');
    expect(JSON.stringify(error)).not.toMatch(/eyJ/u);
    expect(registered.length).toBeLessThan(5);
  }),
);

it.effect('registers one scope grant per entry of a full document batch', () =>
  Effect.gen(function* registersEveryEntry() {
    const { configuration } = yield* makeConfiguration();
    const { inputs, registrar } = capturingScopeGrantRegistrar();
    const audiences = [
      'shell-super-app',
      'party-registry',
      'property-registry',
      'catalog',
      'tagging',
      'work-tasks',
      'pricing',
      'inventory',
    ];
    let minted = 0;
    const services = yield* issuerContext(
      dependencies(configuration, {
        // A fresh id per assertion, as the production issuer mints them; the fixture default is one constant id.
        generateJti: Effect.sync(() => {
          minted += 1;
          return `7${String(minted).padStart(7, '0')}-0000-4000-8000-000000000001`;
        }),
        loadAdmission: Effect.succeed({
          audiences: new Map(audiences.map((audience) => [audience, `${audience}-build`] as const)),
          revision: compositionRevision,
        }),
      }),
      registrar,
    );
    // The ceiling of one request: eight audiences, eight assertions each.
    const entries = audiences.flatMap((audience) => namedTimes(audience, DOCUMENT_GATEWAY_ASSERTIONS_PER_AUDIENCE));
    expect(entries).toHaveLength(DOCUMENT_GATEWAY_ASSERTION_LIMIT);
    const assertions = yield* GatewayIssuer.pipe(
      Effect.flatMap((gateway) => gateway.issueDocument({ audiences: entries, compositionRevision, principal })),
      Effect.provideContext(services),
    );
    expect(assertions).toHaveLength(DOCUMENT_GATEWAY_ASSERTION_LIMIT);
    // One registration per assertion, each with that assertion's own token, and no token registered twice.
    expect(inputs).toHaveLength(DOCUMENT_GATEWAY_ASSERTION_LIMIT);
    const registeredTokens = inputs.map(({ assertion }) => Redacted.value(assertion));
    expect(new Set(registeredTokens).size).toBe(DOCUMENT_GATEWAY_ASSERTION_LIMIT);
    expect(registeredTokens.toSorted()).toEqual(assertions.map(({ token }) => token).toSorted());
    // Each assertion carries its own id, so no two entries are the same single-use token.
    expect(minted).toBe(DOCUMENT_GATEWAY_ASSERTION_LIMIT);
    for (const audience of audiences) {
      expect(inputs.filter((input) => input.audience === audience)).toHaveLength(
        DOCUMENT_GATEWAY_ASSERTIONS_PER_AUDIENCE,
      );
    }
  }),
);

it.effect('passes every issued audience to the scope grant registrar', () =>
  Effect.gen(function* registerEveryAudience() {
    const { configuration } = yield* makeConfiguration();
    const { inputs, registrar } = capturingScopeGrantRegistrar();
    const audiences = ['shell-super-app', 'party-registry', 'property-registry', 'catalog'];
    const services = yield* issuerContext(
      dependencies(configuration, {
        loadAdmission: Effect.succeed({
          audiences: new Map(audiences.map((audience) => [audience, `${audience}-build`] as const)),
          revision: compositionRevision,
        }),
      }),
      registrar,
    );
    const results = yield* Effect.all(
      audiences.map((audience) => issueGatewayContextAssertion({ audience, compositionRevision, principal })),
    ).pipe(Effect.provideContext(services));

    expect(inputs.map(({ audience }) => audience)).toEqual(audiences);
    expect(inputs.map(({ assertion }) => Redacted.value(assertion))).toEqual(results.map(({ token }) => token));
  }),
);

it.effect('retains the original proof interval while issuing a fresh destination assertion', () =>
  Effect.gen(function* retainedRelayInterval() {
    const { configuration } = yield* makeConfiguration();
    const result = yield* issueGatewayContextAssertion({
      audience: 'property-registry',
      compositionRevision,
      principal: namespacedPrincipal,
      sourceValidity: { expiresAt: 1_700_000_150, issuedAt: 1_699_999_850 },
    }).pipe(
      Effect.provideContext(
        yield* issuerContext(
          dependencies(configuration, {
            generateJti: Effect.succeed('60000000-0000-4000-8000-000000000002'),
          }),
        ),
      ),
    );
    const claims = decodeJwt(result.token);
    expect(claims.iat).toBe(1_699_999_850);
    expect(claims.exp).toBe(1_700_000_150);
    expect(result.expiresAt).toBe(1_700_000_150);
    expect(claims.jti).toBe('60000000-0000-4000-8000-000000000002');
    expect(claims['principal']).toEqual(namespacedPrincipal);
    expect(Schema.is(GatewayContextV2ClaimsSchema)(claims)).toBe(true);
  }),
);

it.effect('rejects expired, future and extended source intervals before allocating a destination identity', () =>
  Effect.gen(function* invalidRelayIntervals() {
    const { configuration } = yield* makeConfiguration();
    let allocations = 0;
    const services = yield* issuerContext(
      dependencies(configuration, {
        generateJti: Effect.sync(() => {
          allocations += 1;
          return '60000000-0000-4000-8000-000000000002';
        }),
      }),
    );
    for (const sourceValidity of [
      { expiresAt: 1_700_000_000, issuedAt: 1_699_999_700 },
      { expiresAt: 1_700_000_301, issuedAt: 1_700_000_001 },
      { expiresAt: 1_700_000_300, issuedAt: 1_699_999_850 },
    ]) {
      const error = yield* issueGatewayContextAssertion({
        audience: 'property-registry',
        compositionRevision,
        principal,
        sourceValidity,
      }).pipe(Effect.provideContext(services), Effect.flip);
      expect(error.stage).toBe('clock');
    }
    expect(allocations).toBe(0);
  }),
);

const actorFor = (principalId: string) =>
  Schema.decodeUnknownSync(GatewayActorClaimSchema)({
    appId: 'property-registry',
    buildMarker: 'property-registry-build',
    principalId,
  });
const callingModule = actorFor('60000000-0000-4000-8000-000000000009');

/** Issues one destination assertion for a subject, naming the calling module when an actor is given. */
const issueForSubject = (subject: typeof namespacedPrincipal | typeof principal, actor?: typeof callingModule) =>
  Effect.gen(function* issueForSubjectProgram() {
    const { configuration, publicKey } = yield* makeConfiguration();
    const request = { audience: 'property-registry', compositionRevision, principal: subject };
    const issued =
      actor === undefined ? issueGatewayContextAssertion(request) : issueGatewayContextAssertion({ ...request, actor });
    const exit = yield* Effect.exit(
      issued.pipe(Effect.provideContext(yield* issuerContext(dependencies(configuration)))),
    );
    return { exit, publicKey };
  });

it.effect('signs version 3 with the calling module as act when an actor is given', () =>
  Effect.gen(function* signsActorAssertion() {
    const { exit, publicKey } = yield* issueForSubject(namespacedPrincipal, callingModule);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) {
      return;
    }
    const verified = yield* Effect.promise(() =>
      jwtVerify(exit.value.token, publicKey, {
        algorithms: ['EdDSA'],
        audience: 'property-registry',
        currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(1_700_000_001_000)),
        issuer,
      }),
    );
    expect(verified.payload['ver']).toBe(3);
    expect(verified.payload['act']).toEqual(callingModule);
    expect(verified.payload.sub).toBe(namespacedPrincipal.principalId);
  }),
);

it.effect('refuses an actor that is the subject, so a version 3 assertion always names two parties', () =>
  Effect.gen(function* refusesActorSubject() {
    const { exit } = yield* issueForSubject(namespacedPrincipal, actorFor(namespacedPrincipal.principalId));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.squash(exit.cause);
      expect(Schema.is(GatewayIssuerError)(failure)).toBe(true);
      if (Schema.is(GatewayIssuerError)(failure)) {
        expect(failure.stage).toBe('principal');
      }
    }
  }),
);

it.effect('refuses an actor for a subject without an authentication namespace', () =>
  Effect.gen(function* refusesUnnamespacedSubject() {
    const { exit } = yield* issueForSubject(principal, callingModule);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.squash(exit.cause);
      expect(Schema.is(GatewayIssuerError)(failure)).toBe(true);
      if (Schema.is(GatewayIssuerError)(failure)) {
        expect(failure.stage).toBe('principal');
      }
    }
  }),
);

it.effect('signs an exact route scope only through its private issuance wrapper', () =>
  Effect.gen(function* signedRouteScope() {
    const { configuration, publicKey } = yield* makeConfiguration();
    const apiKeyPrincipal = {
      authBindingId: principal.authBindingId,
      authContextRef: 'better-auth-api-key:route-native-key',
      authenticationNamespaceId: 'test.integration.better-auth.v1',
      authMethod: 'api_key' as const,
      legalEntityId: principal.legalEntityId,
      principalId: principal.principalId,
      tenantId: principal.tenantId,
    };
    const routeScope = {
      legalEntityId: principal.legalEntityId,
      operations: [{ entrypointKey: 'party.registry.api.definition', schemaVersion: '1' }],
      principalId: principal.principalId,
      routeId: '70000000-0000-4000-8000-000000000001',
      routeKey: 'adminCustomers',
      routeRevision: 'route-1',
      sourceRouteId: '80000000-0000-4000-8000-000000000001',
      sourceRouteRevision: 'source-1',
      tenantId: principal.tenantId,
    };
    const input = { audience: 'property-registry', compositionRevision, principal: apiKeyPrincipal, routeScope };
    const services = yield* issuerContext(dependencies(configuration));
    const result = yield* Effect.gen(function* enforcePrivateRouteSeal() {
      const gateway = yield* GatewayIssuer;
      const genericFailure = yield* Effect.flip(gateway.issue(input));
      expect(genericFailure.stage).toBe('principal');
      const wrongTenant = yield* Effect.flip(
        issueRouteScopedGatewayContextAssertion({
          ...input,
          routeScope: { ...routeScope, tenantId: '90000000-0000-4000-8000-000000000001' },
        }),
      );
      expect(wrongTenant.stage).toBe('principal');
      const wrongCompany = yield* Effect.flip(
        issueRouteScopedGatewayContextAssertion({
          ...input,
          routeScope: { ...routeScope, legalEntityId: '90000000-0000-4000-8000-000000000001' },
        }),
      );
      expect(wrongCompany.stage).toBe('principal');
      return yield* issueRouteScopedGatewayContextAssertion(input);
    }).pipe(Effect.provideContext(services));
    const verified = yield* Effect.promise(() =>
      jwtVerify(result.token, publicKey, {
        algorithms: ['EdDSA'],
        audience: 'property-registry',
        currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(1_700_000_001_000)),
        issuer,
      }),
    );
    expect(verified.payload['routeScope']).toEqual(routeScope);
    expect(verified.payload['ver']).toBe(EXTERNAL_GATEWAY_ASSERTION_VERSION);
  }),
);

const storefrontPrincipal = {
  authBindingId: principal.authBindingId,
  authContextRef: 'better-auth-api-key:storefront-key',
  authenticationNamespaceId: 'ontos.staff.better-auth.v1',
  authMethod: 'api_key' as const,
  legalEntityId: principal.legalEntityId,
  principalId: principal.principalId,
  tenantId: principal.tenantId,
  trustedStorefrontId: 'storefront-a',
  trustedStorefrontResourceId: '80000000-0000-4000-8000-000000000001',
};

const storefrontIssuerContext = (configuration: GatewayIssuerConfigValue) =>
  issuerContext(
    dependencies(configuration, {
      loadAdmission: Effect.succeed({
        audiences: new Map([['commerce-storefront-api', 'edge-build']]),
        revision: compositionRevision,
      }),
    }),
  );

it.effect('refuses the storefront edge audience on every issuance path except the token endpoint', () =>
  Effect.gen(function* refusesEdgeAudience() {
    const { configuration } = yield* makeConfiguration();
    const request = { audience: 'commerce-storefront-api', compositionRevision, principal: storefrontPrincipal };
    const delegatedActor = yield* Schema.decodeUnknownEffect(GatewayActorClaimSchema)({
      appId: 'commerce-storefront-api',
      buildMarker: 'edge-build',
      principalId: '40000000-0000-4000-8000-000000000009',
    });
    const attempts = [
      issueGatewayContextAssertion(request),
      issueGatewayContextAssertion({ ...request, principal }),
      issueGatewayContextAssertion({
        ...request,
        actor: delegatedActor,
        sourceValidity: { expiresAt: 1_700_000_150, issuedAt: 1_699_999_850 },
      }),
    ];
    const services = yield* storefrontIssuerContext(configuration);
    for (const attempt of attempts) {
      const failure = yield* attempt.pipe(Effect.flip, Effect.provideContext(services));
      expect(failure.code).toBe('gateway_audience_invalid');
    }
  }),
);

it.effect('issues the storefront access token only for a complete API-key storefront identity', () =>
  Effect.gen(function* issuesAccessToken() {
    const { configuration } = yield* makeConfiguration();
    const issued = yield* issueStorefrontAccessTokenAssertion({
      compositionRevision,
      principal: storefrontPrincipal,
    }).pipe(Effect.provideContext(yield* storefrontIssuerContext(configuration)));
    const claims = yield* Schema.decodeUnknownEffect(GatewayContextV2ClaimsSchema)(decodeJwt(issued.token));
    expect(claims.aud).toBe('commerce-storefront-api');
    expect(claims.tokenUse).toBe(STOREFRONT_ACCESS_TOKEN_USE);
    expect(claims.principal).toEqual(storefrontPrincipal);
    expect(claims.exp - claims.iat).toBe(300);
    expect(claims.targetBuildMarker).toBe('edge-build');

    const {
      legalEntityId: _company,
      trustedStorefrontId: _storefront,
      trustedStorefrontResourceId: _registration,
      ...tenantOnly
    } = storefrontPrincipal;
    const { trustedStorefrontResourceId: _unregistered, ...withoutRegistration } = storefrontPrincipal;
    for (const incomplete of [
      tenantOnly,
      withoutRegistration,
      { ...storefrontPrincipal, authMethod: 'session' as const },
      { ...tenantOnly, legalEntityId: storefrontPrincipal.legalEntityId },
    ]) {
      const outcome = yield* issueStorefrontAccessTokenAssertion({ compositionRevision, principal: incomplete }).pipe(
        Effect.exit,
        Effect.provideContext(yield* storefrontIssuerContext(configuration)),
      );
      expect(Exit.isFailure(outcome)).toBe(true);
    }

    // An ordinary assertion never carries the claim.
    const ordinary = yield* issueGatewayContextAssertion({
      audience: 'property-registry',
      compositionRevision,
      principal: storefrontPrincipal,
    }).pipe(Effect.provideContext(yield* issuerContext(dependencies(configuration))));
    expect(decodeJwt(ordinary.token)).not.toHaveProperty('tokenUse');
  }),
);

it.effect('restricts a customer assertion to the invitation acceptance, which only that route accepts', () =>
  Effect.gen(function* operationRestricted() {
    // ADR-0034 amendment of 8 December 2026: a signed-in Commerce portal customer with no portal role in the company yet.
    const { configuration } = yield* makeConfiguration();
    const contracts = [
      makeModuleContractFixture({ appId: 'commerce-customer-context', moduleId: 'commerce.customer-context' }),
    ];
    const snapshot = yield* makeCompositionSnapshot(contracts);
    const { revision } = snapshot.composition;
    const customer = {
      authBindingId: '10000000-0000-4000-8000-000000000002',
      authContextRef: 'commerce-session:safe-reference',
      authenticationNamespaceId: 'ontos.commerce.portal.better-auth.v1',
      authMethod: 'session' as const,
      legalEntityId: '30000000-0000-4000-8000-000000000001',
      principalId: '40000000-0000-4000-8000-000000000002',
      tenantId: '50000000-0000-4000-8000-000000000001',
      trustedStorefrontId: 'shop-b2b',
    };
    const services = yield* issuerContext(
      dependencies(configuration, {
        loadAdmission: Effect.succeed({
          audiences: new Map([
            ['commerce-customer-context', 'commerce-customer-context-build'],
            ['property-registry', 'property-registry-build'],
          ]),
          revision,
        }),
      }),
    );
    const operation = INVITATION_ACCEPTANCE_GATEWAY_OPERATION;
    const issued = yield* issueOperationRestrictedGatewayContextAssertion({
      audience: 'commerce-customer-context',
      compositionRevision: revision,
      operation,
      principal: customer,
    }).pipe(Effect.provideContext(services));
    const claims = yield* Schema.decodeUnknownEffect(GatewayContextV2ClaimsSchema)(decodeJwt(issued.token));
    expect(claims.operation).toBe(operation);
    expect(claims.principal).toEqual(customer);

    // Only the operation's own audience, and only a customer session of one company and Storefront, is restricted.
    const { trustedStorefrontId: _storefront, ...withoutStorefront } = customer;
    for (const [audience, candidate] of [
      ['property-registry', customer],
      ['commerce-customer-context', withoutStorefront],
      [
        'commerce-customer-context',
        {
          ...customer,
          authMethod: 'support_impersonation' as const,
          impersonatedByPrincipalId: '20000000-0000-4000-8000-000000000001',
        },
      ],
    ] as const) {
      const refused = yield* issueOperationRestrictedGatewayContextAssertion({
        audience,
        compositionRevision: revision,
        operation,
        principal: candidate,
      }).pipe(Effect.exit, Effect.provideContext(services));
      expect(Exit.isFailure(refused)).toBe(true);
    }
    // An ordinary issuance cannot set the claim.
    const smuggled = yield* issueGatewayContextAssertion({
      audience: 'commerce-customer-context',
      compositionRevision: revision,
      operation,
      principal: customer,
    }).pipe(Effect.exit, Effect.provideContext(services));
    expect(Exit.isFailure(smuggled)).toBe(true);
    const ordinary = yield* issueGatewayContextAssertion({
      audience: 'commerce-customer-context',
      compositionRevision: revision,
      principal: customer,
    }).pipe(Effect.provideContext(services));
    expect(decodeJwt(ordinary.token)).not.toHaveProperty('operation');

    const receiverLayer = makeGatewayPrincipalVerifierLayer(
      ConfigProvider.fromUnknown({
        ONTOS_GATEWAY_ISSUER: issuer,
        ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({
          keys: [
            {
              alg: configuration.privateJwk.alg,
              crv: configuration.privateJwk.crv,
              kid: configuration.privateJwk.kid,
              kty: configuration.privateJwk.kty,
              use: configuration.privateJwk.use,
              x: configuration.privateJwk.x,
            },
          ],
        }),
      }),
    );
    const receiver = bindGatewayPrincipalVerifier('commerce-customer-context', {
      appId: 'commerce-customer-context',
      buildMarker: 'commerce-customer-context-build',
    });
    const now = { databaseTimeSeconds: Effect.succeed(1_700_000_001) };
    const bearer = Redacted.make(`Bearer ${issued.token}`);
    const redemption: GatewayAssertionRedemption = { consume: () => Effect.void };
    const composition = makeActiveApplicationCompositionLayer(makeCompositionSnapshot(contracts));
    const verification = yield* Layer.build(Layer.merge(receiverLayer, composition));
    // Every route that names no operation refuses it, before it is trusted or redeemed.
    const refusals = [
      yield* receiver.verify(bearer, now).pipe(Effect.flip, Effect.provideContext(verification)),
      yield* receiver.verifyAssertionClaims(bearer, now).pipe(Effect.flip, Effect.provideContext(verification)),
      yield* receiver.verifyAndRedeem(bearer, { redemption }).pipe(Effect.flip, Effect.provideContext(verification)),
    ];
    for (const failure of refusals) {
      expect(Schema.is(ActionPrincipalScopeErrorSchema)(failure)).toBe(true);
    }
    // The acceptance route accepts it, and an ordinary assertion as before.
    const accepted = yield* receiver
      .verifyAndRedeem(bearer, { acceptsOperation: operation, redemption })
      .pipe(Effect.provideContext(verification));
    expect(accepted).toEqual(customer);
    const ordinaryAccepted = yield* receiver
      .verify(Redacted.make(`Bearer ${ordinary.token}`), { ...now, acceptsOperation: operation })
      .pipe(Effect.provideContext(verification));
    expect(ordinaryAccepted).toEqual(customer);
  }),
);

it.effect('issues and accepts on the database clock between two containers whose own clocks disagree', () =>
  Effect.gen(function* twoContainers() {
    const { configuration } = yield* makeConfiguration();
    const release = makeCompositionSnapshot([
      makeModuleContractFixture({ appId: 'property-registry', moduleId: 'property.registry' }),
    ]);
    const { revision } = (yield* release).composition;
    let databaseMillis = 1_700_000_000_000;
    const databaseSeconds = Effect.sync(() => Math.floor(databaseMillis / 1000));
    const receiver = bindGatewayPrincipalVerifier('property-registry', {
      appId: 'property-registry',
      buildMarker: 'property-registry-build',
    });
    const { d: _private, ...publicJwk } = configuration.privateJwk;
    const receiverServices = yield* Layer.build(
      makeGatewayPrincipalVerifierLayer(
        ConfigProvider.fromUnknown({
          ONTOS_GATEWAY_ISSUER: issuer,
          ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({ keys: [publicJwk] }),
        }),
      ),
    );
    const redeemed = new Set<string>();
    // The receiver's ledger, a table of the same database: one use, judged on that database's clock.
    const redemption: GatewayAssertionRedemption = {
      consume: ({ expiresAtEpochSeconds, issuedAtEpochSeconds = 0, jti }) =>
        databaseSeconds.pipe(
          Effect.flatMap((now) =>
            !redeemed.has(jti) && assertionTimeHolds({ expiresAtEpochSeconds, issuedAtEpochSeconds }, now)
              ? Effect.sync(() => redeemed.add(jti))
              : Effect.fail(new GatewayAssertionReplayError({ reason: 'not usable' })),
          ),
        ),
    };
    let issuedCount = 0;
    const services = yield* issuerContext(
      dependencies(configuration, {
        currentTimeSeconds: databaseSeconds,
        generateJti: Effect.sync(() => {
          issuedCount += 1;
          return `60000000-0000-4000-8000-${issuedCount.toString().padStart(12, '0')}`;
        }),
        loadAdmission: Effect.succeed({
          audiences: new Map([['property-registry', 'property-registry-build']]),
          revision,
        }),
      }),
    );
    const issueOn = (processMillis: number) =>
      TestClock.setTime(processMillis).pipe(
        Effect.andThen(
          issueGatewayContextAssertion({
            audience: 'property-registry',
            compositionRevision: revision,
            principal: namespacedPrincipal,
          }),
        ),
        Effect.provideContext(services),
      );
    const redeemOn = (processMillis: number, token: string) =>
      TestClock.setTime(processMillis).pipe(
        Effect.andThen(Layer.build(makeActiveApplicationCompositionLayer(release))),
        Effect.flatMap((composition) =>
          receiver
            .verifyAndRedeem(Redacted.make(`Bearer ${token}`), { redemption })
            .pipe(Effect.provideContext(composition)),
        ),
        Effect.provideContext(receiverServices),
        Effect.exit,
        Effect.map(Exit.isSuccess),
      );
    for (const skew of [-300_000, -20, 20, 300_000]) {
      const { token } = yield* issueOn(databaseMillis + skew);
      expect(decodeJwt(token)).toMatchObject({ exp: databaseMillis / 1000 + 300, iat: databaseMillis / 1000 });
      // The other container is off by as much the other way.
      expect(yield* redeemOn(databaseMillis - skew, token)).toBe(true);
      expect(yield* redeemOn(databaseMillis - skew, token)).toBe(false);
      const { token: ended } = yield* issueOn(databaseMillis + skew);
      databaseMillis += 330_000;
      // Neither container's clock makes an ended assertion usable.
      expect(yield* redeemOn(databaseMillis - 330_000, ended)).toBe(false);
    }
  }),
);

it.live(
  'signs, and verifies what a module presents, when the process is busy for longer than five seconds meanwhile',
  () =>
    Effect.scoped(
      Effect.gen(function* busyShell() {
        const { configuration } = yield* makeConfiguration();
        const issue = issueGatewayContextAssertion({
          audience: 'property-registry',
          compositionRevision,
          principal: namespacedPrincipal,
        });
        const services = yield* issuerContext(dependencies(configuration));
        const verification = yield* Layer.build(makeGatewayDelegationVerificationLayer(Effect.succeed(configuration)));
        const { token } = yield* issue.pipe(Effect.provideContext(services));
        const binding = yield* Schema.decodeEffect(GatewayModuleBindingSchema)({
          compositionRevision,
          providerKeyId: 'busy-shell-key',
          sourceAppId: 'property-registry',
          sourceBuildMarker: 'property-registry-build',
        });
        const present = (assertion: string) =>
          verifyModuleSourceAssertion({
            assertion: Redacted.make(assertion),
            binding,
            currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(1_700_000_001_000)),
            now: 1_700_000_001,
            requestedCompositionRevision: compositionRevision,
          }).pipe(Effect.provideContext(verification));
        yield* present(token);
        const [header, payload, signature = ''] = token.split('.');
        const forged = `${header}.${payload}.${signature.startsWith('a') ? 'b' : 'a'}${signature.slice(1)}`;
        const [signed, source, refused] = yield* Effect.all(
          [issue.pipe(Effect.provideContext(services)), present(token), Effect.flip(present(forged))],
          { concurrency: 3 },
        ).pipe(whileProcessIsBusy({ count: 3, kinds: ['sign', 'verify'], millis: 5500 }));
        expect(signed.token).toBe(token);
        expect(source.principal).toEqual(namespacedPrincipal);
        expect(Schema.is(GatewayDelegationError)(refused) ? refused.reason : undefined).toBe(
          'subject_assertion_unverified',
        );
      }),
    ),
  { timeout: 30_000 },
);

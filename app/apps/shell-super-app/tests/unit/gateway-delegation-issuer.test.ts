import type { GatewayContextV2ClaimsSchema, GatewayTrustedPrincipalContextSchema } from '@app/shared-contracts';
import { GatewayDelegatedContextRequestSchema } from '@app/shared-contracts';
import {
  GatewayScopeGrantUnavailableError,
  OperationContextDenied,
  OperationContextUnavailable,
  PrincipalResolver,
  PrincipalBindingMissingError,
  PrincipalResolverUnavailableError,
  TenantModuleStateReadUnavailableError,
  TenantModuleStateService,
  TenantModuleStateRecordSchema,
} from '@app/core-runtime';
import type { GatewayScopeGrantRegistrar, ResolvedPrincipalIdentity } from '@app/core-runtime';
import { OperationalScopeResolver } from '@app/core-runtime/operations/context';
import { AccessDecisionGate } from '@app/core-runtime/access/enforcement';
import { readVerifiedGatewayActor } from '@app/core-runtime/auth/system-principal-context-provenance';
import type { TrustedPrincipalContext } from '@app/core-runtime/actions/principal-context';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { CoreDatabase, testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { makeEffectDrizzleAuthAdapter } from '@app/better-auth-effect-drizzle/server';
import { PgClient } from '@effect/sql-pg';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Cause, ConfigProvider, DateTime, Effect, Exit, Layer, Predicate, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { Reactivity } from 'effect/reactivity';
import { SqlClient } from 'effect/sql';
import { expect, it } from 'effect-rstest';
import { SignJWT, exportJWK, generateKeyPair, jwtVerify } from 'jose';
import { AuthDatabase } from '../../api/auth/db/client.ts';
import { authDatabaseSchema, authRelations } from '../../api/auth/db/schema.ts';
import { GatewayIssuerError, makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { parseGatewayIssuerConfig } from '../../api/auth/gateway-issuer-config.ts';
import {
  GatewayDelegationError,
  delegationForbidden,
  delegationUnavailable,
} from '../../api/auth/gateway-delegation-errors.ts';
import { issueDelegatedGatewayContextAssertion } from '../../api/auth/gateway-delegation-issuer.ts';
import { GatewayDelegationVerificationLive } from '../../api/auth/gateway-delegation-verification.ts';
import { GatewayDelegationExchangeLedger } from '../../api/auth/gateway-delegation-exchanges.service.ts';
import { GatewayDelegationExchangeReplay } from '../../api/auth/gateway-delegation-exchange-replay.ts';
import { GatewayDelegationExchangeUnavailable } from '../../api/auth/gateway-delegation-exchange-unavailable.ts';
import { GatewayOriginatorEvidence } from '../../api/auth/gateway-originator-evidence.ts';
import {
  ShellInstalledModuleCatalog,
  InstalledModuleCatalogUnavailableError,
  makeInstalledModuleCatalogLoader,
} from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { capturingScopeGrantRegistrar, scopeGrantRegistrarLayer } from '../support/gateway-issuer-layer.ts';
import { makePrincipalResolverDouble } from '../support/identity-service-doubles.ts';
import {
  controlledAuthConnection,
  controlledPgClient,
  delegationUnitIdentity,
  delegationUnitNow,
  delegationUnitPrincipal,
} from '../support/gateway-delegation-test.ts';
import type { DelegationUnitRows } from '../support/gateway-delegation-test.ts';

const issuer = 'https://delegation-unit.example.test';
const subjectInvocationId = '70000000-0000-4000-8000-000000000001';
const sourceKeyId = 'source-workload-key';
const callerIdentity: ResolvedPrincipalIdentity = {
  authBindingId: '10000000-0000-4000-8000-000000000003',
  displayName: 'Catalog module credential',
  principalId: '60000000-0000-4000-8000-000000000001',
  principalKind: 'service',
  tenantId: delegationUnitPrincipal.tenantId,
};

interface DelegationCase {
  readonly authRows?: DelegationUnitRows;
  readonly authUnavailable?: boolean;
  /** The signer's configured private key is well formed but cannot be imported. */
  readonly badSigningKey?: boolean;
  readonly bindingRevision?: string;
  readonly callerKind?: 'human' | 'service';
  readonly catalogRevision?: string;
  readonly catalogUnavailable?: boolean;
  readonly contextFailure?: 'denied' | 'unavailable';
  readonly header?: Partial<Parameters<SignJWT['setProtectedHeader']>[0]>;
  /**
   * What the source module's reviewed manifest declares about the Core operation the Shell hosts for it: the
   * requester relayed (`person`) or nothing. A registered caller on it is not a valid manifest at all.
   */
  readonly hostedRequirement?: 'person' | 'none';
  /** An exchange ledger that outlives one case: the same exchange tried again after an earlier attempt. */
  readonly ledger?: typeof GatewayDelegationExchangeLedger.Service;
  readonly ledgerFailure?: 'replay' | 'unavailable';
  readonly legalEntityScope?: 'subject' | 'tenant';
  readonly malformed?: boolean;
  readonly missingDeployment?: 'catalog' | 'party-registry';
  readonly moduleState?: 'suspended' | 'quarantined' | 'missing' | 'unavailable';
  readonly originalBindingRevoked?: boolean;
  /**
   * `tenant` is a workload requester of work started in the tenant context — the Storefront client — and
   * `person-tenant` a person whose invocation ran there: neither invocation recorded a company.
   */
  readonly originator?: 'ok' | 'denied' | 'unavailable' | 'caller' | 'tenant' | 'person-tenant';
  /** The company an Originator delegation names for that work. */
  readonly originatorLegalEntityId?: string;
  readonly principal?: Partial<typeof GatewayTrustedPrincipalContextSchema.Type>;
  readonly providerKeyId?: string;
  /** The scope grant registration after signing fails. */
  readonly registrarFailure?: boolean;
  /** Which identity lookup the Principal resolver cannot answer. */
  readonly resolverOutage?: 'caller' | 'subject';
  /** Seconds the signer's clock is ahead of the delegation's: a window the signer refuses before signing. */
  readonly signerClockSkew?: number;
  readonly signerUnavailable?: boolean;
  readonly source?: Omit<Partial<typeof GatewayContextV2ClaimsSchema.Encoded>, 'ver'> & {
    readonly act?: unknown;
    readonly ver?: 1 | 2 | 3;
  };
  readonly tamper?: boolean;
  readonly target?: Partial<typeof GatewayDelegatedContextRequestSchema.Encoded>;
  readonly verificationUnavailable?: boolean;
  readonly withoutCoreMedia?: boolean;
  readonly wrongKey?: boolean;
}

/** The recorded requester of asynchronous work, or the refusal the invocation's evidence would give. */
const originatorEvidenceDouble = (decision: NonNullable<DelegationCase['originator']>) => ({
  load: () => {
    if (decision === 'denied') {
      return Effect.fail(delegationForbidden());
    }
    if (decision === 'unavailable') {
      return Effect.fail(delegationUnavailable());
    }
    if (decision === 'caller') {
      return Effect.succeed({
        principal: { ...delegationUnitPrincipal, principalId: callerIdentity.principalId },
        workload: false,
      });
    }
    if (decision === 'tenant' || decision === 'person-tenant') {
      const { legalEntityId: _legalEntityId, ...tenantOnly } = delegationUnitPrincipal;
      return Effect.succeed({ principal: tenantOnly, workload: decision === 'tenant' });
    }
    return Effect.succeed({ principal: delegationUnitPrincipal, workload: false });
  },
  loadPrivacyDispatchHuman: () => Effect.fail(delegationForbidden()),
});

/** What the scope resolver was asked: the principal it resolved, its company rule and its calling module. */
interface ResolvedScopeRequest {
  readonly actorAppId: string | undefined;
  readonly legalEntityScope: string;
  readonly principal: TrustedPrincipalContext;
}

/** The Current scope resolver, admitting the request unless the case controls a denial or an outage. */
const scopeResolverDouble = (failure: DelegationCase['contextFailure'], requests: ResolvedScopeRequest[]) => ({
  resolve: (request: {
    readonly correlationId: string;
    readonly legalEntityScope: string;
    readonly principal: TrustedPrincipalContext;
  }) => {
    requests.push({
      actorAppId: readVerifiedGatewayActor(request.principal)?.appId,
      legalEntityScope: request.legalEntityScope,
      principal: request.principal,
    });
    if (failure === 'unavailable') {
      return Effect.fail(
        new OperationContextUnavailable({
          code: 'operation_context_unavailable',
          reason: 'Controlled unavailable Current context',
        }),
      );
    }
    if (failure === 'denied') {
      return Effect.fail(
        new OperationContextDenied({
          code: 'operation_context_denied',
          reason: 'Controlled denied Current context',
        }),
      );
    }
    return Effect.succeed({ ...request.principal, correlationId: request.correlationId });
  },
});

/** The module states a case's tenant holds: active unless the case names a missing or unavailable state. */
const moduleStatesFor = (
  modules: readonly { readonly moduleId: string }[],
  moduleState: DelegationCase['moduleState'],
) =>
  modules.map((module) =>
    Schema.decodeUnknownSync(TenantModuleStateRecordSchema)({
      moduleKey: module.moduleId,
      state: moduleState === 'missing' || moduleState === 'unavailable' ? 'active' : (moduleState ?? 'active'),
    }),
  );

/** The subject of a case: the requester's own live assertion, or the recorded requester of asynchronous work. */
const subjectFor = (token: string, input: DelegationCase) => {
  if (input.originator === undefined) {
    return { _tag: 'Assertion', sourceAssertion: token };
  }
  const originator = {
    _tag: 'Originator',
    actionInvocationId: subjectInvocationId,
    tenantId: delegationUnitPrincipal.tenantId,
  };
  return input.originatorLegalEntityId === undefined
    ? originator
    : { ...originator, legalEntityId: input.originatorLegalEntityId };
};

/** The modules the tenant has installed: the composition's, and `core.media` which hosts the Shell's operation. */
const installedModulesOf = (
  modules: readonly { readonly moduleId: string }[],
  input: Pick<DelegationCase, 'withoutCoreMedia'>,
) => (input.withoutCoreMedia === true ? modules : [...modules, { moduleId: 'core.media' }]);

/** The Catalog contract, declaring a relayed requirement on the Core operation the Shell hosts when the case asks. */
const catalogContractFor = (hosted: DelegationCase['hostedRequirement']) => {
  const catalog = makeModuleContractFixture({ appId: 'catalog', moduleId: 'commerce.catalog' });
  if (hosted !== 'person') {
    return catalog;
  }
  return {
    ...catalog,
    manifest: {
      ...catalog.manifest,
      requirements: {
        coreCapabilities: [],
        intrinsic: [],
        operations: [
          {
            callers: [{ kind: 'person', legalEntityScope: 'subject' }],
            condition: 'commerce.catalog.condition.core-media-current',
            entrypointKey: 'commerce.catalog.api.catalog-document-current',
            evidence: ['core.media.asset'],
            key: 'commerce.catalog.requirement.core-media-current',
            provider: { entrypointKey: 'core.media.api.asset-current', moduleId: 'core.media', schemaVersion: '1' },
          },
        ],
        schemaVersion: '1',
      },
    },
  };
};

/** What a case's exchange ledger was asked and what it claimed. */
interface LedgerCounts {
  attempts: number;
  claims: number;
  readonly sourceKeys: string[];
}

/** The case's exchange ledger: a shared one, a scripted refusal, or one that claims every exchange. */
const controlledLedger = (
  input: DelegationCase,
  counts: LedgerCounts,
): typeof GatewayDelegationExchangeLedger.Service => ({
  reserve: (reservation) => {
    counts.attempts += 1;
    const claim = Effect.sync(() => {
      counts.claims += 1;
      counts.sourceKeys.push(reservation.sourceJti);
    });
    if (input.ledger !== undefined) {
      return input.ledger.reserve(reservation).pipe(Effect.andThen(claim));
    }
    if (input.ledgerFailure === 'replay') {
      return Effect.fail(new GatewayDelegationExchangeReplay({ reason: 'Controlled replay' }));
    }
    if (input.ledgerFailure === 'unavailable') {
      return Effect.fail(
        new GatewayDelegationExchangeUnavailable({
          cause: 'Controlled connection failure',
          reason: 'Controlled unavailable ledger',
        }),
      );
    }
    return claim;
  },
});

/** A scope grant registrar that cannot register: the token signed before it must never leave the issuer. */
const failingRegistrar: GatewayScopeGrantRegistrar['Service'] = {
  register: () =>
    Effect.fail(new GatewayScopeGrantUnavailableError({ reason: 'Controlled grant registration outage' })),
};

/** The case's scope grant registrar: the capturing one, or one that cannot register. */
const registrarFor = (input: DelegationCase, capturing: GatewayScopeGrantRegistrar['Service']) =>
  input.registrarFailure === true ? failingRegistrar : capturing;

/** The private scalar of the signer's key: the generated one, or one too short to import. */
const signingKeyD = (input: DelegationCase, generated: string | undefined) =>
  input.badSigningKey === true ? 'AAAA' : generated;

/** Controlled authority collaborators are unit fixtures; native tests establish actual Current admission. */
const delegationCase = Effect.fn('DelegationIssuerTest.case')(function* delegationCase(input: DelegationCase = {}) {
  yield* TestClock.setTime(delegationUnitNow * 1000);
  const snapshot = yield* makeCompositionSnapshot([
    catalogContractFor(input.hostedRequirement),
    makeModuleContractFixture({ appId: 'party-registry', moduleId: 'party.registry' }),
  ]);
  const { revision } = snapshot.composition;
  const { privateKey, publicKey } = yield* Effect.promise(() =>
    generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true }),
  );
  const privateJwk = yield* Effect.promise(() => exportJWK(privateKey));
  const publicJwk = yield* Effect.promise(() => exportJWK(publicKey));
  const publicJwks = JSON.stringify({ keys: [{ ...publicJwk, alg: 'EdDSA', kid: 'delegation-unit', use: 'sig' }] });
  const source = {
    aud: 'catalog',
    compositionRevision: revision,
    exp: delegationUnitNow + 280,
    iat: delegationUnitNow - 20,
    iss: issuer,
    jti: '80000000-0000-4000-8000-000000000001',
    principal: { ...delegationUnitPrincipal, ...input.principal },
    sub: input.principal?.principalId ?? delegationUnitPrincipal.principalId,
    targetBuildMarker: 'catalog-build',
    ver: 2,
    ...input.source,
  };
  const signingKey =
    input.wrongKey === true ? (yield* Effect.promise(() => generateKeyPair('EdDSA'))).privateKey : privateKey;
  let token = yield* Effect.promise(() =>
    new SignJWT(source)
      .setProtectedHeader({ alg: 'EdDSA', kid: 'delegation-unit', typ: 'JWT', ...input.header })
      .sign(signingKey),
  );
  if (input.tamper === true) {
    const parts = token.split('.');
    token = `${parts[0]}.${parts[1]}.${parts[2]?.startsWith('a') === true ? 'b' : 'a'}${parts[2]?.slice(1)}`;
  }
  if (input.malformed === true) {
    token = 'not-a-jwt';
  }
  const subject = subjectFor(token, input);
  const requestBase = {
    audience: 'party-registry',
    compositionRevision: revision,
    exchangeId: '90000000-0000-4000-8000-000000000001',
    legalEntityScope: input.legalEntityScope ?? 'subject',
    subject,
    ...input.target,
  };
  const payload = yield* Schema.decodeUnknownEffect(GatewayDelegatedContextRequestSchema)(requestBase);
  const controlled = controlledAuthConnection(input.authRows ?? [[[true, null]]], input.authUnavailable === true);
  const sql = yield* SqlClient.make({
    acquirer: Effect.succeed(controlled.connection),
    compiler: PgClient.makeCompiler(),
    driver: 'controlled-delegation-unit',
    spanAttributes: [],
  }).pipe(Effect.provide(Reactivity.layer));
  const executor = yield* makeWithDefaults({ relations: authRelations }).pipe(
    Effect.provideService(PgClient.PgClient, controlledPgClient(sql)),
  );
  const adapter = yield* makeEffectDrizzleAuthAdapter(executor, authDatabaseSchema);
  let coreQueries = 0;
  // These fixtures exercise live Assertion/Originator delegation. Registered-workload evidence
  // must never be consulted or synthesized for either legacy mode.
  const coreDatabase = Layer.effect(
    CoreDatabase,
    testCoreDatabase.pipe(Effect.map((coreExecutor) => ({ executor: coreExecutor }))),
  ).pipe(
    Layer.provide(
      scriptedPgClientLayer(
        Effect.succeed(
          testSqlConnection(() => {
            coreQueries += 1;
            return Effect.die('Assertion/Originator delegation unexpectedly queried registered-workload evidence');
          }),
        ),
      ).pipe(Layer.provide(Reactivity.layer)),
    ),
  );
  let catalogLoads = 0;
  let signerAdmissionLoads = 0;
  const ledger: LedgerCounts = { attempts: 0, claims: 0, sourceKeys: [] };
  let signingAttempts = 0;
  const resolvedScopes: ResolvedScopeRequest[] = [];
  const registrar = capturingScopeGrantRegistrar();
  const installed = yield* makeInstalledModuleCatalogLoader(Effect.succeed(snapshot));
  const selectedCatalog = {
    ...installed,
    composition: { ...installed.composition, revision: input.catalogRevision ?? revision },
    contracts: installed.contracts.filter((contract) => contract.deployment.appId !== input.missingDeployment),
  };
  const configuration = yield* parseGatewayIssuerConfig({
    ONTOS_GATEWAY_ISSUER: issuer,
    ONTOS_GATEWAY_PRIVATE_JWK: JSON.stringify({
      ...privateJwk,
      alg: 'EdDSA',
      // A well-formed key the signer cannot import when the case asks for a bad signing key.
      d: signingKeyD(input, privateJwk.d),
      kid: 'delegation-unit',
      use: 'sig',
    }),
  });
  const signer = makeGatewayIssuerLayer({
    currentTimeSeconds: Effect.succeed(delegationUnitNow + (input.signerClockSkew ?? 0)),
    generateJti: Effect.sync(() => {
      signingAttempts += 1;
      return 'a0000000-0000-4000-8000-000000000001';
    }),
    // The nondelegated issuance's own admission: a delegated mint never loads it.
    loadAdmission: Effect.sync(() => {
      signerAdmissionLoads += 1;
      return {
        audiences: new Map([
          ['party-registry', 'party-registry-build'],
          ['shell-super-app', 'shell-build'],
        ]),
        revision,
      };
    }),
    loadConfig: input.signerUnavailable === true ? parseGatewayIssuerConfig({}) : Effect.succeed(configuration),
  }).pipe(Layer.provide(scopeGrantRegistrarLayer(registrarFor(input, registrar.registrar))));
  const moduleStates = moduleStatesFor(installedModulesOf(snapshot.composition.modules, input), input.moduleState);
  const provider = ConfigProvider.fromUnknown({
    ONTOS_GATEWAY_ISSUER: issuer,
    ONTOS_GATEWAY_MODULE_BINDINGS: JSON.stringify([
      {
        compositionRevision: input.bindingRevision ?? revision,
        providerKeyId: sourceKeyId,
        sourceAppId: 'catalog',
        sourceBuildMarker: 'catalog-build',
      },
    ]),
    ONTOS_GATEWAY_PUBLIC_JWKS: input.verificationUnavailable === true ? '{"keys":[]}' : publicJwks,
  });
  const callerKeyId = input.providerKeyId ?? sourceKeyId;
  const callerKind = input.callerKind ?? 'service';
  const result = yield* Effect.exit(
    issueDelegatedGatewayContextAssertion({
      payload,
      requestCorrelation: 'unit-correlation',
      verifiedProviderKeyId: callerKeyId,
    }).pipe(
      Effect.provide(signer),
      Effect.provide(coreDatabase),
      Effect.provide(
        Layer.mock(AccessDecisionGate, {
          decide: () => Effect.die('Legacy delegation unexpectedly requested Privacy dispatch authority'),
        }),
      ),
      Effect.provide(GatewayDelegationVerificationLive),
      Effect.provideService(ConfigProvider.ConfigProvider, provider),
      Effect.provideService(ShellInstalledModuleCatalog, {
        load: Effect.suspend(() => {
          catalogLoads += 1;
          return input.catalogUnavailable === true
            ? Effect.fail(
                new InstalledModuleCatalogUnavailableError({ reason: 'Controlled current catalog unavailable' }),
              )
            : Effect.succeed(selectedCatalog);
        }),
      }),
      Effect.provideService(AuthDatabase, { adapter, executor }),
      Effect.provideService(
        PrincipalResolver,
        makePrincipalResolverDouble({
          resolveBetterAuthApiKey: (keyId) => {
            if (input.resolverOutage === (keyId === callerKeyId ? 'caller' : 'subject')) {
              return Effect.fail(new PrincipalResolverUnavailableError({ reason: 'Controlled resolver outage' }));
            }
            if (keyId === callerKeyId) {
              return Effect.succeed({ ...callerIdentity, principalKind: callerKind });
            }
            return input.originalBindingRevoked === true
              ? Effect.fail(new PrincipalBindingMissingError())
              : Effect.succeed(delegationUnitIdentity);
          },
        }),
      ),
      Effect.provideService(GatewayOriginatorEvidence, originatorEvidenceDouble(input.originator ?? 'ok')),
      Effect.provideService(OperationalScopeResolver, scopeResolverDouble(input.contextFailure, resolvedScopes)),
      Effect.provide(
        Layer.mock(TenantModuleStateService, {
          getTenantModuleStates: () => {
            if (input.moduleState === 'unavailable') {
              return Effect.fail(
                new TenantModuleStateReadUnavailableError({
                  code: 'tenant_module_state_read_unavailable',
                  reason: 'Controlled unavailable module state',
                }),
              );
            }
            return Effect.succeed(input.moduleState === 'missing' ? [] : moduleStates);
          },
        }),
      ),
      Effect.provideService(GatewayDelegationExchangeLedger, controlledLedger(input, ledger)),
    ),
  );
  return {
    catalogLoads,
    coreQueries,
    ledgerAttempts: ledger.attempts,
    ledgerClaims: ledger.claims,
    publicKey,
    registrarInputs: registrar.inputs,
    reservedSourceKeys: ledger.sourceKeys,
    resolvedScopes,
    result,
    revision,
    signerAdmissionLoads,
    signingAttempts,
  };
});

/**
 * A refused delegation: no claim, no registered token. `preparedMints` counts the mints the signer
 * fully prepared (one identity drawn each) before the reservation refused them; nothing was signed.
 */
const assertDenied = (
  result: Effect.Success<ReturnType<typeof delegationCase>>,
  code: GatewayDelegationError['code'],
  ledgerAttempts = 0,
  preparedMints = 0,
) => {
  expect(Exit.isFailure(result.result)).toBe(true);
  if (Exit.isFailure(result.result)) {
    const failure = Cause.squash(result.result.cause);
    expect(Schema.is(GatewayDelegationError)(failure)).toBe(true);
    if (Schema.is(GatewayDelegationError)(failure)) {
      expect(failure.code).toBe(code);
    }
  }
  expect(result.coreQueries).toBe(0);
  expect(result.ledgerAttempts).toBe(ledgerAttempts);
  expect(result.ledgerClaims).toBe(0);
  expect(result.signingAttempts).toBe(preparedMints);
  expect(result.registrarInputs).toHaveLength(0);
};

it.effect(
  'acts for a live requester: keeps the requester and its window, and names the calling module as the actor',
  () =>
    Effect.gen(function* validDelegation() {
      const result = yield* delegationCase();
      const exit = result.result;
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(result.coreQueries).toBe(0);
      if (!Exit.isSuccess(exit)) {
        return;
      }
      const verified = yield* Effect.promise(() =>
        jwtVerify(exit.value.token, result.publicKey, {
          audience: 'party-registry',
          currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(delegationUnitNow * 1000)),
          issuer,
        }),
      );
      expect(verified.payload['ver']).toBe(3);
      expect(verified.payload['principal']).toEqual(delegationUnitPrincipal);
      expect(verified.payload['act']).toEqual({
        appId: 'catalog',
        buildMarker: 'catalog-build',
        principalId: callerIdentity.principalId,
      });
      expect(verified.payload.sub).toBe(delegationUnitPrincipal.principalId);
      expect(verified.payload.exp).toBe(delegationUnitNow + 280);
      expect(verified.payload.iat).toBe(delegationUnitNow - 20);
      expect(result.ledgerClaims).toBe(1);
      expect(result.signingAttempts).toBe(1);
      expect(result.registrarInputs).toHaveLength(1);
      // The calling module reaches the approved owner release at its own backend, not through the Shell's relay.
      expect(exit.value.apiBaseUrl).toBe('https://party-registry.example.test/party-registry-api');
    }),
);

it.effect('ignores the act of an incoming version 3 assertion and names the calling module as the actor', () =>
  Effect.gen(function* foreignActIgnored() {
    const result = yield* delegationCase({
      source: {
        act: {
          appId: 'commerce-market-catalog',
          buildMarker: 'foreign-build',
          principalId: '60000000-0000-4000-8000-000000000009',
        },
        ver: 3,
      },
    });
    const exit = result.result;
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) {
      return;
    }
    const verified = yield* Effect.promise(() =>
      jwtVerify(exit.value.token, result.publicKey, {
        audience: 'party-registry',
        currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(delegationUnitNow * 1000)),
        issuer,
      }),
    );
    expect(verified.payload['ver']).toBe(3);
    expect(verified.payload['act']).toEqual({
      appId: 'catalog',
      buildMarker: 'catalog-build',
      principalId: callerIdentity.principalId,
    });
    expect(result.ledgerClaims).toBe(1);
  }),
);

it.effect('acts for asynchronous work: issues a fresh window for the recorded requester, keyed by its invocation', () =>
  Effect.gen(function* originatorDelegation() {
    const result = yield* delegationCase({ originator: 'ok' });
    const exit = result.result;
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) {
      return;
    }
    const verified = yield* Effect.promise(() =>
      jwtVerify(exit.value.token, result.publicKey, {
        audience: 'party-registry',
        currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(delegationUnitNow * 1000)),
        issuer,
      }),
    );
    expect(verified.payload['ver']).toBe(3);
    expect(verified.payload['act']).toEqual({
      appId: 'catalog',
      buildMarker: 'catalog-build',
      principalId: callerIdentity.principalId,
    });
    expect(verified.payload.sub).toBe(delegationUnitPrincipal.principalId);
    expect(verified.payload.iat).toBe(delegationUnitNow);
    expect(verified.payload.exp).toBe(delegationUnitNow + 300);
    expect(result.reservedSourceKeys).toEqual([subjectInvocationId]);
  }),
);

/*
 * The Shell deployment as an audience (#1443 P2): a module may relay its requester to the Core operation the Shell
 * hosts for it, and to nothing else of the Shell. The rule is the source release's own reviewed manifest.
 */
const shellTarget = { audience: 'shell-super-app' } as const;

it.effect('relays the requester to the Shell deployment for a Core operation the source module declares', () =>
  Effect.gen(function* shellAudience() {
    const result = yield* delegationCase({ hostedRequirement: 'person', target: shellTarget });
    const exit = result.result;
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) {
      return;
    }
    const verified = yield* Effect.promise(() =>
      jwtVerify(exit.value.token, result.publicKey, {
        audience: 'shell-super-app',
        currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(delegationUnitNow * 1000)),
        issuer,
      }),
    );
    expect(verified.payload['ver']).toBe(3);
    expect(verified.payload['principal']).toEqual(delegationUnitPrincipal);
    // The requester's selected company travels with them (the hosted requirement relays the `subject`), which is what
    // lets Core narrow the Current answer to that company's own assets (decision 7): the principal above names it.
    expect(delegationUnitPrincipal.legalEntityId).toBeDefined();
    expect(verified.payload['act']).toEqual({
      appId: 'catalog',
      buildMarker: 'catalog-build',
      principalId: callerIdentity.principalId,
    });
    expect(verified.payload.sub).toBe(delegationUnitPrincipal.principalId);
    // One exchange is reserved for the source assertion, and the window never exceeds the requester's.
    expect(result.ledgerClaims).toBe(1);
    expect(verified.payload.exp).toBe(delegationUnitNow + 280);
    // The tenant module state of the hosting module is what was read, besides the calling module's.
    expect(result.resolvedScopes).toHaveLength(1);
  }),
);

it.effect('refuses the Shell deployment as an audience unless the source release declares the hosted operation', () =>
  Effect.gen(function* shellAudienceRefused() {
    for (const input of [
      // Nothing declared: a module has no business at the Shell.
      { hostedRequirement: 'none' },
      // Asynchronous work is never relayed to the Shell host.
      { hostedRequirement: 'person', originator: 'ok' },
      // The tenant never installed the hosting module.
      { hostedRequirement: 'person', withoutCoreMedia: true },
    ] as const) {
      assertDenied(yield* delegationCase({ ...input, target: shellTarget }), 'forbidden');
    }
    // The same declaration admits no other app that is not installed.
    assertDenied(
      yield* delegationCase({ hostedRequirement: 'person', target: { audience: 'not-installed' } }),
      'forbidden',
    );
  }),
);

const namedCompany = '30000000-0000-4000-8000-000000000009';

it.effect('names the company of work a workload started in the tenant context, resolved for the calling module', () =>
  Effect.gen(function* originatorNamesCompany() {
    const result = yield* delegationCase({ originator: 'tenant', originatorLegalEntityId: namedCompany });
    const exit = result.result;
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) {
      return;
    }
    const verified = yield* Effect.promise(() =>
      jwtVerify(exit.value.token, result.publicKey, {
        audience: 'party-registry',
        currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(delegationUnitNow * 1000)),
        issuer,
      }),
    );
    expect(verified.payload['principal']).toMatchObject({ legalEntityId: namedCompany });
    // The company is admitted only through the scope resolver's company selection, asked for this module call.
    expect(result.resolvedScopes).toEqual([
      expect.objectContaining({
        actorAppId: 'catalog',
        legalEntityScope: 'required',
        principal: expect.objectContaining({ legalEntityId: namedCompany }),
      }),
    ]);
  }),
);

it.effect('refuses a named company the subject may not act in, before any ledger claim or signing', () =>
  Effect.gen(function* refusesUnselectableCompany() {
    const result = yield* delegationCase({
      contextFailure: 'denied',
      originator: 'tenant',
      originatorLegalEntityId: namedCompany,
    });
    assertDenied(result, 'forbidden');
  }),
);

it.effect('refuses any company a person’s tenant-context invocation did not record, before resolving a scope', () =>
  Effect.gen(function* refusesCompanyForPerson() {
    // A calling module could otherwise act for the person in every company the person may select.
    const result = yield* delegationCase({ originator: 'person-tenant', originatorLegalEntityId: namedCompany });
    assertDenied(result, 'forbidden');
    expect(result.resolvedScopes).toEqual([]);
    expect(result.ledgerClaims).toBe(0);
    // Naming no company keeps the person in the tenant context the invocation ran in.
    const unnamed = yield* delegationCase({ legalEntityScope: 'tenant', originator: 'person-tenant' });
    expect(Exit.isSuccess(unnamed.result)).toBe(true);
  }),
);

it.effect('refuses a named company that is not the one the originating invocation ran in', () =>
  Effect.gen(function* refusesOtherCompanyThanRecorded() {
    const result = yield* delegationCase({ originator: 'ok', originatorLegalEntityId: namedCompany });
    assertDenied(result, 'forbidden');
    expect(result.resolvedScopes).toEqual([]);
  }),
);

it.effect('refuses a named company on a tenant-only delegation', () =>
  Effect.gen(function* refusesCompanyOnTenantScope() {
    const result = yield* delegationCase({
      legalEntityScope: 'tenant',
      originator: 'tenant',
      originatorLegalEntityId: namedCompany,
    });
    assertDenied(result, 'forbidden');
    expect(result.resolvedScopes).toEqual([]);
  }),
);

it.effect('resolves every delegated subject with its calling module sealed beside it', () =>
  Effect.gen(function* resolvesWithCallingModule() {
    const relayed = yield* delegationCase({});
    expect(Exit.isSuccess(relayed.result)).toBe(true);
    expect(relayed.resolvedScopes.map(({ actorAppId }) => actorAppId)).toEqual(['catalog']);
    const originated = yield* delegationCase({ originator: 'ok' });
    expect(Exit.isSuccess(originated.result)).toBe(true);
    expect(originated.resolvedScopes.map(({ actorAppId }) => actorAppId)).toEqual(['catalog']);
  }),
);

it.effect("tenant scope issues the context without the subject's Legal Entity", () =>
  Effect.gen(function* tenantScopeDropsLegalEntity() {
    const result = yield* delegationCase({ legalEntityScope: 'tenant' });
    const exit = result.result;
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) {
      return;
    }
    const verified = yield* Effect.promise(() =>
      jwtVerify(exit.value.token, result.publicKey, {
        audience: 'party-registry',
        currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(delegationUnitNow * 1000)),
        issuer,
      }),
    );
    expect(verified.payload['principal']).not.toHaveProperty('legalEntityId');
  }),
);

it.effect('tenant scope drops a trusted Storefront together with the Legal Entity it belongs to', () =>
  Effect.gen(function* tenantScopeDropsStorefront() {
    const result = yield* delegationCase({
      legalEntityScope: 'tenant',
      source: {
        principal: {
          ...delegationUnitPrincipal,
          trustedStorefrontId: 'storefront-unit',
          trustedStorefrontResourceId: '80000000-0000-4000-8000-000000000001',
        },
      },
    });
    const exit = result.result;
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) {
      return;
    }
    const verified = yield* Effect.promise(() =>
      jwtVerify(exit.value.token, result.publicKey, {
        audience: 'party-registry',
        currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(delegationUnitNow * 1000)),
        issuer,
      }),
    );
    expect(verified.payload['principal']).not.toHaveProperty('legalEntityId');
    expect(verified.payload['principal']).not.toHaveProperty('trustedStorefrontId');
    expect(verified.payload['principal']).not.toHaveProperty('trustedStorefrontResourceId');
  }),
);

it.effect("subject scope keeps the subject's Legal Entity", () =>
  Effect.gen(function* subjectScopeKeepsLegalEntity() {
    const result = yield* delegationCase({ legalEntityScope: 'subject' });
    const exit = result.result;
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) {
      return;
    }
    const verified = yield* Effect.promise(() =>
      jwtVerify(exit.value.token, result.publicKey, {
        audience: 'party-registry',
        currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(delegationUnitNow * 1000)),
        issuer,
      }),
    );
    expect(verified.payload['principal']).toEqual(delegationUnitPrincipal);
  }),
);

it.effect('subject scope gives a subject without a Legal Entity none', () =>
  Effect.gen(function* subjectWithoutLegalEntity() {
    const { legalEntityId: _legalEntityId, ...withoutLegalEntity } = delegationUnitPrincipal;
    const result = yield* delegationCase({
      legalEntityScope: 'subject',
      source: { principal: withoutLegalEntity },
    });
    const exit = result.result;
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) {
      return;
    }
    const verified = yield* Effect.promise(() =>
      jwtVerify(exit.value.token, result.publicKey, {
        audience: 'party-registry',
        currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(delegationUnitNow * 1000)),
        issuer,
      }),
    );
    expect(verified.payload['principal']).not.toHaveProperty('legalEntityId');
  }),
);

const cryptoNegatives: readonly (readonly [string, DelegationCase, GatewayDelegationError['code']])[] = [
  ['malformed', { malformed: true }, 'authentication_required'],
  ['tampered', { tamper: true }, 'authentication_required'],
  ['wrong-signing-key', { wrongKey: true }, 'authentication_required'],
  ['wrong-issuer', { source: { iss: 'https://other.example.test' } }, 'authentication_required'],
  ['wrong-audience', { source: { aud: 'party-registry' } }, 'authentication_required'],
  ['expired', { source: { exp: delegationUnitNow, iat: delegationUnitNow - 300 } }, 'authentication_required'],
  ['future-issued', { source: { exp: delegationUnitNow + 301, iat: delegationUnitNow + 1 } }, 'forbidden'],
  ['unknown-signing-kid', { header: { kid: 'unknown-unit-key' } }, 'authentication_required'],
  ['invalid-source-jti', { source: { jti: 'not-a-uuid' } }, 'forbidden'],
  ['wrong-destination', { target: { audience: 'commerce-market-catalog' } }, 'forbidden'],
  ['missing-current-source', { missingDeployment: 'catalog' }, 'forbidden'],
  ['missing-current-destination', { missingDeployment: 'party-registry' }, 'forbidden'],
  ['wrong-header', { header: { typ: 'other' } }, 'forbidden'],
  ['invalid-subject', { source: { sub: '40000000-0000-4000-8000-000000000002' } }, 'forbidden'],
  ['extended-trust-interval', { source: { exp: delegationUnitNow + 281 } }, 'forbidden'],
  ['wrong-source-build', { source: { targetBuildMarker: 'old-build' } }, 'forbidden'],
  ['wrong-source-revision', { source: { compositionRevision: 'b'.repeat(64) } }, 'forbidden'],
  ['wrong-target-revision', { target: { compositionRevision: 'b'.repeat(64) } }, 'forbidden'],
  ['unbound-module-credential', { providerKeyId: 'unbound-key' }, 'forbidden'],
  ['human-caller-credential', { callerKind: 'human' }, 'forbidden'],
  ['subject-is-the-calling-module', { principal: { principalId: callerIdentity.principalId } }, 'forbidden'],
  ['changed-principal', { principal: { principalId: '40000000-0000-4000-8000-000000000002' } }, 'forbidden'],
  ['changed-tenant', { principal: { tenantId: '50000000-0000-4000-8000-000000000002' } }, 'forbidden'],
  ['changed-binding', { principal: { authBindingId: '10000000-0000-4000-8000-000000000002' } }, 'forbidden'],
  ['changed-auth-reference', { principal: { authContextRef: 'foreign:original-key' } }, 'forbidden'],
  [
    'expired-original-key',
    { authRows: [[[true, DateTime.toDateUtc(DateTime.makeUnsafe(delegationUnitNow * 1000))]]] },
    'forbidden',
  ],
  [
    'version-1-source-without-namespace',
    {
      source: {
        principal: {
          authBindingId: '10000000-0000-4000-8000-000000000001',
          authContextRef: 'better-auth-api-key:original-key',
          authMethod: 'api_key',
          legalEntityId: '30000000-0000-4000-8000-000000000001',
          principalId: '40000000-0000-4000-8000-000000000001',
          tenantId: '50000000-0000-4000-8000-000000000001',
        },
        ver: 1,
      },
    },
    'forbidden',
  ],
  ['revoked-original-binding', { originalBindingRevoked: true }, 'forbidden'],
  ['unavailable-module-state', { moduleState: 'unavailable' }, 'unavailable'],
  ['unavailable-auth-database', { authUnavailable: true }, 'unavailable'],
  ['unavailable-caller-principal-resolver', { resolverOutage: 'caller' }, 'unavailable'],
  ['unavailable-subject-principal-resolver', { resolverOutage: 'subject' }, 'unavailable'],
  ['disabled-original-key', { authRows: [[[false, null]]] }, 'forbidden'],
  ['unavailable-verification', { verificationUnavailable: true }, 'unavailable'],
  ['unavailable-current-catalog', { catalogUnavailable: true }, 'unavailable'],
  ['stale-current-composition', { catalogRevision: 'b'.repeat(64) }, 'reload_required'],
  ['denied-current-context', { contextFailure: 'denied' }, 'forbidden'],
  ['unavailable-current-context', { contextFailure: 'unavailable' }, 'unavailable'],
  ['suspended-module', { moduleState: 'suspended' }, 'forbidden'],
  ['quarantined-module', { moduleState: 'quarantined' }, 'forbidden'],
  ['missing-module-state', { moduleState: 'missing' }, 'forbidden'],
  ['originator-denied', { originator: 'denied' }, 'forbidden'],
  ['originator-unavailable', { originator: 'unavailable' }, 'unavailable'],
  ['originator-is-the-calling-module', { originator: 'caller' }, 'forbidden'],
  ['module-bound-to-another-release', { bindingRevision: 'b'.repeat(64), originator: 'ok' }, 'forbidden'],
];
for (const [label, input, code] of cryptoNegatives) {
  it.effect(`rejects ${label} before ledger claim or signing through the actual delegation`, () =>
    Effect.gen(function* deniedDelegation() {
      assertDenied(yield* delegationCase(input), code);
    }),
  );
}
for (const failure of ['replay', 'unavailable'] as const) {
  it.effect(`does not sign when the late ledger rejects with ${failure}`, () =>
    Effect.gen(function* ledgerFailure() {
      // The reservation comes after every pre-sign step: the mint was prepared, never signed.
      assertDenied(
        yield* delegationCase({ ledgerFailure: failure }),
        failure === 'replay' ? 'forbidden' : 'unavailable',
        1,
        1,
      );
    }),
  );
}

it.effect('keeps the ledger failure as the cause of a refused or unavailable delegation', () =>
  Effect.gen(function* ledgerFailureCause() {
    for (const [failure, tag] of [
      ['replay', 'GatewayDelegationExchangeReplay'],
      ['unavailable', 'GatewayDelegationExchangeUnavailable'],
    ] as const) {
      const result = yield* delegationCase({ ledgerFailure: failure });
      expect(Exit.isFailure(result.result)).toBe(true);
      if (Exit.isFailure(result.result)) {
        const refusal = Cause.squash(result.result.cause);
        expect(Schema.is(GatewayDelegationError)(refusal)).toBe(true);
        if (Schema.is(GatewayDelegationError)(refusal)) {
          // The span of a refused or 503 delegation keeps the ledger failure it stopped on, never a bare code.
          expect(Predicate.isTagged(refusal.cause, tag)).toBe(true);
        }
      }
    }
  }),
);

/** An exchange ledger shared by several cases, keyed by the exchange identity as the durable ledger is. */
const sharedLedger = () => {
  const reserved = new Set<string>();
  const service: typeof GatewayDelegationExchangeLedger.Service = {
    reserve: ({ exchangeId }) =>
      Effect.suspend(() => {
        if (reserved.has(exchangeId)) {
          return Effect.fail(new GatewayDelegationExchangeReplay({ reason: 'Controlled durable replay' }));
        }
        reserved.add(exchangeId);
        return Effect.void;
      }),
  };
  return { reserved, service };
};

const issuerFailureStage = (result: Effect.Success<ReturnType<typeof delegationCase>>) =>
  Exit.isFailure(result.result) ? Cause.squash(result.result.cause) : undefined;

it.effect('a delegated mint loads the approved catalog once and signs under that same admission', () =>
  Effect.gen(function* oneCatalogLoad() {
    const result = yield* delegationCase();
    expect(Exit.isSuccess(result.result)).toBe(true);
    expect(result.catalogLoads).toBe(1);
    expect(result.signerAdmissionLoads).toBe(0);
    expect(result.ledgerClaims).toBe(1);
    expect(result.registrarInputs).toHaveLength(1);
  }),
);

it.effect('a signer that cannot prepare the mint reserves no exchange: configuration, key and window', () =>
  Effect.gen(function* preSignFailuresReserveNothing() {
    for (const [input, stage] of [
      [{ signerUnavailable: true }, 'configuration'],
      [{ badSigningKey: true }, 'signing'],
      [{ signerClockSkew: 400 }, 'clock'],
    ] as const) {
      const result = yield* delegationCase(input);
      const failure = issuerFailureStage(result);
      expect(Schema.is(GatewayIssuerError)(failure) && failure.stage === stage).toBe(true);
      expect(result.ledgerAttempts).toBe(0);
      expect(result.registrarInputs).toHaveLength(0);
    }
    // A release, audience or company the delegation refuses never reaches the signer either.
    assertDenied(yield* delegationCase({ catalogRevision: 'b'.repeat(64) }), 'reload_required');
    assertDenied(yield* delegationCase({ target: { audience: 'not-installed' } }), 'forbidden');
  }),
);

it.effect('the same exchange succeeds once the pre-sign failure recovered, and is never signed twice', () =>
  Effect.gen(function* retryAfterPreSignRecovery() {
    const ledger = sharedLedger();
    const failed = yield* delegationCase({ ledger: ledger.service, signerUnavailable: true });
    expect(Exit.isFailure(failed.result)).toBe(true);
    expect(ledger.reserved.size).toBe(0);
    const recovered = yield* delegationCase({ ledger: ledger.service });
    expect(Exit.isSuccess(recovered.result)).toBe(true);
    expect(recovered.registrarInputs).toHaveLength(1);
    // The reserved exchange replayed: refused at the reservation, never signed or registered again.
    const replayed = yield* delegationCase({ ledger: ledger.service });
    const refusal = issuerFailureStage(replayed);
    expect(Schema.is(GatewayDelegationError)(refusal) && refusal.code === 'forbidden').toBe(true);
    expect(replayed.ledgerClaims).toBe(0);
    expect(replayed.registrarInputs).toHaveLength(0);
  }),
);

it.effect('a failed scope grant registration releases no token and keeps the exchange reserved', () =>
  Effect.gen(function* grantRegistrationFailure() {
    const ledger = sharedLedger();
    const result = yield* delegationCase({ ledger: ledger.service, registrarFailure: true });
    const failure = issuerFailureStage(result);
    expect(Schema.is(GatewayIssuerError)(failure) && failure.stage === 'scope_grant').toBe(true);
    expect(result.ledgerClaims).toBe(1);
    // Signing may have started, so the slot is never released: the same exchange is a replay.
    const retried = yield* delegationCase({ ledger: ledger.service });
    const refusal = issuerFailureStage(retried);
    expect(Schema.is(GatewayDelegationError)(refusal) && refusal.code === 'forbidden').toBe(true);
    expect(retried.registrarInputs).toHaveLength(0);
  }),
);

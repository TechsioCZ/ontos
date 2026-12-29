import { Reactivity } from 'effect/reactivity';
import { PgClient } from '@effect/sql-pg';
import { randomUUID } from 'node:crypto';

import {
  ActionRuntime,
  ActiveApplicationCompositionConfigLive,
  ActiveApplicationCompositionService,
  ActiveApplicationCompositionSnapshotSchema,
  bindLiveAccessGate,
  DatabaseConfig,
  GatewayAssertionRedemptionService,
  GatewayAssertionRedemptionUnavailableError,
  GatewayAssertionReplayError,
  ModuleStateCheckUnavailableError,
  ModuleStateDeniedError,
  ReadRuntime,
  loadActiveApplicationComposition,
  loadDatabaseConnectionPair,
  makeActiveApplicationCompositionLayer,
  validateActiveApplicationCompositionSnapshot,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime';
import { GATEWAY_ASSERTION_TTL_SECONDS } from '@app/shared-contracts';
import type {
  ActionRuntimeService,
  ActiveApplicationCompositionSnapshot,
  GatewayAssertionRedemption,
  ReadCoreError,
  ReadRuntimeService,
} from '@app/core-runtime';
import { makeOwnerActionApprovalsLive } from '@app/core-runtime/access/approvals/owner-runtime';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { makeTestAccessGateLayers } from '@app/core-runtime/testing/access-gate';
import { makeReadTestHarness } from '@app/core-runtime/testing/reads';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { RequestSchemaProblemSchema } from '@app/shared-contracts/problem-details';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import { HttpApi, HttpApiBuilder, HttpRouter, HttpServer, defineEffectBff } from '@modern-js/bff-effect/effect-edge';
import { NodeCrypto } from '@effect/platform-node';
import { Clock, Config, ConfigProvider, Context, DateTime, Effect, Layer, Redacted, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { exportJWK, generateKeyPair, importJWK, SignJWT } from 'jose';

import { ActionPrincipalVerifierLive } from '../../api/auth/action-principal.ts';
import {
  GatewayAssertionRedemptionDatabaseLive,
  GatewayAssertionRedemptionLive,
  gatewayAssertionRedemptionPgClient,
} from '../../api/auth/gateway-assertion-redemption.ts';
import { makePriceGroupCatalogApiRuntime } from '../../api/index.ts';
import { priceGroupDefinitionReadApiLive } from '../../api/price-group-definition-read-server.ts';
import { validatePriceGroupCompatibilityReadApiLive } from '../../api/validate-price-group-compatibility-read-server.ts';
import { priceGroupCatalogApi } from '../../shared/api.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { priceGroupCatalogRegistration } from '../../vertical.registration.ts';
import {
  PriceGroupDefinitionAuthenticationProblemSchema,
  PriceGroupDefinitionDomainUnavailableProblemSchema,
  PriceGroupDefinitionForbiddenProblemSchema,
  PriceGroupDefinitionRequestSchema,
  PriceGroupDefinitionResponseSchema,
  PriceGroupDefinitionUnavailableProblemSchema,
} from '@app/price-group-catalog-contracts/price-group-definition';
import {
  ValidatePriceGroupCompatibilityAuthenticationProblemSchema,
  ValidatePriceGroupCompatibilityDomainConflictProblemSchema,
  ValidatePriceGroupCompatibilityDomainUnavailableProblemSchema,
  ValidatePriceGroupCompatibilityForbiddenProblemSchema,
  ValidatePriceGroupCompatibilityRequestSchema,
  ValidatePriceGroupCompatibilityResponseSchema,
  ValidatePriceGroupCompatibilityUnavailableProblemSchema,
} from '@app/price-group-catalog-contracts/validate-price-group-compatibility';
import {
  PriceGroupCurrentnessFailure,
  PriceGroupExpectedCurrentConflict,
  PriceGroupPersistenceUnavailable,
} from '../../shared/domain/price-group-errors.ts';
import { PriceGroupDefinitionRevisionSchema, PriceGroupIdentitySchema } from '../../shared/domain/price-group.ts';
import { executePriceGroupDefinitionWithAuthorization } from '@app/price-group-catalog-contracts/price-group-definition/client';
import { executeValidatePriceGroupCompatibilityWithAuthorization } from '@app/price-group-catalog-contracts/validate-price-group-compatibility/client';

const tenantId = '11111111-1111-4111-8111-111111111111';
const principalId = '22222222-2222-4222-8222-222222222222';
const priceGroupId = '33333333-3333-4333-8333-333333333333';
const definitionRevisionId = '44444444-4444-4444-8444-444444444444';
const trustedOperationAt = '2026-11-01T00:00:00.000Z';
const issuer = 'https://shell.price-group-read.test';
const baseUrl = 'https://pricing.price-group-read.test';

const principal = {
  authBindingId: '55555555-5555-4555-8555-555555555555',
  authContextRef: 'better-auth-session:price-group-read-http-test',
  authMethod: 'session',
  principalId,
  tenantId,
} as const;
const priceGroupRef = {
  moduleId: 'pricing.price-group-catalog',
  resourceId: priceGroupId,
  resourceType: 'pricing.price-group-catalog.price-group',
  tenantId,
} as const;
const requiredContract = {
  contractId: 'commerce.customer-price-group-assignment',
  version: 1,
} as const;
const definition = Schema.decodeUnknownSync(PriceGroupDefinitionRevisionSchema)({
  acceptedCatalogRevision: 7,
  classificationPurpose: 'Classifies customers eligible for dealer pricing.',
  compatibilityContracts: [requiredContract],
  created: {
    actionInvocationId: '66666666-6666-4666-8666-666666666666',
    actorPrincipalId: '77777777-7777-4777-8777-777777777777',
    reason: 'Approved the current Price Group definition.',
    trustedAt: '2026-09-23T12:00:00.000Z',
  },
  definitionRevisionId,
  description: 'Dealer pricing classification.',
  displayName: 'Dealer',
  effectivePeriod: {
    effectiveFrom: '2026-10-01T00:00:00.000Z',
    effectiveTo: '2027-01-01T00:00:00.000Z',
  },
  meaningFingerprint: 'a'.repeat(64),
  previousDefinitionRevisionId: '88888888-8888-4888-8888-888888888888',
  priceGroupRef,
  revisionNumber: 3,
  semanticContinuity: {
    comparedDefinitionRevisionId: '88888888-8888-4888-8888-888888888888',
    decision: 'SAME_MEANING',
    provenance: {
      actionInvocationId: '66666666-6666-4666-8666-666666666666',
      actorPrincipalId: '77777777-7777-4777-8777-777777777777',
      reason: 'Approved the current Price Group definition.',
      trustedAt: '2026-09-23T12:00:00.000Z',
    },
  },
});
const identity = Schema.decodeUnknownSync(PriceGroupIdentitySchema)({
  businessCode: 'DEALER',
  classificationPurpose: definition.classificationPurpose,
  created: definition.created,
  createdAtCatalogRevision: 1,
  lifecycle: {
    activeFrom: definition.effectivePeriod.effectiveFrom,
    retiredAt: null,
    state: 'ACTIVE',
  },
  meaningFingerprint: definition.meaningFingerprint,
  priceGroupRef,
});
const definitionRequest = Schema.decodeUnknownSync(PriceGroupDefinitionRequestSchema)({
  priceGroupRef,
  trustedOperationAt,
});
const compatibilityRequest = Schema.decodeUnknownSync(ValidatePriceGroupCompatibilityRequestSchema)({
  expectedCurrent: {
    catalogRevision: 11,
    definitionRevisionId,
    definitionRevisionNumber: definition.revisionNumber,
    meaningFingerprint: definition.meaningFingerprint,
    priceGroupRef,
  },
  priceGroupRef,
  requiredContract,
  trustedOperationAt,
});
const definitionResponse = Schema.decodeUnknownSync(PriceGroupDefinitionResponseSchema)({
  currentEvidence: {
    catalogRevision: 11,
    definitionEffectivePeriod: definition.effectivePeriod,
    definitionRevisionId,
    definitionRevisionNumber: definition.revisionNumber,
    meaningFingerprint: definition.meaningFingerprint,
    observedAt: trustedOperationAt,
    priceGroupRef,
  },
  definition,
  identity,
  observedAt: '2026-11-01T00:00:01.000Z',
  selection: 'CURRENT',
});
const retirementBoundary = definition.effectivePeriod.effectiveTo;
if (retirementBoundary === null) {
  throw new Error('The HTTP retirement-boundary fixture requires a bounded final definition');
}
const retiredDefinitionRequest = Schema.decodeUnknownSync(PriceGroupDefinitionRequestSchema)({
  priceGroupRef,
  trustedOperationAt: retirementBoundary,
});
const retiredDefinitionResponse = Schema.decodeUnknownSync(PriceGroupDefinitionResponseSchema)({
  currentEvidence: {
    catalogRevision: 11,
    definitionEffectivePeriod: definition.effectivePeriod,
    definitionRevisionId,
    definitionRevisionNumber: definition.revisionNumber,
    meaningFingerprint: definition.meaningFingerprint,
    observedAt: retirementBoundary,
    priceGroupRef,
  },
  definition,
  identity: {
    ...identity,
    lifecycle: {
      activeFrom: identity.lifecycle.activeFrom,
      retiredAt: retirementBoundary,
      state: 'RETIRED',
    },
  },
  observedAt: '2027-01-01T00:00:01.000Z',
  selection: 'CURRENT',
});
const compatibilityResponse = Schema.decodeUnknownSync(ValidatePriceGroupCompatibilityResponseSchema)({
  evidence: {
    catalogRevision: 11,
    definitionEffectivePeriod: definition.effectivePeriod,
    definitionRevisionId,
    definitionRevisionNumber: definition.revisionNumber,
    meaningFingerprint: definition.meaningFingerprint,
    priceGroupRef,
    requiredContract,
    trustedOperationAt,
    verifiedAt: '2026-11-01T00:00:01.000Z',
  },
  kind: 'USABLE',
});

const ProblemDetailsSchema = Schema.Struct({
  _tag: Schema.String,
  detail: Schema.String,
  reasonCode: Schema.optionalKey(Schema.String),
  retryable: Schema.optionalKey(Schema.Boolean),
  status: Schema.Number,
  title: Schema.String,
  type: Schema.String,
});

type ReadFailure =
  | ReadCoreError
  | PriceGroupCurrentnessFailure
  | PriceGroupExpectedCurrentConflict
  | PriceGroupPersistenceUnavailable;

const gatewayKeyId = 'price-group-read-http-test';

/**
 * Produce an expensive deployment-wide constant once and hand every later caller the same value.
 * Rstest runs the files of one project in separate workers, so this shares nothing across runs.
 */
const sharedSetup = <A, E, R>(build: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
  let prepared: { readonly value: A } | undefined;
  return Effect.suspend(() =>
    prepared === undefined
      ? build.pipe(
          Effect.tap((value) =>
            Effect.sync(() => {
              prepared = { value };
            }),
          ),
        )
      : Effect.succeed(prepared.value),
  );
};

/**
 * The fixture Composition and the Ed25519 gateway key are constants of this proof, but the fixture
 * constructor is uncached: it re-encoded every module contract, re-digested and re-canonicalized the
 * Composition and re-decoded the whole snapshot for each of the ten assertions, and again inside the
 * Composition service on every authenticated request. Both are now built once per file.
 */
const priceGroupComposition = sharedSetup(
  makeApplicationCompositionSnapshotFixture([ultramodernApiMarker.appId], ultramodernApiMarker.buildMarker).pipe(
    Effect.map(({ composition }) => composition),
  ),
);

/**
 * One key for the file. Each mounted runtime is configured with this key's public JWK, and replay
 * protection is untouched because every assertion still signs a fresh jti.
 */
const priceGroupGatewaySigner = sharedSetup(
  Effect.gen(function* buildPriceGroupGatewaySigner() {
    const { privateKey, publicKey } = yield* Effect.promise(() => generateKeyPair('Ed25519'));
    const publicJwks = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
      keys: [
        {
          ...(yield* Effect.promise(() => exportJWK(publicKey))),
          alg: 'EdDSA',
          kid: gatewayKeyId,
          use: 'sig',
        },
      ],
    });
    return { privateKey, publicJwks };
  }),
);

/**
 * Validity is never shared: each observation dates the shared Composition on its own caller's clock,
 * exactly as the previous per-call fixture did, so a mounted runtime always verifies against a
 * snapshot that is current for the request it is serving.
 */
const priceGroupCompositionSnapshot = Effect.gen(function* observePriceGroupCompositionSnapshot() {
  const composition = yield* priceGroupComposition;
  const observedAt = yield* DateTime.now;
  return yield* validateActiveApplicationCompositionSnapshot({
    composition,
    observedAt,
    validUntil: DateTime.add(observedAt, { hours: 1 }),
  });
});

const makeAssertion = (
  audience = 'price-group-catalog',
  releaseClaims: Readonly<{ compositionRevision?: string; targetBuildMarker?: string }> = {},
) =>
  Effect.gen(function* signPriceGroupReadAssertion() {
    const composition = yield* priceGroupComposition;
    const { privateKey, publicJwks } = yield* priceGroupGatewaySigner;
    // The mounted HTTP runtime uses live time, independently of the domain TestClock.
    const issuedAt = Math.floor((yield* Clock.Clock.defaultValue().currentTimeMillis) / 1000);
    const token = yield* Effect.promise(() =>
      new SignJWT({
        compositionRevision: releaseClaims.compositionRevision ?? composition.revision,
        principal,
        targetBuildMarker: releaseClaims.targetBuildMarker ?? ultramodernApiMarker.buildMarker,
        ver: 1,
      })
        .setProtectedHeader({ alg: 'EdDSA', kid: gatewayKeyId, typ: 'JWT' })
        .setIssuer(issuer)
        .setAudience(audience)
        .setSubject(principal.principalId)
        .setIssuedAt(issuedAt)
        .setExpirationTime(issuedAt + GATEWAY_ASSERTION_TTL_SECONDS)
        .setJti(randomUUID())
        .sign(privateKey),
    );
    return {
      environment: {
        ONTOS_GATEWAY_ISSUER: issuer,
        ONTOS_GATEWAY_PUBLIC_JWKS: publicJwks,
      },
      token,
    };
  });

const GatewayPrivateJwkSchema = Schema.Struct({
  alg: Schema.Literal('EdDSA'),
  crv: Schema.Literal('Ed25519'),
  d: Schema.String.check(Schema.isNonEmpty()),
  kid: Schema.String.check(Schema.isNonEmpty()),
  kty: Schema.Literal('OKP'),
  use: Schema.Literal('sig'),
  x: Schema.String.check(Schema.isNonEmpty()),
});

const makeProductionAssertion = (audience = 'price-group-catalog') =>
  Effect.gen(function* signConfiguredPriceGroupReadAssertion() {
    const snapshot = yield* ActiveApplicationCompositionService.pipe(Effect.flatMap(loadActiveApplicationComposition));
    const configuredIssuer = yield* Config.String('ONTOS_GATEWAY_ISSUER');
    const encodedPrivateJwk = yield* Config.Redacted('ONTOS_GATEWAY_PRIVATE_JWK');
    const privateJwk = yield* Schema.decodeEffect(Schema.fromJsonString(GatewayPrivateJwkSchema))(
      Redacted.value(encodedPrivateJwk),
    );
    const privateKey = yield* Effect.promise(() => importJWK(privateJwk, 'EdDSA'));
    const issuedAt = Math.floor((yield* Clock.Clock.defaultValue().currentTimeMillis) / 1000);
    const token = yield* Effect.promise(() =>
      new SignJWT({
        compositionRevision: snapshot.composition.revision,
        principal,
        targetBuildMarker: ultramodernApiMarker.buildMarker,
        ver: 1,
      })
        .setProtectedHeader({ alg: 'EdDSA', kid: privateJwk.kid, typ: 'JWT' })
        .setIssuer(configuredIssuer)
        .setAudience(audience)
        .setSubject(principal.principalId)
        .setIssuedAt(issuedAt)
        .setExpirationTime(issuedAt + GATEWAY_ASSERTION_TTL_SECONDS)
        .setJti(randomUUID())
        .sign(privateKey),
    );
    return { token };
  });

const nonPersistingRedemption: GatewayAssertionRedemption = {
  consume: () => Effect.void,
};
/** This Read/redemption proof has no Core owner SQL; the actual unused provider must fail if it reaches any. */
const unusedOwnerApprovals = Effect.fn('GovernedReadHttp.unusedOwnerApprovals')(function* unusedOwnerApprovals(
  snapshot: ActiveApplicationCompositionSnapshot,
) {
  const cryptoContext = yield* Layer.build(NodeCrypto.layer);
  const accessServices = yield* Layer.build(makeTestAccessGateLayers());
  const accessDecision = yield* bindLiveAccessGate.pipe(Effect.provideContext(accessServices));
  const harness = yield* makeReadTestHarness({
    accessDecision,
    executeOwnerQuery: () => Effect.die('The governed Read HTTP proof must not perform Core owner SQL'),
    operationTime: yield* DateTime.nowAsDate,
    ownerRegistration: priceGroupCatalogRegistration,
    scope: { ...principal, correlationId: 'price-group-governed-read-http' },
  }).pipe(Effect.provideContext(cryptoContext));
  return yield* Layer.build(
    makeOwnerActionApprovalsLive(ultramodernApiMarker, priceGroupCatalogRegistration).pipe(
      Layer.provide(
        Layer.mergeAll(
          harness.ownerServices,
          Layer.succeedContext(accessServices),
          Layer.succeedContext(cryptoContext),
          Layer.succeed(
            ActiveApplicationCompositionService,
            makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
          ),
        ),
      ),
    ),
  );
});

const unusedActionRuntime: ActionRuntimeService = {
  resolveActionCommit: () => Effect.die('Action runtime is outside this governed Read proof'),
  resolveActionExecution: () => Effect.die('Action execution recovery is outside this fixture'),
  runAction: () => Effect.die('Action runtime is outside this governed Read proof'),
};
const emptyRequestContext = Context.makeUnsafe<unknown>(new Map());

const makeReadRuntime = (definitionResult: typeof PriceGroupDefinitionResponseSchema.Type = definitionResponse) => {
  let failure: ReadFailure | undefined;
  let reads = 0;
  // SAFETY: This test double exercises only runRead and selects schema-valid results by the exact
  // generated registration key. The production ReadRuntime still owns all generic constraints.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Test-only generic runtime double; expires: 2027-03-31.
  const readRuntime = {
    runRead: ({ registration }: Parameters<ReadRuntimeService['runRead']>[0]) =>
      Effect.suspend(() => {
        reads += 1;
        if (failure !== undefined) {
          return Effect.fail(failure);
        }
        return Effect.succeed(
          registration.descriptor.readKey === 'pricing.price-group-catalog.api.price-group-definition'
            ? definitionResult
            : compatibilityResponse,
        );
      }),
  } as ReadRuntimeService;
  return {
    readCount: () => reads,
    readRuntime,
    setFailure: (nextFailure?: ReadFailure) => {
      failure = nextFailure;
    },
  };
};

interface AssertionRuntimeConfiguration {
  readonly environment: Readonly<Record<string, string>>;
}

const mountRuntime = (
  configuration: AssertionRuntimeConfiguration,
  readRuntime: ReadRuntimeService,
  redemption: GatewayAssertionRedemption = nonPersistingRedemption,
) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const api = HttpApi.make('PriceGroupCatalogApi')
        .add(priceGroupCatalogApi.groups.priceGroupDefinition)
        .add(priceGroupCatalogApi.groups.validatePriceGroupCompatibility);
      const readLayer = Layer.succeed(ReadRuntime, readRuntime);
      const redemptionLayer = Layer.succeed(GatewayAssertionRedemptionService, redemption);
      const handlers = Layer.mergeAll(priceGroupDefinitionReadApiLive, validatePriceGroupCompatibilityReadApiLive).pipe(
        Layer.provide(
          Layer.mergeAll(
            ActionPrincipalVerifierLive,
            makeActiveApplicationCompositionLayer(priceGroupCompositionSnapshot),
          ).pipe(Layer.provide(ActiveApplicationCompositionSourceLive.pipe(Layer.provide(FetchHttpClient.layer)))),
        ),
        Layer.provide(readLayer),
        Layer.provide(redemptionLayer),
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(configuration.environment))),
      );
      return HttpRouter.toWebHandler(
        HttpApiBuilder.layer(api).pipe(
          Layer.provide(handlers),
          Layer.provideMerge(RequestSchemaProblemLive),
          Layer.provideMerge(readLayer),
          Layer.provideMerge(redemptionLayer),
          Layer.provide(HttpServer.layerServices),
        ),
        { disableLogger: true },
      );
    }),
    (runtime) => Effect.promise(() => runtime.dispose()).pipe(Effect.orDie),
  );

const endpoints = [
  {
    authenticationProblem: PriceGroupDefinitionAuthenticationProblemSchema,
    forbiddenProblem: PriceGroupDefinitionForbiddenProblemSchema,
    path: '/reads/price-group-definition',
    payload: definitionRequest,
    unavailableProblem: PriceGroupDefinitionUnavailableProblemSchema,
  },
  {
    authenticationProblem: ValidatePriceGroupCompatibilityAuthenticationProblemSchema,
    forbiddenProblem: ValidatePriceGroupCompatibilityForbiddenProblemSchema,
    path: '/reads/validate-price-group-compatibility',
    payload: compatibilityRequest,
    unavailableProblem: ValidatePriceGroupCompatibilityUnavailableProblemSchema,
  },
] as const;

const requestFor = (
  endpoint: (typeof endpoints)[number],
  token?: string,
  correlationId = `price-group-read-${randomUUID()}`,
) => {
  const headers = new Headers({
    'content-type': 'application/json',
    'x-correlation-id': correlationId,
  });
  if (token !== undefined) {
    headers.set('authorization', `Bearer ${token}`);
  }
  return new Request(`${baseUrl}${endpoint.path}`, {
    body: JSON.stringify(endpoint.payload),
    headers,
    method: 'POST',
  });
};

const readProblem = Effect.fn('PriceGroupReadHttpTest.readProblem')(function* readProblem(response: Response) {
  expect(response.headers.get('content-type') ?? '').toMatch(/application\/problem\+json/u);
  return yield* Effect.promise(() => response.json()).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ProblemDetailsSchema)),
  );
});

const handle = (runtime: ReturnType<typeof HttpRouter.toWebHandler>, request: Request) =>
  runtime.handler(request, emptyRequestContext);

const expectSanitized = (problem: typeof ProblemDetailsSchema.Type, secrets: readonly string[]) => {
  const encoded = JSON.stringify(problem);
  for (const secret of secrets) {
    expect(encoded).not.toContain(secret);
  }
};

describe('Price Group governed Read HTTP integration', () => {
  it.effect('refreshes snapshot validity after the shared composition outlives its original observation', () =>
    Effect.gen(function* refreshSnapshotValidity() {
      const first = yield* priceGroupCompositionSnapshot;
      yield* TestClock.adjust('2 hours');
      const second = yield* priceGroupCompositionSnapshot;

      expect(second.composition).toEqual(first.composition);
      expect(DateTime.toEpochMillis(second.observedAt) - DateTime.toEpochMillis(first.observedAt)).toBe(7_200_000);
      expect(DateTime.toEpochMillis(second.validUntil) - DateTime.toEpochMillis(second.observedAt)).toBe(3_600_000);
    }),
  );

  it.effect('decodes the payload closed and ignores browser transport headers', () =>
    Effect.gen(function* decodeClosedPayload() {
      const assertion = yield* makeAssertion();
      const harness = makeReadRuntime();
      const runtime = yield* mountRuntime(assertion, harness.readRuntime);
      const [endpoint] = endpoints;
      const browserRequest = (
        body: typeof PriceGroupDefinitionRequestSchema.Encoded | Readonly<{ unknownField: string }>,
      ) =>
        new Request(`${baseUrl}${endpoint.path}`, {
          body: JSON.stringify(body),
          headers: {
            accept: 'application/json, text/plain, */*',
            'accept-encoding': 'gzip, deflate, br, zstd',
            'accept-language': 'cs-CZ,cs;q=0.9,en;q=0.8',
            authorization: `Bearer ${assertion.token}`,
            'content-type': 'application/json',
            cookie: 'better-auth.session_token=browser-session',
            origin: 'https://shell.price-group-read.test',
            referer: 'https://shell.price-group-read.test/cs/pricing',
            'sec-fetch-dest': 'empty',
            'sec-fetch-mode': 'cors',
            'sec-fetch-site': 'same-site',
            'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
            'x-correlation-id': `price-group-read-${randomUUID()}`,
          },
          method: 'POST',
        });
      const encodedPayload = yield* Schema.encodeEffect(PriceGroupDefinitionRequestSchema)(endpoint.payload);

      const accepted = yield* Effect.promise(() => handle(runtime, browserRequest(encodedPayload)));
      expect(accepted.status).toBe(200);
      expect(harness.readCount()).toBe(1);

      const rejected = yield* Effect.promise(() =>
        handle(runtime, browserRequest({ ...encodedPayload, unknownField: 'excess' })),
      );
      expect(rejected.status).toBe(400);
      const problem = yield* Effect.promise(() => rejected.json()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(RequestSchemaProblemSchema)),
      );
      expect(problem.paths).toEqual(['unknownField']);
      expect(harness.readCount()).toBe(1);
    }),
  );

  it.effect('decodes both successful endpoints through their generated clients and assembled runtime', () =>
    Effect.gen(function* decodeSuccessfulReads() {
      const assertion = yield* makeAssertion();
      const harness = makeReadRuntime();
      const runtime = yield* mountRuntime(assertion, harness.readRuntime);
      const inMemoryFetch: typeof globalThis.fetch = (input, init) => handle(runtime, new Request(input, init));
      const authorization = `Bearer ${assertion.token}`;

      const decodedDefinition = yield* executePriceGroupDefinitionWithAuthorization(
        definitionRequest,
        authorization,
        'price-group-definition-success',
        { baseUrl },
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, inMemoryFetch));
      const decodedCompatibility = yield* executeValidatePriceGroupCompatibilityWithAuthorization(
        compatibilityRequest,
        authorization,
        'price-group-compatibility-success',
        { baseUrl },
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, inMemoryFetch));

      expect(decodedDefinition).toEqual(definitionResponse);
      expect(Schema.is(PriceGroupDefinitionResponseSchema)(decodedDefinition)).toBe(true);
      expect(decodedCompatibility).toEqual(compatibilityResponse);
      expect(Schema.is(ValidatePriceGroupCompatibilityResponseSchema)(decodedCompatibility)).toBe(true);
      expect(harness.readCount()).toBe(2);
    }),
  );

  it.effect('encodes and decodes retired terminal Current at the exact boundary through the generated client', () =>
    Effect.gen(function* decodeRetiredBoundary() {
      const assertion = yield* makeAssertion();
      const harness = makeReadRuntime(retiredDefinitionResponse);
      const runtime = yield* mountRuntime(assertion, harness.readRuntime);
      const inMemoryFetch: typeof globalThis.fetch = (input, init) => handle(runtime, new Request(input, init));

      const decoded = yield* executePriceGroupDefinitionWithAuthorization(
        retiredDefinitionRequest,
        `Bearer ${assertion.token}`,
        'price-group-definition-retired-boundary',
        { baseUrl },
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, inMemoryFetch));

      expect(decoded).toEqual(retiredDefinitionResponse);
      expect(decoded).toMatchObject({
        currentEvidence: { observedAt: retirementBoundary },
        definition: { definitionRevisionId },
        identity: { lifecycle: { retiredAt: retirementBoundary, state: 'RETIRED' } },
        selection: 'CURRENT',
      });
      expect(harness.readCount()).toBe(1);
    }),
  );

  it.effect('returns sanitized 401 and module-state 403/503 Problems for both generated Read servers', () =>
    Effect.gen(function* mapCoreReadFailures() {
      const assertion = yield* makeAssertion();
      const harness = makeReadRuntime();
      const runtime = yield* mountRuntime(assertion, harness.readRuntime);
      const initialReadCount = harness.readCount();

      for (const endpoint of endpoints) {
        const readsBeforeAuthentication = harness.readCount();
        const unauthenticated = yield* Effect.promise(() => handle(runtime, requestFor(endpoint)));
        expect(unauthenticated.status).toBe(401);
        expect(unauthenticated.headers.get('www-authenticate')).toBe('Bearer');
        const authenticationProblem = yield* readProblem(unauthenticated);
        expect(Schema.is(endpoint.authenticationProblem)(authenticationProblem)).toBe(true);
        expect(authenticationProblem.status).toBe(401);
        expectSanitized(authenticationProblem, [principalId, tenantId]);
        expect(harness.readCount()).toBe(readsBeforeAuthentication);

        harness.setFailure(
          new ModuleStateDeniedError({
            code: 'module_state_denied',
            reason: 'private disabled-module state detail',
          }),
        );
        const disabled = yield* Effect.promise(() => handle(runtime, requestFor(endpoint, assertion.token)));
        expect(disabled.status).toBe(403);
        expect(disabled.headers.get('www-authenticate')).toBe(null);
        const forbiddenProblem = yield* readProblem(disabled);
        expect(Schema.is(endpoint.forbiddenProblem)(forbiddenProblem)).toBe(true);
        expect(forbiddenProblem.status).toBe(403);
        expectSanitized(forbiddenProblem, [
          'private disabled-module state detail',
          assertion.token,
          principalId,
          tenantId,
        ]);

        harness.setFailure(
          new ModuleStateCheckUnavailableError({
            code: 'module_state_check_unavailable',
            reason: 'private module-state database detail',
          }),
        );
        const unavailable = yield* Effect.promise(() => handle(runtime, requestFor(endpoint, assertion.token)));
        expect(unavailable.status).toBe(503);
        expect(unavailable.headers.get('www-authenticate')).toBe(null);
        const unavailableProblem = yield* readProblem(unavailable);
        expect(Schema.is(endpoint.unavailableProblem)(unavailableProblem)).toBe(true);
        expect(unavailableProblem).toMatchObject({ retryable: true, status: 503 });
        expectSanitized(unavailableProblem, [
          'private module-state database detail',
          assertion.token,
          principalId,
          tenantId,
        ]);
      }
      expect(harness.readCount()).toBe(initialReadCount + 4);
    }),
  );

  it.effect('maps stale evidence, currentness, and owner outages to endpoint-declared sanitized domain Problems', () =>
    Effect.gen(function* mapDomainReadFailures() {
      const assertion = yield* makeAssertion();
      const harness = makeReadRuntime();
      const runtime = yield* mountRuntime(assertion, harness.readRuntime);
      const [, compatibilityEndpoint] = endpoints;

      harness.setFailure(
        new PriceGroupExpectedCurrentConflict({
          code: 'price_group_expected_current_conflict',
          priceGroupRef,
          reason: 'private stale-evidence database detail',
        }),
      );
      const conflict = yield* Effect.promise(() => handle(runtime, requestFor(compatibilityEndpoint, assertion.token)));
      expect(conflict.status).toBe(409);
      const conflictProblem = yield* readProblem(conflict);
      const decodedConflictProblem = yield* Schema.decodeUnknownEffect(
        ValidatePriceGroupCompatibilityDomainConflictProblemSchema,
      )(conflictProblem);
      expect(decodedConflictProblem).toMatchObject({
        reasonCode: 'STALE_EXPECTED_EVIDENCE',
        status: 409,
      });
      expectSanitized(conflictProblem, [
        'private stale-evidence database detail',
        assertion.token,
        principalId,
        tenantId,
      ]);

      for (const endpoint of endpoints) {
        harness.setFailure(
          new PriceGroupCurrentnessFailure({
            candidateDefinitionRevisionIds: [definitionRevisionId],
            code: 'price_group_currentness_failure',
            priceGroupRef,
            reason: 'MULTIPLE_CURRENT_DEFINITIONS',
          }),
        );
        const currentness = yield* Effect.promise(() => handle(runtime, requestFor(endpoint, assertion.token)));
        expect(currentness.status).toBe(503);
        const currentnessProblem = yield* readProblem(currentness);
        const decodedCurrentnessProblem =
          endpoint.path === '/reads/price-group-definition'
            ? yield* Schema.decodeUnknownEffect(PriceGroupDefinitionDomainUnavailableProblemSchema)(currentnessProblem)
            : yield* Schema.decodeUnknownEffect(ValidatePriceGroupCompatibilityDomainUnavailableProblemSchema)(
                currentnessProblem,
              );
        expect(decodedCurrentnessProblem).toMatchObject({
          reasonCode: 'MULTIPLE_CURRENT_DEFINITIONS',
          retryable: true,
          status: 503,
        });
        expectSanitized(currentnessProblem, [definitionRevisionId, assertion.token, principalId, tenantId]);

        harness.setFailure(
          new PriceGroupPersistenceUnavailable({
            code: 'price_group_persistence_unavailable',
            reason: 'private owner database host detail',
            retryable: true,
          }),
        );
        const ownerOutage = yield* Effect.promise(() => handle(runtime, requestFor(endpoint, assertion.token)));
        expect(ownerOutage.status).toBe(503);
        const outageProblem = yield* readProblem(ownerOutage);
        const decodedOutageProblem =
          endpoint.path === '/reads/price-group-definition'
            ? yield* Schema.decodeUnknownEffect(PriceGroupDefinitionDomainUnavailableProblemSchema)(outageProblem)
            : yield* Schema.decodeUnknownEffect(ValidatePriceGroupCompatibilityDomainUnavailableProblemSchema)(
                outageProblem,
              );
        expect(decodedOutageProblem).toMatchObject({
          reasonCode: 'OWNER_UNAVAILABLE',
          retryable: true,
          status: 503,
        });
        expectSanitized(outageProblem, ['private owner database host detail', assertion.token, principalId, tenantId]);
      }
      expect(harness.readCount()).toBe(5);
    }),
  );

  it.effect('returns sanitized retryable 503 Problems when assertion redemption is unavailable', () =>
    Effect.gen(function* mapAuthenticationUnavailability() {
      const assertion = yield* makeAssertion();
      const harness = makeReadRuntime();
      const runtime = yield* mountRuntime(assertion, harness.readRuntime, {
        consume: () =>
          Effect.fail(
            new GatewayAssertionRedemptionUnavailableError({
              reason: 'private assertion-redemption storage detail',
            }),
          ),
      });

      for (const endpoint of endpoints) {
        const response = yield* Effect.promise(() => handle(runtime, requestFor(endpoint, assertion.token)));
        expect(response.status).toBe(503);
        expect(response.headers.get('www-authenticate')).toBe(null);
        const problem = yield* readProblem(response);
        expect(Schema.is(endpoint.unavailableProblem)(problem)).toBe(true);
        expect(problem).toMatchObject({ retryable: true, status: 503 });
        expectSanitized(problem, [
          'private assertion-redemption storage detail',
          assertion.token,
          principalId,
          tenantId,
        ]);
      }
      expect(harness.readCount()).toBe(0);
    }),
  );

  it.effect('accepts an assertion once, then rejects its replay before executing another Read', () =>
    Effect.gen(function* rejectAssertionReplay() {
      const assertion = yield* makeAssertion();
      const harness = makeReadRuntime();
      const consumed = new Set<string>();
      const runtime = yield* mountRuntime(assertion, harness.readRuntime, {
        consume: (input) =>
          Effect.suspend(() => {
            const key = `${input.issuer}\u0000${input.audience}\u0000${input.jti}`;
            if (consumed.has(key)) {
              return Effect.fail(
                new GatewayAssertionReplayError({
                  reason: 'private replay-storage conflict detail',
                }),
              );
            }
            consumed.add(key);
            return Effect.void;
          }),
      });
      const [endpoint] = endpoints;

      const accepted = yield* Effect.promise(() => handle(runtime, requestFor(endpoint, assertion.token)));
      expect(accepted.status).toBe(200);
      expect(harness.readCount()).toBe(1);

      const replayed = yield* Effect.promise(() => handle(runtime, requestFor(endpoint, assertion.token)));
      expect(replayed.status).toBe(401);
      expect(replayed.headers.get('www-authenticate')).toBe('Bearer');
      const problem = yield* readProblem(replayed);
      expect(Schema.is(endpoint.authenticationProblem)(problem)).toBe(true);
      expect(problem.status).toBe(401);
      expectSanitized(problem, ['private replay-storage conflict detail', assertion.token, principalId, tenantId]);
      expect(harness.readCount()).toBe(1);
    }),
  );

  it.live('redeems once through the production runtime constructor and real owner database layer', () =>
    Effect.gen(function* redeemThroughProductionComposition() {
      const connections = yield* loadDatabaseConnectionPair();
      const snapshot = yield* priceGroupCompositionSnapshot;
      const snapshotDocument = yield* Schema.encodeEffect(
        Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema),
      )(snapshot);
      const compositionSourceUrl = 'https://composition.price-group-read.test/active';
      const configuration = yield* ConfigProvider.ConfigProvider;
      const sourceRequests: string[] = [];
      const sourceConfiguration = Layer.mergeAll(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: compositionSourceUrl }).pipe(
            ConfigProvider.orElse(configuration),
          ),
        ),
        Layer.succeed(FetchHttpClient.Fetch, async (input, init) => {
          const request = new Request(input, init);
          expect(request.url).toBe(compositionSourceUrl);
          expect(request.method).toBe('GET');
          sourceRequests.push(request.url);
          return new Response(snapshotDocument, { headers: { 'content-type': 'application/json' } });
        }),
      );
      const assertion = yield* Effect.scoped(
        Effect.gen(function* configuredAssertion() {
          const context = yield* Layer.build(
            ActiveApplicationCompositionConfigLive.pipe(
              Layer.provide(ActiveApplicationCompositionSourceLive.pipe(Layer.provide(FetchHttpClient.layer))),
              Layer.provideMerge(sourceConfiguration),
            ),
          );
          return yield* makeProductionAssertion().pipe(Effect.provideContext(context));
        }),
      );
      const harness = makeReadRuntime();
      const readLayer = Layer.succeed(ReadRuntime, harness.readRuntime);
      const ownerApprovals = yield* unusedOwnerApprovals(snapshot);
      const actionLayer = Layer.mergeAll(
        Layer.succeed(ActionRuntime, unusedActionRuntime),
        Layer.succeedContext(ownerApprovals),
      );
      const redemptionLayer = GatewayAssertionRedemptionLive.pipe(
        Layer.provide(GatewayAssertionRedemptionDatabaseLive),
        Layer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient)),
        Layer.provide(Reactivity.layer),
        Layer.provide(Layer.succeed(DatabaseConfig, connections.runtime)),
      );
      const assembled = makePriceGroupCatalogApiRuntime(readLayer, actionLayer, redemptionLayer);
      const runtime = yield* Effect.acquireRelease(
        Effect.sync(() =>
          defineEffectBff({
            ...assembled,
            layer: assembled.layer.pipe(Layer.provide(sourceConfiguration)),
          }).createHandler(),
        ),
        (resource) => Effect.promise(() => resource.dispose()).pipe(Effect.orDie),
      );
      const [endpoint] = endpoints;

      const accepted = yield* Effect.promise(() => runtime.handler(requestFor(endpoint, assertion.token)));
      expect(accepted.status).toBe(200);
      expect(harness.readCount()).toBe(1);

      const replayed = yield* Effect.promise(() => runtime.handler(requestFor(endpoint, assertion.token)));
      expect(replayed.status).toBe(401);
      expect(replayed.headers.get('www-authenticate')).toBe('Bearer');
      const problem = yield* readProblem(replayed);
      expect(Schema.is(endpoint.authenticationProblem)(problem)).toBe(true);
      expect(problem.status).toBe(401);
      expectSanitized(problem, [assertion.token, principalId, tenantId]);
      expect(harness.readCount()).toBe(1);
      expect(sourceRequests).toEqual([compositionSourceUrl, compositionSourceUrl]);
    }),
  );

  it.effect('rejects an otherwise valid assertion for any non-exact audience before redemption or Read execution', () =>
    Effect.gen(function* rejectWrongAudience() {
      const assertion = yield* makeAssertion('price-group-catalog-shadow');
      const harness = makeReadRuntime();
      let redemptionCalls = 0;
      const runtime = yield* mountRuntime(assertion, harness.readRuntime, {
        consume: () =>
          Effect.sync(() => {
            redemptionCalls += 1;
          }),
      });
      const [endpoint] = endpoints;

      const response = yield* Effect.promise(() => handle(runtime, requestFor(endpoint, assertion.token)));
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer');
      const problem = yield* readProblem(response);
      expect(Schema.is(endpoint.authenticationProblem)(problem)).toBe(true);
      expect(problem.status).toBe(401);
      expectSanitized(problem, [assertion.token, principalId, tenantId, 'price-group-catalog-shadow']);
      expect(redemptionCalls).toBe(0);
      expect(harness.readCount()).toBe(0);
    }),
  );

  it.effect('rejects assertions for a different revision or owner release before redemption or Read execution', () =>
    Effect.gen(function* rejectWrongRelease() {
      for (const releaseClaims of [
        { compositionRevision: 'f'.repeat(64) },
        { targetBuildMarker: `${ultramodernApiMarker.buildMarker}-other` },
      ]) {
        const assertion = yield* makeAssertion('price-group-catalog', releaseClaims);
        const harness = makeReadRuntime();
        let redemptionCalls = 0;
        const runtime = yield* mountRuntime(assertion, harness.readRuntime, {
          consume: () =>
            Effect.sync(() => {
              redemptionCalls += 1;
            }),
        });
        const [endpoint] = endpoints;

        const response = yield* Effect.promise(() => handle(runtime, requestFor(endpoint, assertion.token)));
        expect(response.status).toBe(401);
        expect(response.headers.get('www-authenticate')).toBe('Bearer');
        const problem = yield* readProblem(response);
        expect(Schema.is(endpoint.authenticationProblem)(problem)).toBe(true);
        expectSanitized(problem, [assertion.token, principalId, tenantId]);
        expect(redemptionCalls).toBe(0);
        expect(harness.readCount()).toBe(0);
      }
    }),
  );
});

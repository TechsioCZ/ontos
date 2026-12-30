import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import { Effect, Redacted, Result, Schema, SchemaAST, Struct } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';
import {
  ApiKeyGatewayHeadersSchema,
  ApiKeyGatewayContextRequestSchema,
  ApiKeyGatewayReadApiGroup,
  ApiKeyGatewayReadRequestSchema,
  GatewayContextApiGroup,
  GatewayContextClaimsSchema,
  GatewayContextProtectedHeaderSchema,
  GatewayContextRequestSchema,
  GatewayContextResponseSchema,
  GatewayContextV3ClaimsSchema,
  GatewayRateLimitedProblemSchema,
  GatewayReloadRequiredProblemSchema,
  GatewayTrustedPrincipalContextSchema,
  GatewayUnavailableProblemSchema,
  STOREFRONT_ACCESS_TOKEN_USE,
  REPEATABLE_READ_SECONDS,
  STOREFRONT_SEARCH_READ_AUDIENCE,
  STOREFRONT_SEARCH_READ_TTL_SECONDS,
  STOREFRONT_SEARCH_READ_USE,
  decodeGatewayContextClaims,
  decodeSupportedGatewayContextClaims,
  demoCapabilityIssuerEntrypoints,
  gatewayContextAuthorizationEntrypoints,
  shellGatewayContextContract,
} from '../../src/gateway-context.ts';
import { issueApiKeyGatewayContext } from '../../src/gateway-context-api-key.ts';

const endpointStatuses = (
  endpoint:
    | (typeof GatewayContextApiGroup.endpoints)[keyof typeof GatewayContextApiGroup.endpoints]
    | typeof ApiKeyGatewayReadApiGroup.endpoints.readWithApiKeyGatewayContext,
) =>
  [...endpoint.error]
    // Effect's built-in HttpApiError schemas annotate the schema; the Problem schemas annotate their key.
    .map(
      (schema) =>
        Schema.resolveAnnotations(schema)?.httpApiStatus ?? Schema.resolveAnnotationsKey(schema)?.httpApiStatus,
    )
    .toSorted((left, right) => Number(left) - Number(right));

const problemTag = (schema: Schema.Top) => {
  expect(SchemaAST.isObjects(schema.ast)).toBe(true);
  const tag = SchemaAST.isObjects(schema.ast)
    ? schema.ast.propertySignatures.find(({ name }) => name === '_tag')?.type
    : undefined;
  expect(tag !== undefined && SchemaAST.isLiteral(tag)).toBe(true);
  return tag !== undefined && SchemaAST.isLiteral(tag) ? tag.literal : undefined;
};

const principal = {
  authBindingId: '70000000-0000-4000-8000-000000000001',
  authContextRef: 'better-auth-session:safe-reference',
  authMethod: 'session' as const,
  principalId: '40000000-0000-4000-8000-000000000001',
  tenantId: '30000000-0000-4000-8000-000000000001',
};

const claims = {
  aud: 'inventory-stock',
  compositionRevision: 'a'.repeat(64),
  exp: 1_700_000_300,
  iat: 1_700_000_000,
  iss: 'https://shell.example.test',
  jti: '50000000-0000-4000-8000-000000000001',
  principal,
  sub: principal.principalId,
  targetBuildMarker: 'inventory-release-2026-10-02',
  ver: 1 as const,
};

it.effect('decodes the exact versioned public assertion contract', () =>
  Effect.gen(function* testScenario1() {
    expect(yield* decodeGatewayContextClaims(claims)).toEqual(claims);
    expect(
      yield* Schema.decodeEffect(GatewayContextProtectedHeaderSchema)({
        alg: 'EdDSA',
        kid: 'current-2026-08',
        typ: 'JWT',
      }),
    ).toEqual({
      alg: 'EdDSA',
      kid: 'current-2026-08',
      typ: 'JWT',
    });
    expect(
      yield* Schema.decodeEffect(GatewayContextRequestSchema)({
        audience: 'inventory-stock',
        compositionRevision: claims.compositionRevision,
      }),
    ).toEqual({ audience: 'inventory-stock', compositionRevision: claims.compositionRevision });
    expect(
      yield* Schema.decodeEffect(GatewayContextResponseSchema)({
        apiBaseUrl: '/inventory-stock-api',
        compositionRevision: claims.compositionRevision,
        expiresAt: claims.exp,
        token: 'header.payload.signature',
      }),
    ).toEqual({
      apiBaseUrl: '/inventory-stock-api',
      compositionRevision: claims.compositionRevision,
      expiresAt: claims.exp,
      token: 'header.payload.signature',
    });
  }),
);

it.effect('requires the approved response revision and a same-origin API base path', () =>
  Effect.gen(function* responseReleaseIdentityContractTest() {
    const response = {
      apiBaseUrl: '/inventory-stock-api',
      compositionRevision: claims.compositionRevision,
      expiresAt: claims.exp,
      token: 'header.payload.signature',
    };
    const decodeResponse = Schema.decodeUnknownEffect(GatewayContextResponseSchema, { onExcessProperty: 'error' });
    for (const field of ['apiBaseUrl', 'compositionRevision'] as const) {
      expect(Result.isFailure(yield* Effect.result(decodeResponse(Struct.omit(response, [field]))))).toBe(true);
    }
    for (const apiBaseUrl of [
      '',
      'inventory-stock-api',
      'https://attacker.example/api',
      '//attacker.example/api',
      '/api?token=secret',
      '/api#fragment',
      '/ api',
    ]) {
      expect(Result.isFailure(yield* Effect.result(decodeResponse({ ...response, apiBaseUrl }))), apiBaseUrl).toBe(
        true,
      );
    }
    for (const compositionRevision of ['', 'a'.repeat(63), 'A'.repeat(64), `sha256:${'a'.repeat(64)}`]) {
      expect(Result.isFailure(yield* Effect.result(decodeResponse({ ...response, compositionRevision })))).toBe(true);
    }
    expect(
      Result.isFailure(yield* Effect.result(decodeResponse({ ...response, internalDeployment: 'must-not-pass' }))),
    ).toBe(true);
  }),
);

it.effect('rejects malformed audiences, invalid ordering, and subject mismatch', () =>
  Effect.gen(function* testScenario2() {
    expect(
      yield* Effect.flip(
        Schema.decodeEffect(GatewayContextRequestSchema)({
          audience: '',
          compositionRevision: claims.compositionRevision,
        }),
      ),
    ).toBeDefined();
    expect(yield* Effect.flip(decodeGatewayContextClaims({ ...claims, exp: claims.iat }))).toBeDefined();
    expect(yield* Effect.flip(decodeGatewayContextClaims({ ...claims, exp: claims.iat + 301 }))).toBeDefined();
    expect(
      yield* Effect.flip(
        decodeGatewayContextClaims({
          ...claims,
          sub: '60000000-0000-4000-8000-000000000001',
        }),
      ),
    ).toBeDefined();
    expect(
      yield* Effect.flip(
        decodeGatewayContextClaims({
          ...claims,
          principal: { ...principal, trustedStorefrontId: 'payload-storefront' },
        }),
      ),
    ).toBeDefined();
    expect(
      yield* Effect.flip(
        Schema.decodeUnknownEffect(GatewayContextRequestSchema, { onExcessProperty: 'error' })({
          audience: 'inventory-stock',
          compositionRevision: claims.compositionRevision,
          trustedStorefrontId: 'payload-storefront',
        }),
      ),
    ).toBeDefined();
  }),
);

it.effect('requires the approved composition and target release in every assertion', () =>
  Effect.gen(function* releaseIdentityContractTest() {
    const { compositionRevision: _compositionRevision, ...withoutRevision } = claims;
    const { targetBuildMarker: _targetBuildMarker, ...withoutTargetRelease } = claims;
    expect(yield* Effect.flip(decodeGatewayContextClaims(withoutRevision))).toBeDefined();
    expect(yield* Effect.flip(decodeGatewayContextClaims(withoutTargetRelease))).toBeDefined();

    for (const compositionRevision of [
      '',
      'a'.repeat(63),
      'a'.repeat(65),
      'A'.repeat(64),
      'g'.repeat(64),
      `sha256:${'a'.repeat(64)}`,
    ]) {
      expect(
        yield* Effect.flip(decodeGatewayContextClaims({ ...claims, compositionRevision })),
        compositionRevision,
      ).toBeDefined();
    }
    expect(yield* decodeGatewayContextClaims({ ...claims, targetBuildMarker: 'a'.repeat(200) })).toEqual({
      ...claims,
      targetBuildMarker: 'a'.repeat(200),
    });
    for (const targetBuildMarker of ['', 'a'.repeat(201), ' ', ' release', 'release ']) {
      expect(yield* Effect.flip(decodeGatewayContextClaims({ ...claims, targetBuildMarker }))).toBeDefined();
    }
  }),
);

it.effect('requires a valid pinned composition when requesting an assertion', () =>
  Effect.gen(function* requestedCompositionContractTest() {
    expect(
      yield* Effect.flip(Schema.decodeUnknownEffect(GatewayContextRequestSchema)({ audience: 'inventory-stock' })),
    ).toBeDefined();
    for (const compositionRevision of ['', 'a'.repeat(63), 'A'.repeat(64), `sha256:${'a'.repeat(64)}`]) {
      expect(
        yield* Effect.flip(
          Schema.decodeEffect(GatewayContextRequestSchema)({ audience: 'inventory-stock', compositionRevision }),
        ),
      ).toBeDefined();
    }
  }),
);

it.effect('rejects credential, display, authorization, Action, and business claim expansion', () =>
  Effect.gen(function* testScenario3() {
    const forbiddenFields = [
      'email',
      'displayName',
      'credential',
      'rawApiKey',
      'providerKeyId',
      'keyId',
      'cookie',
      'sessionToken',
      'actionKey',
      'permission',
      'policyDecision',
      'businessPayload',
    ] as const;

    for (const field of forbiddenFields) {
      expect(
        yield* Effect.flip(decodeGatewayContextClaims({ ...claims, [field]: 'must-not-pass' })),
        field,
      ).toBeDefined();
    }
    expect(
      yield* Effect.flip(
        decodeGatewayContextClaims({
          ...claims,
          principal: { ...principal, email: 'must-not-pass@example.test' },
        }),
      ),
    ).toBeDefined();
  }),
);

it('schemas publish only the required public field names', () => {
  expect(GatewayTrustedPrincipalContextSchema).toBe(TrustedPrincipalContextSchema);
  expect(Object.keys(GatewayContextClaimsSchema.fields).toSorted()).toEqual([
    'aud',
    'compositionRevision',
    'exp',
    'iat',
    'iss',
    'jti',
    'principal',
    'sub',
    'targetBuildMarker',
    'ver',
  ]);
  expect(Object.keys(GatewayContextProtectedHeaderSchema.fields).toSorted()).toEqual(['alg', 'kid', 'typ']);
});

it('classifies every Shell token-issuing endpoint as a capability issuer with its credential', () => {
  // Main's gateway issuers stay in main's array; the demo's are classified beside them.
  expect(gatewayContextAuthorizationEntrypoints.map(({ entrypointKey }) => entrypointKey)).toEqual([
    'shell.gateway-context.issue.delegated',
    'shell.gateway-context.issue.session',
    'shell.gateway-context.issue.api-key',
    'shell.gateway-context.issue.storefront-client-token',
  ]);
  const issuers = [...gatewayContextAuthorizationEntrypoints, ...demoCapabilityIssuerEntrypoints];
  expect(
    issuers.map(({ authorization, entrypointKey, path }) => ({
      credential: authorization.credential,
      entrypointKey,
      path,
    })),
  ).toEqual([
    {
      credential: 'api_key',
      entrypointKey: 'shell.gateway-context.issue.delegated',
      path: '/shell-super-app-api/auth/delegated/gateway-context',
    },
    {
      credential: 'session',
      entrypointKey: 'shell.gateway-context.issue.session',
      path: '/shell-super-app-api/auth/gateway-context',
    },
    {
      credential: 'api_key',
      entrypointKey: 'shell.gateway-context.issue.api-key',
      path: '/shell-super-app-api/auth/api-key/gateway-context',
    },
    {
      credential: 'api_key',
      entrypointKey: 'shell.gateway-context.issue.storefront-client-token',
      path: '/shell-super-app-api/auth/oauth2/token',
    },
    {
      credential: 'api_key',
      entrypointKey: 'shell.gateway-read.issue.api-key',
      path: '/shell-super-app-api/auth/api-key/gateway-read',
    },
    {
      credential: 'session',
      entrypointKey: 'shell.gateway-contexts.issue.session',
      path: '/shell-super-app-api/auth/gateway-contexts',
    },
  ]);
  for (const entrypoint of issuers) {
    expect(entrypoint.authorization.kind).toBe('capability_issuance');
    expect(entrypoint.surface).toBe('capability_issuance');
    expect(entrypoint.owner).toBe(shellGatewayContextContract.ownerId);
    expect(entrypoint.deployment).toBe(shellGatewayContextContract.ownerId);
  }
});

it('publishes the exact API-key credential boundary and failure statuses', () => {
  expect(Object.keys(ApiKeyGatewayHeadersSchema.fields)).toEqual(['x-api-key']);
  expect(endpointStatuses(GatewayContextApiGroup.endpoints.issueApiKeyGatewayContext)).toEqual([
    400, 401, 403, 409, 429, 500, 503,
  ]);
});

it('declares the delegated module-to-module issuer beside the session, API-key and whole-body read endpoints', () => {
  expect(Object.keys(GatewayContextApiGroup.endpoints).toSorted()).toEqual([
    'issueApiKeyGatewayContext',
    'issueDelegatedGatewayContext',
    'issueGatewayContext',
  ]);
  // The whole-body read relay is its own group; its route is unchanged.
  expect(Object.keys(ApiKeyGatewayReadApiGroup.endpoints)).toEqual(['readWithApiKeyGatewayContext']);
  expect(ApiKeyGatewayReadApiGroup.endpoints.readWithApiKeyGatewayContext.path).toBe('/auth/api-key/gateway-read');
  expect(ApiKeyGatewayReadApiGroup.endpoints.readWithApiKeyGatewayContext.method).toBe('POST');
  expect(GatewayContextApiGroup.endpoints.issueDelegatedGatewayContext.path).toBe('/auth/delegated/gateway-context');
  expect(endpointStatuses(GatewayContextApiGroup.endpoints.issueDelegatedGatewayContext)).toEqual([
    400, 401, 403, 409, 429, 500, 503,
  ]);
});

it('preserves migrated gateway Problem Details shapes and ordered endpoint membership', () => {
  const rateLimited = {
    _tag: 'GatewayRateLimitedProblem',
    detail: 'Retry after the published delay.',
    retryAfterSeconds: 30,
    status: 429,
    title: 'Gateway rate limited',
    type: 'https://ontos.dev/problems/gateway-rate-limited',
  } as const;
  const unavailable = {
    _tag: 'GatewayUnavailableProblem',
    detail: 'The gateway is temporarily unavailable.',
    retryable: true,
    status: 503,
    title: 'Gateway unavailable',
    type: 'https://ontos.dev/problems/gateway-unavailable',
  } as const;
  const reloadRequired = {
    _tag: 'GatewayReloadRequiredProblem',
    detail: 'Reload to select the approved composition.',
    reloadRequired: true,
    status: 409,
    title: 'Gateway reload required',
    type: 'https://ontos.dev/problems/gateway-reload-required',
  } as const;
  const decodedRateLimited = Schema.decodeSync(GatewayRateLimitedProblemSchema)(rateLimited);
  expect(Schema.is(GatewayRateLimitedProblemSchema)(decodedRateLimited)).toBe(true);
  expect(Struct.omit(decodedRateLimited, ['_tag'])).toEqual(Struct.omit(rateLimited, ['_tag']));
  const decodedUnavailable = Schema.decodeSync(GatewayUnavailableProblemSchema)(unavailable);
  expect(Schema.is(GatewayUnavailableProblemSchema)(decodedUnavailable)).toBe(true);
  expect(Struct.omit(decodedUnavailable, ['_tag'])).toEqual(Struct.omit(unavailable, ['_tag']));
  const decodedReloadRequired = Schema.decodeSync(GatewayReloadRequiredProblemSchema)(reloadRequired);
  expect(Schema.is(GatewayReloadRequiredProblemSchema)(decodedReloadRequired)).toBe(true);
  expect(Struct.omit(decodedReloadRequired, ['_tag'])).toEqual(Struct.omit(reloadRequired, ['_tag']));
  expect(() =>
    Schema.decodeUnknownSync(GatewayReloadRequiredProblemSchema)({ ...reloadRequired, reloadRequired: false }),
  ).toThrow();
  expect(() =>
    Schema.decodeUnknownSync(GatewayRateLimitedProblemSchema, {
      onExcessProperty: 'error',
    })({
      ...rateLimited,
      internalDiagnostic: 'must-not-pass',
    }),
  ).toThrow();
  const actual = [...GatewayContextApiGroup.endpoints.issueApiKeyGatewayContext.error];
  expect(actual.map(problemTag)).toEqual([
    'GatewayAuthenticationRequiredProblem',
    'GatewayAudienceInvalidProblem',
    'GatewayReloadRequiredProblem',
    'GatewayForbiddenProblem',
    'GatewayRateLimitedProblem',
    'GatewayUnavailableProblem',
    'GatewayInternalProblem',
  ]);
});

it.effect('issues API-key gateway context through the server-only credential boundary', () =>
  Effect.gen(function* apiKeyGatewayContextClientTest() {
    const requests: Request[] = [];
    const fakeFetch: typeof fetch = (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      expect(request.url).toBe('https://shell.example.test/shell-super-app-api/auth/api-key/gateway-context');
      return Promise.resolve(
        Response.json({
          apiBaseUrl: '/payment-term-catalog-api',
          compositionRevision: claims.compositionRevision,
          expiresAt: claims.exp,
          token: 'fresh-signed-assertion',
        }),
      );
    };

    const response = yield* issueApiKeyGatewayContext(
      {
        audience: 'payment-term-catalog',
        compositionRevision: claims.compositionRevision,
        legalEntityId: '20000000-0000-4000-8000-000000000001',
      },
      {
        apiKey: Redacted.make('server-owned-api-key'),
        baseUrl: new URL('https://shell.example.test/shell-super-app-api'),
        requestCorrelation: 'catalog-credential-correlation',
      },
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, fakeFetch));

    expect(response).toEqual({
      apiBaseUrl: '/payment-term-catalog-api',
      compositionRevision: claims.compositionRevision,
      expiresAt: claims.exp,
      token: 'fresh-signed-assertion',
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers.get('x-api-key')).toBe('server-owned-api-key');
    expect(requests[0]?.headers.get('x-correlation-id')).toBe('catalog-credential-correlation');
    expect(requests[0]?.headers.get('cookie')).toBeNull();
    expect(requests[0]?.headers.get('authorization')).toBeNull();
    expect(yield* Effect.promise(() => requests[0]?.json() ?? Promise.resolve())).toEqual({
      audience: 'payment-term-catalog',
      compositionRevision: claims.compositionRevision,
      legalEntityId: '20000000-0000-4000-8000-000000000001',
    });
  }),
);

it('lets server API keys bind the active revision without weakening session revision pinning', () => {
  const payload = { audience: 'merchandise' };
  expect(Schema.decodeSync(ApiKeyGatewayContextRequestSchema)(payload)).toEqual(payload);
  expect(() => Schema.decodeUnknownSync(GatewayContextRequestSchema)(payload)).toThrow();
  expect(() =>
    Schema.decodeSync(ApiKeyGatewayContextRequestSchema)({ ...payload, compositionRevision: 'bad' }),
  ).toThrow();
});

it('declares the combined gateway protocol as whole-body JSON bytes rather than a shared owner DTO', () => {
  const decode = Schema.decodeUnknownSync(ApiKeyGatewayReadRequestSchema);
  const payload = new TextEncoder().encode(
    '{"audience":"merchandise","query":{"view":{"storefront":true}},"readName":"records"}',
  );
  expect(decode(payload)).toBe(payload);
  expect(() => decode({ audience: 'merchandise', query: {}, readName: 'records' })).toThrow();
  expect(() => decode(new TextDecoder().decode(payload))).toThrow();
  expect(endpointStatuses(ApiKeyGatewayReadApiGroup.endpoints.readWithApiKeyGatewayContext)).toEqual([
    400, 400, 401, 403, 409, 429, 500, 503,
  ]);
});

it.effect('isolates API-key transport options between concurrent requests', () =>
  Effect.gen(function* isolatedApiKeyGatewayTransport() {
    const requests: Request[] = [];
    const fakeFetch: typeof fetch = (input, init) => {
      requests.push(new Request(input, init));
      return Promise.resolve(
        Response.json({
          apiBaseUrl: '/payment-term-catalog-api',
          compositionRevision: claims.compositionRevision,
          expiresAt: claims.exp,
          token: 'fresh-signed-assertion',
        }),
      );
    };
    const targets = [
      { apiKey: 'first-key', baseUrl: 'https://first.example.test', requestCorrelation: 'first-request' },
      { apiKey: 'second-key', baseUrl: 'https://second.example.test', requestCorrelation: 'second-request' },
    ];
    yield* Effect.forEach(
      targets,
      (target) =>
        issueApiKeyGatewayContext(
          { audience: 'payment-term-catalog' },
          { ...target, apiKey: Redacted.make(target.apiKey) },
        ),
      { concurrency: 'unbounded' },
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, fakeFetch));
    expect(requests).toHaveLength(targets.length);
    for (const target of targets) {
      const request = requests.find((candidate) => new URL(candidate.url).origin === target.baseUrl);
      expect(request?.headers.get('x-api-key')).toBe(target.apiKey);
      expect(request?.headers.get('x-correlation-id')).toBe(target.requestCorrelation);
      expect(request?.headers.get('cookie')).toBeNull();
      expect(request?.headers.get('authorization')).toBeNull();
    }
  }),
);
const delegatedPrincipal = { ...principal, authenticationNamespaceId: 'test.third-provider.realm' };
const actor = {
  appId: 'commerce-market-catalog',
  buildMarker: 'market-release-2026-11-04',
  principalId: '90000000-0000-4000-8000-000000000001',
};
const delegatedClaims = {
  ...claims,
  act: actor,
  aud: 'party-registry',
  principal: delegatedPrincipal,
  ver: 3 as const,
};

it.effect('decodes version 3 claims that name the calling module as act beside the subject', () =>
  Effect.gen(function* delegatedClaimsContractTest() {
    expect(
      yield* Schema.decodeUnknownEffect(GatewayContextV3ClaimsSchema, { onExcessProperty: 'error' })(delegatedClaims),
    ).toEqual(delegatedClaims);
    expect(yield* decodeSupportedGatewayContextClaims(delegatedClaims)).toEqual(delegatedClaims);
  }),
);

it.effect('rejects version 3 claims whose actor is the subject, malformed, missing, or extended', () =>
  Effect.gen(function* delegatedActorContractTest() {
    const invalidClaims: readonly unknown[] = [
      { ...delegatedClaims, act: { ...actor, principalId: principal.principalId } },
      { ...delegatedClaims, act: { ...actor, appId: 'Commerce Market' } },
      { ...delegatedClaims, act: { ...actor, buildMarker: '' } },
      { ...delegatedClaims, act: { ...actor, buildMarker: ' market-release ' } },
      { ...delegatedClaims, act: { ...actor, principalId: 'not-a-uuid' } },
      { ...delegatedClaims, act: { ...actor, displayName: 'must-not-pass' } },
      Struct.omit(delegatedClaims, ['act']),
      { ...delegatedClaims, principal },
      { ...delegatedClaims, operationKey: 'party.registry.api.party-detail' },
      { ...delegatedClaims, sub: '60000000-0000-4000-8000-000000000001' },
      { ...delegatedClaims, exp: claims.iat + 301 },
    ];
    for (const invalid of invalidClaims) {
      expect(yield* Effect.flip(decodeSupportedGatewayContextClaims(invalid))).toBeDefined();
    }
  }),
);

it.effect('admits a storefront search read only for Commerce Search, one Storefront Client and five seconds', () =>
  Effect.gen(function* storefrontSearchReadContractTest() {
    const storefrontClient = {
      ...delegatedPrincipal,
      authMethod: 'api_key' as const,
      legalEntityId: '30000000-0000-4000-8000-000000000001',
      trustedStorefrontId: 'shop-b2c',
    };
    const searchRead = {
      ...delegatedClaims,
      act: { ...actor, appId: 'commerce-storefront-api' },
      aud: STOREFRONT_SEARCH_READ_AUDIENCE,
      exp: claims.iat + STOREFRONT_SEARCH_READ_TTL_SECONDS,
      principal: storefrontClient,
      readUse: STOREFRONT_SEARCH_READ_USE,
    };
    expect(yield* decodeSupportedGatewayContextClaims(searchRead)).toEqual(searchRead);
    // An assertion Commerce Search delegates onward from it keeps that interval, and is no search read itself.
    expect(yield* decodeSupportedGatewayContextClaims(Struct.omit(searchRead, ['readUse']))).toBeDefined();
    const { trustedStorefrontId: _storefront, ...withoutStorefront } = storefrontClient;
    for (const invalid of [
      { ...searchRead, exp: claims.iat + STOREFRONT_SEARCH_READ_TTL_SECONDS + 1 },
      { ...searchRead, exp: claims.iat + 300 },
      { ...searchRead, aud: 'party-registry' },
      { ...searchRead, principal: { ...storefrontClient, authMethod: 'session' as const } },
      { ...searchRead, principal: withoutStorefront },
      { ...searchRead, readUse: 'storefront_search_write' },
    ]) {
      expect(yield* Effect.flip(decodeSupportedGatewayContextClaims(invalid))).toBeDefined();
    }
  }),
);

it.effect('admits a repeatable read only within its own plain delegated assertion', () =>
  Effect.gen(function* repeatableReadContractTest() {
    const repeatable = { ...delegatedClaims, repeatableReadUntil: claims.iat + REPEATABLE_READ_SECONDS };
    expect(yield* decodeSupportedGatewayContextClaims(repeatable)).toEqual(repeatable);
    for (const invalid of [
      { ...repeatable, repeatableReadUntil: claims.iat },
      { ...repeatable, repeatableReadUntil: delegatedClaims.exp + 1 },
      { ...claims, repeatableReadUntil: claims.iat + REPEATABLE_READ_SECONDS },
    ]) {
      expect(yield* Effect.flip(decodeSupportedGatewayContextClaims(invalid))).toBeDefined();
    }
  }),
);

it.effect('keeps version 1 and version 2 assertions decodable and refuses an actor on them', () =>
  Effect.gen(function* supportedVersionsContractTest() {
    const external = { ...claims, principal: delegatedPrincipal, ver: 2 as const };
    expect(yield* decodeSupportedGatewayContextClaims(claims)).toEqual(claims);
    expect(yield* decodeSupportedGatewayContextClaims(external)).toEqual(external);
    expect(yield* Effect.flip(decodeSupportedGatewayContextClaims({ ...claims, act: actor }))).toBeDefined();
    expect(yield* Effect.flip(decodeSupportedGatewayContextClaims({ ...external, act: actor }))).toBeDefined();
  }),
);

const storefrontPrincipal = {
  ...principal,
  authenticationNamespaceId: 'ontos.identity.better-auth.v1',
  authMethod: 'api_key' as const,
  legalEntityId: '20000000-0000-4000-8000-000000000001',
  trustedStorefrontId: 'storefront-a',
  trustedStorefrontResourceId: '80000000-0000-4000-8000-000000000001',
};

it.effect('refuses a storefront access token that names no Storefront registration', () =>
  Effect.gen(function* registrationRequired() {
    const token = {
      ...claims,
      aud: 'commerce-storefront-api',
      principal: storefrontPrincipal,
      tokenUse: STOREFRONT_ACCESS_TOKEN_USE,
      ver: 2 as const,
    };
    expect((yield* decodeSupportedGatewayContextClaims(token)).principal).toEqual(storefrontPrincipal);
    const { trustedStorefrontResourceId: _registration, ...unregistered } = storefrontPrincipal;
    expect(
      yield* Effect.flip(decodeSupportedGatewayContextClaims({ ...token, principal: unregistered })),
    ).toBeDefined();
  }),
);

it.effect('holds a Storefront registration only beside its Storefront', () =>
  Effect.gen(function* registrationBesideStorefront() {
    const { trustedStorefrontId: _storefront, ...registrationOnly } = storefrontPrincipal;
    expect(
      yield* Effect.flip(Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)(registrationOnly)),
    ).toBeDefined();
  }),
);

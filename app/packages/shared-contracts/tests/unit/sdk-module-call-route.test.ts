import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import {
  RegisteredGatewayRouteScopeSchema,
  readVerifiedGatewayWorkload,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { ModuleCallRoute, RouteAnswerSchema } from '@app/core-runtime/execution/module-call-route';
import { RequestDeadline } from '@app/core-runtime/execution/request-deadline';
import type { CallRouteRequest, RouteAnswer, SelectedCaller } from '@app/core-runtime/execution/module-call-route';
import { callOkSchema, declaredCall, moduleOperation } from '@app/core-runtime/sdk';
import type { RequestExecution } from '@app/core-runtime/sdk';
import { SHELL_HOST_APP_ID, coreOperations } from '@app/core-runtime/sdk/core';
import { Clock, Effect, Fiber, Layer, Match, Option, Predicate, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientError, HttpClientResponse } from 'effect/http';
import type { HttpClientRequest } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { KernelCallsLive } from '../../../core-runtime/src/execution/call.ts';
import { CallRequirements } from '../../../core-runtime/src/execution/call-requirements.ts';
import { CoreCallRoute } from '../../../core-runtime/src/execution/core-call-route.ts';
import { KernelCalls } from '../../../core-runtime/src/execution/kernel-calls.ts';
import { GatewayDelegationSourceError } from '../../src/gateway-context-server.ts';
import type { GatewayDelegationRequest } from '../../src/gateway-context-server.ts';
import { makeModuleCallRoute, operationUrl } from '../../src/sdk-module-call-route.ts';

/**
 * The governed HTTP route of `call`: the gateway delegation for the selected caller, the admitted
 * revision, the governed headers and the provider's answer as a route observation.
 */

const revision = 'a'.repeat(64);
const principalId = '10000000-0000-4000-8000-000000000001';
const principal = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authBindingId: '40000000-0000-4000-8000-000000000001',
  authContextRef: 'better-auth-session:sdk-module-call-route',
  authMethod: 'session',
  principalId,
  tenantId: '30000000-0000-4000-8000-000000000001',
});
const provider = {
  entrypointKey: 'commerce.customer-context.api.subject-restrictions',
  moduleId: 'commerce.customer-context',
  schemaVersion: '1',
};
const operation = moduleOperation({
  kind: 'read',
  path: '/reads/subject-restrictions',
  provider,
  request: Schema.Struct({ subject: Schema.String }),
  response: Schema.Struct({ ok: Schema.Boolean }),
});
const requirementKey = 'commerce.market-catalog.requirement.subject';
const declarationKey = 'commerce.market-catalog.subject.read';
const asPerson: SelectedCaller = { kind: 'person', legalEntityScope: 'subject' };

const [answeredSchema, problemSchema, unreachableSchema] = RouteAnswerSchema.members;
const isAnswered = Schema.is(answeredSchema);
const isProblem = Schema.is(problemSchema);
const isUnreachable = Schema.is(unreachableSchema);

const requestOf = (caller: SelectedCaller, admittedRevision: string): CallRouteRequest => ({
  caller,
  encodedInput: { subject: 'S-1' },
  execution: {
    callerSource: { _tag: 'RequestPrincipal', principal },
    facts: {
      compositionRevision: admittedRevision,
      identity: { _tag: 'Request', via: 'person' },
      operationKey: 'commerce.market-catalog.api.verify-market-eligibility-v1',
      owningModuleKey: 'commerce.market-catalog',
    },
    scope: { ...principal, correlationId: 'correlation-route', traceId: 'trace-route' },
  },
  operation,
  requirement: {
    callers: [],
    compositionRevision: revision,
    consumerAppId: 'commerce-market-catalog',
    provider,
    providerAppId: 'commerce-customer-context',
    requirementKey,
  },
});

const nativeRouteScope = Schema.decodeUnknownSync(RegisteredGatewayRouteScopeSchema)({
  legalEntityId: '30000000-0000-4000-8000-000000000002',
  nativeReadReceiver: {
    bindingIncarnation: '40000000-0000-4000-8000-000000000001',
    enrollmentLegalEntityId: '30000000-0000-4000-8000-000000000002',
    originalPrincipalId: '10000000-0000-4000-8000-000000000002',
    originalWorkloadBindingIncarnation: '40000000-0000-4000-8000-000000000002',
    originalWorkloadKey: 'integration.symmy-customer-export',
    requestHash: 'b'.repeat(64),
    workloadKey: 'commerce.customer-context.customer-export',
  },
  operations: [{ entrypointKey: 'commerce.customer-context.api.customer-profile-export-page', schemaVersion: '1' }],
  principalId,
  routeId: '40000000-0000-4000-8000-000000000003',
  routeKey: 'adminCustomerExport',
  routeRevision: '1',
  sourceRouteId: '40000000-0000-4000-8000-000000000003',
  sourceRouteRevision: '1',
  tenantId: principal.tenantId,
});
const nativePrincipal = trustVerifiedGatewayPrincipalContext(
  Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authContextRef: `job:integration.symmy.route-read:run:${nativeRouteScope.routeId}`,
    authMethod: 'system',
    principalId,
    tenantId: principal.tenantId,
  }),
  revision,
  { assertion: Redacted.make('fixture-signed-source-proof'), audience: 'commerce-customer-context' },
  undefined,
  undefined,
  nativeRouteScope,
  undefined,
  undefined,
  'native_company',
);
const nativeRequest: CallRouteRequest = {
  ...requestOf(
    { declarationKey: 'party.registry.customer-profile-export.read', kind: 'registered', legalEntityScope: 'subject' },
    revision,
  ),
  execution: {
    callerSource: { _tag: 'RequestPrincipal', principal: nativePrincipal },
    facts: {
      compositionRevision: revision,
      identity: { _tag: 'Request', via: 'system' },
      operationKey: 'commerce.customer-context.api.customer-profile-export-page',
      owningModuleKey: 'commerce.customer-context',
    },
    scope: { ...nativePrincipal, correlationId: 'correlation-route', traceId: 'trace-route' },
  },
};

interface Sent {
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly method: string;
  readonly url: string;
}

interface Script {
  readonly delegationFails?: boolean;
  /** `none` is a transport failure. */
  readonly response?: Option.Option<Response>;
}

const delegated = {
  apiBaseUrl: 'https://shell.example.test/modules/commerce-customer-context/build-1/customer-context-api',
  authorization: 'Bearer delegated-token' as const,
  compositionRevision: revision,
};

const bodyTextOf = (outgoing: HttpClientRequest.HttpClientRequest): string =>
  Predicate.hasProperty(outgoing.body, 'body') && Predicate.isUint8Array(outgoing.body.body)
    ? new TextDecoder().decode(outgoing.body.body)
    : '';

/** The scope an `Assertion` relays, or none for another subject. */
const assertedScopeOf = (delegation: GatewayDelegationRequest | undefined) =>
  Option.getOrUndefined(
    Option.flatMap(Option.fromUndefinedOr(delegation), ({ subject }) =>
      Match.value(subject).pipe(
        Match.tag('Assertion', ({ scope }) => Option.some(scope)),
        Match.orElse(() => Option.none()),
      ),
    ),
  );

/** The fields of a `RegisteredAssertion`, or none for another subject. */
const registeredOf = (delegation: GatewayDelegationRequest | undefined) =>
  Option.getOrUndefined(
    Option.flatMap(Option.fromUndefinedOr(delegation), ({ subject }) =>
      Match.value(subject).pipe(
        Match.tag('RegisteredAssertion', ({ _tag: _subjectKind, ...fields }) => Option.some(fields)),
        Match.orElse(() => Option.none()),
      ),
    ),
  );

/** Sends one request through the real route over a scripted delegation and HTTP client. */
const sendWith = (script: Script, request: CallRouteRequest) => {
  const delegations: GatewayDelegationRequest[] = [];
  const sent: Sent[] = [];
  const delegation = {
    acquire: (input: GatewayDelegationRequest) => {
      delegations.push(input);
      return script.delegationFails === true
        ? Effect.fail(new GatewayDelegationSourceError({ reason: 'no scope' }))
        : Effect.succeed(delegated);
    },
  };
  const http = HttpClient.make((outgoing, url) => {
    sent.push({
      body: bodyTextOf(outgoing),
      headers: outgoing.headers,
      method: outgoing.method,
      url: url.toString(),
    });
    return Option.match(script.response ?? Option.some(Response.json({ ok: true })), {
      onNone: () =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ description: 'connection refused', request: outgoing }),
          }),
        ),
      onSome: (value) => Effect.succeed(HttpClientResponse.fromWeb(outgoing, value)),
    });
  });
  return makeModuleCallRoute(delegation).pipe(
    Effect.flatMap((route) => route.send(request)),
    Effect.provideService(HttpClient.HttpClient, http),
    Effect.map((answer: RouteAnswer) => ({ answer, delegations, sent })),
  );
};

it('joins the delegated API base path and the operation path', () => {
  expect(operationUrl('https://gw.test/modules/a/b/api', '/reads/x').toString()).toBe(
    'https://gw.test/modules/a/b/api/reads/x',
  );
  expect(operationUrl('https://gw.test/api/', '/reads/x').toString()).toBe('https://gw.test/api/reads/x');
});

it.effect('relays a person as an Assertion and sends the governed headers', () =>
  Effect.gen(function* person() {
    const { answer, delegations, sent } = yield* sendWith({}, requestOf(asPerson, revision));
    expect(isAnswered(answer)).toBe(true);
    expect(answer).toMatchObject({ encoded: { ok: true } });
    expect(delegations).toHaveLength(1);
    expect(delegations[0]).toMatchObject({
      audience: 'commerce-customer-context',
      callingAppId: 'commerce-market-catalog',
      legalEntityScope: 'subject',
      requestCorrelation: 'correlation-route',
    });
    expect(assertedScopeOf(delegations[0])).toBe(principal);
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]?.body ?? '')).toEqual({ subject: 'S-1' });
    expect(sent[0]).toMatchObject({
      method: 'POST',
      url: 'https://shell.example.test/modules/commerce-customer-context/build-1/customer-context-api/reads/subject-restrictions',
    });
    expect(sent[0]?.headers).toMatchObject({
      authorization: 'Bearer delegated-token',
      'x-correlation-id': 'correlation-route',
      'x-ontos-composition-revision': revision,
      'x-trace-id': 'trace-route',
    });
    expect(sent[0]?.headers).not.toHaveProperty('idempotency-key');
  }),
);

it.effect('tells the provider how long the request it serves is still awaited, at most its own exchange bound', () =>
  Effect.gen(function* deadline() {
    const unbounded = yield* sendWith({}, requestOf(asPerson, revision));
    expect(unbounded.sent[0]?.headers).toMatchObject({ 'x-ontos-deadline-ms': '20000' });
    const now = yield* Clock.currentTimeMillis;
    const bounded = yield* sendWith({}, requestOf(asPerson, revision)).pipe(
      Effect.provideService(RequestDeadline, Option.some(now + 3000)),
    );
    expect(bounded.sent[0]?.headers).toMatchObject({ 'x-ontos-deadline-ms': '3000' });
  }),
);

it.effect('relays the requester to the Shell host for a Core operation it hosts, at the operation path', () =>
  Effect.gen(function* hosted() {
    const request: CallRouteRequest = {
      ...requestOf({ kind: 'person', legalEntityScope: 'subject' }, revision),
      encodedInput: { mediaAssetRefs: [] },
      operation: coreOperations.assetCurrent,
      requirement: {
        callers: [{ kind: 'person', legalEntityScope: 'subject' }],
        compositionRevision: revision,
        consumerAppId: 'catalog',
        provider: coreOperations.assetCurrent.provider,
        providerAppId: SHELL_HOST_APP_ID,
        requirementKey: 'commerce.catalog.requirement.core-media-current',
      },
    };
    const shellBase = { ...delegated, apiBaseUrl: 'https://shell.example.test/shell-super-app-api' };
    const delegations: GatewayDelegationRequest[] = [];
    const sent: Sent[] = [];
    const route = yield* makeModuleCallRoute({
      acquire: (input: GatewayDelegationRequest) => {
        delegations.push(input);
        return Effect.succeed(shellBase);
      },
    }).pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((outgoing, url) => {
          sent.push({
            body: bodyTextOf(outgoing),
            headers: outgoing.headers,
            method: outgoing.method,
            url: url.toString(),
          });
          return Effect.succeed(HttpClientResponse.fromWeb(outgoing, Response.json({ entries: [] })));
        }),
      ),
    );
    const answer = yield* route.send(request);
    expect(isAnswered(answer)).toBe(true);
    // The audience is the Shell deployment, the subject is the requester's own verified scope, never a service's.
    expect(delegations).toHaveLength(1);
    expect(delegations[0]).toMatchObject({
      audience: SHELL_HOST_APP_ID,
      callingAppId: 'catalog',
      legalEntityScope: 'subject',
    });
    expect(assertedScopeOf(delegations[0])).toBe(principal);
    expect(sent[0]).toMatchObject({
      method: 'POST',
      url: 'https://shell.example.test/shell-super-app-api/core/operations/asset-current',
    });
    expect(sent[0]?.headers).toMatchObject({ authorization: 'Bearer delegated-token' });
  }),
);

it.effect('builds a RegisteredAssertion with the requirement, the pinned principal and the recovery hash', () =>
  Effect.gen(function* registered() {
    const pinned = yield* sendWith(
      {},
      requestOf(
        {
          declarationKey,
          expectedPrincipalId: principalId,
          kind: 'registered',
          legalEntityScope: 'tenant',
          recoveryRequestHash: 'f'.repeat(64),
        },
        revision,
      ),
    );
    expect(pinned.delegations[0]?.legalEntityScope).toBe('tenant');
    expect(registeredOf(pinned.delegations[0])).toEqual({
      declarationKey,
      expectedPrincipalId: principalId,
      operationRequirementKey: requirementKey,
      recoveryRequestHash: 'f'.repeat(64),
      scope: principal,
    });
    const plain = yield* sendWith(
      {},
      requestOf({ declarationKey, kind: 'registered', legalEntityScope: 'subject' }, revision),
    );
    expect(registeredOf(plain.delegations[0])).toEqual({
      declarationKey,
      operationRequirementKey: requirementKey,
      scope: principal,
    });
  }),
);

it.effect('keeps verified native Read custody and hashes exactly the encoded outgoing request', () =>
  Effect.gen(function* nativeRead() {
    // Native v9/v10 verification carries a system principal and a route witness, not a v4 workload claim.
    expect(readVerifiedGatewayWorkload(nativePrincipal)).toBeUndefined();
    const requestSchema = Schema.Struct({ requestedAt: Schema.DateTimeUtcFromString });
    const decoded = yield* Schema.decodeUnknownEffect(requestSchema)({ requestedAt: '2026-09-28T09:00:00.000Z' });
    const encodedInput = yield* Schema.encodeEffect(requestSchema)(decoded);
    const request: CallRouteRequest = {
      ...nativeRequest,
      encodedInput,
      operation: moduleOperation({
        kind: 'read',
        path: '/reads/customer-profile-export',
        provider,
        request: requestSchema,
        response: Schema.Struct({ ok: Schema.Boolean }),
      }),
      requirement: {
        ...nativeRequest.requirement,
        requirementKey: 'commerce.customer-context.requirement.customer-profile-export-party',
      },
    };
    const { answer, delegations, sent } = yield* sendWith({}, request);
    expect(isAnswered(answer)).toBe(true);
    expect(delegations).toHaveLength(1);
    yield* Match.value(delegations[0]?.subject).pipe(
      Match.tag('NativeRouteRead', ({ operationRequirementKey, requestHash, scope }) =>
        Effect.sync(() => {
          expect(operationRequirementKey).toBe(request.requirement.requirementKey);
          expect(requestHash).toBe(computeCanonicalValueHash(encodedInput));
          expect(scope).toBe(nativePrincipal);
        }),
      ),
      Match.orElse(() => Effect.die('The verified native Read subject was lost')),
    );
    expect(computeCanonicalValueHash(encodedInput)).not.toBe(computeCanonicalValueHash(decoded));
    expect(computeCanonicalValueHash(encodedInput)).not.toBe(nativeRouteScope.nativeReadReceiver?.requestHash);
    expect(JSON.parse(sent[0]?.body ?? '')).toEqual(encodedInput);

    const mismatch = yield* sendWith(
      {},
      {
        ...request,
        execution: { ...request.execution, facts: { ...request.execution.facts, compositionRevision: 'c'.repeat(64) } },
      },
    );
    expect(mismatch.answer).toMatchObject({ code: 'composition_revision_mismatch', status: 503 });
    expect(mismatch.sent).toHaveLength(0);
    const failing = yield* sendWith({ delegationFails: true }, request);
    expect(isUnreachable(failing.answer)).toBe(true);
    expect(failing.sent).toHaveLength(0);
  }),
);

const nativeKernelDelegations: GatewayDelegationRequest[] = [];
const nativeKernelSent: Sent[] = [];
const nativeKernelOperation = moduleOperation({
  kind: 'read',
  path: '/reads/customer-profile-export',
  provider,
  request: Schema.Struct({ count: Schema.NumberFromString }),
  response: Schema.Struct({
    entries: Schema.Array(Schema.Struct({ customer: Schema.String, total: Schema.NumberFromString })),
  }),
});
const nativeKernelRequirement = {
  ...nativeRequest.requirement,
  callers: [
    {
      declarationKey: 'party.registry.customer-profile-export.read',
      kind: 'registered',
      legalEntityScope: 'subject',
      pinPrincipal: false,
    },
  ],
  requirementKey: 'commerce.customer-context.requirement.customer-profile-export-party',
} as const;

// Only the external gateway and HTTP exchange are scripted: real KernelCalls must select the caller.
it.layer(
  KernelCallsLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(CallRequirements, { resolve: () => Effect.succeed(nativeKernelRequirement) }),
        Layer.succeed(CoreCallRoute, { send: () => Effect.die('A native module Read must not use the Core route') }),
        Layer.effect(
          ModuleCallRoute,
          makeModuleCallRoute({
            acquire: (input) => {
              nativeKernelDelegations.push(input);
              return Effect.succeed(delegated);
            },
          }),
        ).pipe(
          Layer.provide(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((outgoing, url) => {
                nativeKernelSent.push({
                  body: bodyTextOf(outgoing),
                  headers: outgoing.headers,
                  method: outgoing.method,
                  url: url.toString(),
                });
                return Effect.succeed(
                  HttpClientResponse.fromWeb(outgoing, Response.json({ entries: [{ customer: 'C-1', total: '7' }] })),
                );
              }),
            ),
          ),
        ),
      ),
    ),
  ),
)('native Read kernel to governed transport', (suite) => {
  suite.effect('selects the registered caller and preserves native custody through a nonempty provider answer', () =>
    Effect.gen(function* nativeKernelCall() {
      const kernel = yield* KernelCalls;
      expect(readVerifiedGatewayWorkload(nativePrincipal)).toBeUndefined();
      const input = { count: 3 };
      const result = yield* kernel.execute({
        declared: declaredCall(nativeKernelOperation, nativeKernelRequirement.requirementKey),
        execution: nativeRequest.execution,
        input,
        name: 'customerProfileExport',
        placement: 'before',
        sequence: 1,
      });
      expect(Schema.is(callOkSchema(Schema.Unknown))(result.outcome)).toBe(true);
      expect(result.outcome).toMatchObject({ value: { entries: [{ customer: 'C-1', total: 7 }] } });
      expect(result.record).toMatchObject({
        callerKind: 'registered',
        outcome: 'Ok',
        requirementKey: nativeKernelRequirement.requirementKey,
      });
      expect(nativeKernelDelegations).toHaveLength(1);
      expect(nativeKernelSent).toHaveLength(1);
      const encodedInput = { count: '3' };
      yield* Match.value(nativeKernelDelegations[0]?.subject).pipe(
        Match.tag('NativeRouteRead', ({ operationRequirementKey, requestHash, scope }) =>
          Effect.sync(() => {
            expect(scope).toBe(nativePrincipal);
            expect(operationRequirementKey).toBe(nativeKernelRequirement.requirementKey);
            expect(requestHash).toBe(computeCanonicalValueHash(encodedInput));
            expect(requestHash).not.toBe(computeCanonicalValueHash(input));
            expect(requestHash).not.toBe(nativeRouteScope.nativeReadReceiver?.requestHash);
          }),
        ),
        Match.orElse(() => Effect.die('The real kernel did not delegate a NativeRouteRead')),
      );
      expect(JSON.parse(nativeKernelSent[0]?.body ?? '')).toEqual(encodedInput);
      expect(nativeKernelSent[0]?.headers).toMatchObject({
        authorization: 'Bearer delegated-token',
        'x-ontos-composition-revision': revision,
      });
    }),
  );
});

it.effect('does not accept a raw native route shape or a copy without verified custody as a native subject', () =>
  Effect.gen(function* forgedNativeRead() {
    const raw = {
      ...nativePrincipal,
      nativeReadReceiver: nativeRouteScope.nativeReadReceiver,
      routeScope: nativeRouteScope,
    };
    for (const scope of [raw, { ...nativePrincipal }]) {
      const { delegations } = yield* sendWith(
        {},
        {
          ...nativeRequest,
          execution: { ...nativeRequest.execution, callerSource: { _tag: 'RequestPrincipal', principal: scope } },
        },
      );
      expect(registeredOf(delegations[0])).toEqual({
        declarationKey: 'party.registry.customer-profile-export.read',
        operationRequirementKey: requirementKey,
        scope,
      });
    }
  }),
);

it.effect('refuses native caller mismatches rather than bypassing selected caller restrictions', () =>
  Effect.gen(function* nativeCallerMismatch() {
    const callers: readonly SelectedCaller[] = [
      asPerson,
      { kind: 'in_process' },
      { declarationKey, kind: 'workload', legalEntityScope: 'subject' },
      { declarationKey, kind: 'registered', legalEntityScope: 'tenant' },
      { declarationKey, expectedPrincipalId: principalId, kind: 'registered', legalEntityScope: 'subject' },
      { declarationKey, kind: 'registered', legalEntityScope: 'subject', recoveryRequestHash: 'f'.repeat(64) },
    ];
    for (const caller of callers) {
      const { answer, delegations, sent } = yield* sendWith({}, { ...nativeRequest, caller });
      expect(answer).toMatchObject({ code: 'module_route_unsupported', status: 500 });
      expect(delegations).toHaveLength(0);
      expect(sent).toHaveLength(0);
    }
    const otherOrigins: readonly RequestExecution['via'][] = ['person', 'recovery', 'workload'];
    for (const via of otherOrigins) {
      const { answer, delegations } = yield* sendWith(
        {},
        {
          ...nativeRequest,
          execution: {
            ...nativeRequest.execution,
            facts: { ...nativeRequest.execution.facts, identity: { _tag: 'Request', via } },
          },
        },
      );
      expect(answer).toMatchObject({ code: 'module_route_unsupported', status: 500 });
      expect(delegations).toHaveLength(0);
    }
  }),
);

it.effect('keeps worker and in-process module routes unsupported without native custody', () =>
  Effect.gen(function* unsupportedCallers() {
    const callers: readonly SelectedCaller[] = [
      { kind: 'in_process' },
      { declarationKey, kind: 'workload', legalEntityScope: 'subject' },
    ];
    for (const caller of callers) {
      const { answer, delegations, sent } = yield* sendWith({}, requestOf(caller, revision));
      expect(answer).toMatchObject({ code: 'module_route_unsupported', status: 500 });
      expect(delegations).toHaveLength(0);
      expect(sent).toHaveLength(0);
    }
  }),
);

it.effect('refuses a delegation under another revision and maps a delegation failure to Unreachable', () =>
  Effect.gen(function* revisionAndDelegation() {
    const mismatch = yield* sendWith({}, requestOf(asPerson, 'b'.repeat(64)));
    expect(isProblem(mismatch.answer)).toBe(true);
    expect(mismatch.answer).toMatchObject({ code: 'composition_revision_mismatch', status: 503 });
    expect(mismatch.sent).toHaveLength(0);

    const failing = yield* sendWith({ delegationFails: true }, requestOf(asPerson, revision));
    expect(isUnreachable(failing.answer)).toBe(true);
    expect(failing.sent).toHaveLength(0);
  }),
);

it.effect('reports a provider problem with its status and code, and a transport failure as Unreachable', () =>
  Effect.gen(function* providerAnswers() {
    const rejected = yield* sendWith(
      {
        response: Option.some(
          Response.json(
            { _tag: 'StaleOffer', detail: 'The offer changed', reasonCode: 'stale_offer' },
            { status: 409 },
          ),
        ),
      },
      requestOf(asPerson, revision),
    );
    expect(isProblem(rejected.answer)).toBe(true);
    expect(rejected.answer).toMatchObject({ code: 'stale_offer', reason: 'The offer changed', status: 409 });

    const missing = yield* sendWith(
      { response: Option.some(new Response('not found', { status: 404 })) },
      requestOf(asPerson, revision),
    );
    expect(isProblem(missing.answer)).toBe(true);
    expect(missing.answer).toMatchObject({ status: 404 });

    const down = yield* sendWith({ response: Option.none() }, requestOf(asPerson, revision));
    expect(isUnreachable(down.answer)).toBe(true);
  }),
);

it.effect('answers Unreachable when the provider sends its headers and then stalls the body', () =>
  Effect.gen(function* stalledBody() {
    // Headers arrive at once; the body never ends.
    const stalled = new Response(new ReadableStream<Uint8Array>(), {
      headers: { 'content-type': 'application/json' },
      status: 200,
    });
    const fiber = yield* Effect.forkChild(sendWith({ response: Option.some(stalled) }, requestOf(asPerson, revision)));
    yield* TestClock.adjust('21 seconds');
    const { answer, sent } = yield* Fiber.join(fiber);
    expect(sent).toHaveLength(1);
    expect(isUnreachable(answer)).toBe(true);
  }),
);

it.effect(
  'answers Unreachable when the body breaks after 200 headers, and unreadable for a body that is not JSON',
  () =>
    Effect.gen(function* brokenBody() {
      const broken = new Response(
        new ReadableStream<Uint8Array>({
          pull: (controller) => {
            controller.error(new Error('connection reset'));
          },
        }),
        { headers: { 'content-type': 'application/json' }, status: 200 },
      );
      const reset = yield* sendWith({ response: Option.some(broken) }, requestOf(asPerson, revision));
      expect(isUnreachable(reset.answer)).toBe(true);

      const garbled = yield* sendWith(
        { response: Option.some(new Response('{"ok":', { status: 200 })) },
        requestOf(asPerson, revision),
      );
      expect(isProblem(garbled.answer)).toBe(true);
      expect(garbled.answer).toMatchObject({ code: 'provider_answer_unreadable', status: 502 });
    }),
);

it.effect('sends the idempotency key of a write call', () =>
  Effect.gen(function* idempotency() {
    const { sent } = yield* sendWith({}, { ...requestOf(asPerson, revision), idempotencyKey: 'key-1' });
    expect(sent[0]?.headers).toMatchObject({ 'idempotency-key': 'key-1' });
  }),
);

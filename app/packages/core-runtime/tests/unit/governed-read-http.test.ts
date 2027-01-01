import { NodeCrypto } from '@effect/platform-node';
import { Cause, Context, DateTime, Deferred, Effect, Exit, Fiber, Layer, Logger, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { FetchHttpClient, Headers, HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from 'effect/http-api';
import { TestClock } from 'effect/testing';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { principals } from '../../src/db/schema.ts';
import { classifyReadCoreError, makeGovernedReadHttpHandler } from '../../src/http/governed-read.ts';
import { defineSystemModuleEntrypoint, defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import { defineOntosModuleManifest } from '../../src/modules/manifest.ts';
import { defineVerticalRuntimeRegistration } from '../../src/modules/runtime-registration.ts';
import { makeModuleContractFixture } from '../../src/testing/module-contract.ts';
import { ModuleStateCheckUnavailableError } from '../../src/modules/module-state-check-unavailable-error.ts';
import { ModuleStateDeniedError } from '../../src/modules/module-state-denied-error.ts';
import { OperationAuthenticationRequired } from '../../src/operations/operation-authentication-required.ts';
import { OperationContextDenied } from '../../src/operations/operation-context-denied.ts';
import { OperationContextInvalid } from '../../src/operations/operation-context-invalid.ts';
import { OperationContextUnavailable } from '../../src/operations/operation-context-unavailable.ts';
import { defineRead } from '../../src/reads/definition.ts';
import type { ReadCoreError } from '../../src/reads/errors.ts';
import { ReadEvidencePersistenceError } from '../../src/reads/read-evidence-persistence-error.ts';
import { ReadEvidenceValidationError } from '../../src/reads/read-evidence-validation-error.ts';
import { ReadHandlerExecutionError } from '../../src/reads/read-handler-execution-error.ts';
import { ReadHandlerNotFound } from '../../src/reads/read-handler-not-found.ts';
import { ReadHandlerUnavailable } from '../../src/reads/read-handler-unavailable.ts';
import { ReadInputValidationError } from '../../src/reads/read-input-validation-error.ts';
import { ReadPermissionDenied } from '../../src/reads/read-permission-denied.ts';
import { ReadPermissionUnavailable } from '../../src/reads/read-permission-unavailable.ts';
import { ReadPolicyDenied } from '../../src/reads/read-policy-denied.ts';
import { ReadPolicyEvaluationError } from '../../src/reads/read-policy-evaluation-error.ts';
import { ReadResultValidationError } from '../../src/reads/read-result-validation-error.ts';
import { ReadRuntime } from '../../src/reads/runtime.ts';
import type { ReadRuntimeService } from '../../src/reads/runtime.ts';
import { makeReadTestHarness } from '../../src/testing/reads.ts';
import { fixtureReadAccess } from '../support/access-declaration-fixtures.ts';
import { servedResponse } from '../support/served-response.ts';

const problem = <const Kind extends string, const Status extends number>(kind: Kind, status: Status) => ({
  kind,
  status,
});

const problems = {
  authentication: () => problem('authentication', 401),
  forbidden: () => problem('forbidden', 403),
  internal: () => problem('internal', 500),
  invalid: () => problem('invalid', 400),
  notFound: () => problem('not-found', 404),
  policyConflict: () => problem('policy-conflict', 409),
  policyIneligible: () => problem('policy-ineligible', 422),
  unavailable: () => problem('unavailable', 503),
};

const capturedLoggers = (entries: string[]) =>
  new Set([
    Logger.make((options) => {
      entries.push(JSON.stringify(Logger.formatStructured.log(options)));
    }),
  ]);

/** Every entry but the one record each Read leaves: what else its failure was diagnosed with. */
const diagnosticsOf = (entries: readonly string[]) => entries.filter((entry) => !entry.includes('A governed Read '));

const reason = 'safe reason';
const coreFailures: readonly [ReadCoreError, ReturnType<(typeof problems)[keyof typeof problems]>][] = [
  [
    new ModuleStateCheckUnavailableError({
      code: 'module_state_check_unavailable',
      reason,
    }),
    problems.unavailable(),
  ],
  [new ModuleStateDeniedError({ code: 'module_state_denied', reason }), problems.forbidden()],
  [
    new OperationAuthenticationRequired({
      code: 'operation_authentication_required',
      reason,
    }),
    problems.authentication(),
  ],
  [new OperationContextDenied({ code: 'operation_context_denied', reason }), problems.forbidden()],
  [new OperationContextInvalid({ code: 'operation_context_invalid', reason }), problems.forbidden()],
  [
    new OperationContextUnavailable({
      code: 'operation_context_unavailable',
      reason,
    }),
    problems.unavailable(),
  ],
  [
    new ReadEvidencePersistenceError({
      code: 'read_evidence_persistence_failed',
      reason,
    }),
    problems.unavailable(),
  ],
  [new ReadEvidenceValidationError({ code: 'read_evidence_invalid', reason }), problems.internal()],
  [
    new ReadHandlerExecutionError({
      code: 'read_handler_execution_failed',
      reason,
    }),
    problems.internal(),
  ],
  [new ReadHandlerNotFound({ code: 'read_handler_not_found', reason }), problems.notFound()],
  [new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason }), problems.unavailable()],
  [new ReadInputValidationError({ code: 'read_input_invalid', reason }), problems.invalid()],
  [new ReadPermissionDenied({ code: 'read_permission_denied', reason }), problems.forbidden()],
  [
    new ReadPermissionUnavailable({
      code: 'read_permission_unavailable',
      reason,
    }),
    problems.unavailable(),
  ],
  [
    new ReadPolicyEvaluationError({
      code: 'read_policy_evaluation_failed',
      reason,
    }),
    problems.unavailable(),
  ],
  [new ReadResultValidationError({ code: 'read_result_invalid', reason }), problems.internal()],
];

it('classifies every Core governed-read failure through the endpoint problem set', () => {
  for (const [failure, expected] of coreFailures) {
    const actual = classifyReadCoreError(failure, problems);
    expect(actual.kind, JSON.stringify(failure)).toBe(expected.kind);
    expect(actual.status, JSON.stringify(failure)).toBe(expected.status);
  }
});

it('preserves the explicit Policy denial HTTP status', () => {
  for (const [httpStatus, expected] of [
    [409, 'policy-conflict'],
    [422, 'policy-ineligible'],
  ] as const) {
    const failure = new ReadPolicyDenied({
      code: 'read_policy_denied',
      httpStatus,
      policyReasonCode: 'policy_reason',
      reason,
    });
    const actual = classifyReadCoreError(failure, problems);
    expect(actual.kind).toBe(expected);
    expect(actual.status).toBe(httpStatus);
  }
});

const registration = defineRead(
  {
    accessDeclaration: fixtureReadAccess('core.shell'),
    accessKind: 'detail',
    entrypoint: defineSystemModuleEntrypoint({
      access: 'read',
      authorization: {
        kind: 'context_permission',
        permission: 'module.access',
      },
      entrypointKey: 'core.shell.governed-http-test',
      moduleKey: 'core.shell',
      role: 'api',
    }),
    evidencePolicy: {
      captureMode: 'metadata_only',
      policyKey: 'core.shell.governed-http-test.v1',
    },
    inputSchema: Schema.Struct({ query: Schema.String }),
    legalEntityScope: 'forbidden',
    owningModuleKey: 'core.shell',
    permissionTarget: 'module',
    policies: [],
    readKey: 'core.shell.governed-http-test',
    resultSchema: Schema.Struct({ ok: Schema.Literal(true) }),
    schemaVersion: '1',
  },
  () =>
    Effect.succeed({
      evidence: { resultCount: 1 },
      result: { ok: true as const },
    }),
  () => Effect.succeed({}),
  () => ({ kind: 'module', moduleId: 'core.shell' }),
);

const principal = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authBindingId: '00000000-0000-4000-8000-000000000002',
  authContextRef: 'better-auth-session:governed-http-test',
  authMethod: 'session',
  principalId: '00000000-0000-4000-8000-000000000003',
  tenantId: '00000000-0000-4000-8000-000000000001',
});

const observed: Parameters<ReadRuntimeService['runRead']>[0][] = [];
// SAFETY: This test double exercises only the handler's runRead call and deliberately omits no
// other ReadRuntimeService member; remove when the generic runtime interface exposes a test port.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Test-only generic service double; expires: 2026-12-31.
const readRuntime = {
  runRead: (input: Parameters<ReadRuntimeService['runRead']>[0]) => {
    observed.push(input);
    return Effect.succeed({ ok: true as const });
  },
} as ReadRuntimeService;
const requestService = HttpServerRequest.fromWeb(new Request('https://ontos.test/reads/fixture'));

const timestampInputSchema = Schema.Struct({ requestedAt: Schema.DateTimeUtcFromString });
const timestampRegistration = defineRead(
  {
    accessKind: 'detail',
    entrypoint: defineTenantModuleEntrypoint({
      access: 'read',
      authorization: { kind: 'authenticated_principal' },
      entrypointKey: 'test.governed-http.api.timestamp',
      moduleKey: 'test.governed-http',
      role: 'api',
    }),
    evidencePolicy: registration.descriptor.evidencePolicy,
    inputSchema: timestampInputSchema,
    legalEntityScope: 'forbidden',
    owningModuleKey: 'test.governed-http',
    permissionTarget: 'tenant',
    policies: [],
    readKey: 'test.governed-http.api.timestamp',
    resultSchema: Schema.Struct({ requestedAt: Schema.DateTimeUtc }),
    schemaVersion: '1',
  },
  (input) =>
    Effect.succeed({
      evidence: { resultCount: 1 },
      result: { requestedAt: input.requestedAt },
    }),
  () => Effect.succeed({}),
  () => ({ kind: 'tenant', permission: 'read_party_identity' }),
);
/** Explicit historical metadata belongs only to this synthetic transformed-payload probe. */
const timestampOwnerBase = makeModuleContractFixture({
  appId: 'governed-http-test',
  moduleId: 'test.governed-http',
}).manifest;
const timestampManifest = defineOntosModuleManifest({
  ...timestampOwnerBase,
  publicSurface: { ...timestampOwnerBase.publicSurface, actions: [], api: {}, components: {} },
});
const timestampOwner = defineVerticalRuntimeRegistration({
  actions: [],
  manifest: timestampManifest,
  outboxWorkers: [],
  reads: [timestampRegistration],
});
/** The same Read over an owner service that queries inside the Read's transaction. */
const queryingRegistration = defineRead(
  timestampRegistration.descriptor,
  (input) => Effect.succeed({ evidence: { resultCount: 1 }, result: { requestedAt: input.requestedAt } }),
  (transaction) =>
    transaction
      .select({ principalId: principals.principalId })
      .from(principals)
      .pipe(
        Effect.mapError(
          () =>
            new OperationContextUnavailable({ code: 'operation_context_unavailable', reason: 'Owner query failed' }),
        ),
        Effect.as({}),
      ),
  () => ({ kind: 'tenant', permission: 'read_party_identity' }),
);
const queryingOwner = defineVerticalRuntimeRegistration({
  actions: [],
  manifest: timestampManifest,
  outboxWorkers: [],
  reads: [queryingRegistration],
});
const timestampText = '2026-10-05T12:00:00.000Z';
const timestampRequest = {
  headers: Headers.fromInput({ authorization: 'Bearer private', 'x-correlation-id': 'timestamp-read' }),
};
const timestampReadHarness = (permissionDecision: 'allowed' | 'denied' = 'allowed') =>
  makeReadTestHarness({
    executeOwnerQuery: () => Effect.die('Unexpected owner SQL in timestamp HTTP test'),
    operationTime: DateTime.toDateUtc(DateTime.makeUnsafe(timestampText)),
    ownerAuthorizationDecision: 'allowed',
    ownerRegistration: timestampOwner,
    permissionDecision,
    scope: { ...principal, correlationId: 'timestamp-read' },
  });

it.layer(NodeCrypto.layer)('transformed governed-read HTTP payload', (suite) => {
  suite.effect('re-encodes the decoded timestamp before the real Core Read lifecycle validates it', () =>
    Effect.gen(function* transformedReadLifecycle() {
      const harness = yield* timestampReadHarness();
      const payload = yield* Schema.decodeUnknownEffect(timestampInputSchema)({ requestedAt: timestampText });
      const handler = makeGovernedReadHttpHandler({
        authenticatePrincipal: () => Effect.succeed(principal),
        problems,
        registration: timestampRegistration,
      });
      const result = yield* handler({ payload, request: timestampRequest }).pipe(
        Effect.provideService(ReadRuntime, harness.runtime),
        Effect.provideService(HttpServerRequest.HttpServerRequest, requestService),
      );
      expect(result).toEqual(payload);
      expect(DateTime.formatIso(result.requestedAt)).toBe(timestampText);
      expect(harness.snapshot().stages).toEqual([
        'input_decoded',
        'scope_validated',
        'module_state_checked',
        'permission_checked',
        'policies_checked',
        'scope_installed',
        'handler_executed',
        'result_decoded',
        'evidence_persisted',
      ]);
      expect(harness.snapshot().evidenceWrites).toBe(1);
      expect(harness.snapshot().ownerQueries).toEqual([]);
    }),
  );

  suite.effect('keeps malformed encoded timestamps rejected by the original Core input validator', () =>
    Effect.gen(function* invalidTimestampReadLifecycle() {
      const harness = yield* timestampReadHarness();
      const failure = yield* harness.runtime
        .runRead({
          input: { requestedAt: 'not-a-timestamp' },
          principal,
          registration: timestampRegistration,
          transport: { correlationId: 'timestamp-read' },
        })
        .pipe(Effect.flip);
      expect(Schema.is(ReadInputValidationError)(failure)).toBe(true);
      expect(harness.snapshot().stages).toEqual([]);
      expect(harness.snapshot().statements).toEqual([]);
      expect(harness.snapshot().evidenceWrites).toBe(0);
    }),
  );

  suite.effect('keeps real Core permission denial after transformed input validation and before the handler', () =>
    Effect.gen(function* deniedTimestampReadLifecycle() {
      const harness = yield* timestampReadHarness('denied');
      const payload = yield* Schema.decodeUnknownEffect(timestampInputSchema)({ requestedAt: timestampText });
      const handler = makeGovernedReadHttpHandler({
        authenticatePrincipal: () => Effect.succeed(principal),
        problems,
        registration: timestampRegistration,
      });
      const failure = yield* handler({ payload, request: timestampRequest }).pipe(
        Effect.provideService(ReadRuntime, harness.runtime),
        Effect.provideService(HttpServerRequest.HttpServerRequest, requestService),
        Effect.flip,
      );
      expect(failure).toEqual(problems.forbidden());
      expect(harness.snapshot().stages).toContain('input_decoded');
      expect(harness.snapshot().stages).not.toContain('handler_executed');
      expect(harness.snapshot().ownerQueries).toEqual([]);
    }),
  );

  suite.effect('rolls back a real Core Read its caller left, records no evidence, and serves the next one', () =>
    Effect.gen(function* abandonedReadLifecycle() {
      const entered = yield* Deferred.make<null>();
      let queries = 0;
      const harness = yield* makeReadTestHarness({
        executeOwnerQuery: () =>
          Effect.suspend(() => {
            queries += 1;
            return queries === 1
              ? Deferred.succeed(entered, null).pipe(Effect.andThen(Effect.never))
              : Effect.succeed([]);
          }),
        operationTime: DateTime.toDateUtc(DateTime.makeUnsafe(timestampText)),
        ownerAuthorizationDecision: 'allowed',
        ownerRegistration: queryingOwner,
        permissionDecision: 'allowed',
        scope: { ...principal, correlationId: 'timestamp-read' },
      });
      const payload = yield* Schema.decodeUnknownEffect(timestampInputSchema)({ requestedAt: timestampText });
      const handler = makeGovernedReadHttpHandler({
        authenticatePrincipal: () => Effect.succeed(principal),
        problems,
        registration: queryingRegistration,
      });
      const read = handler({ payload, request: timestampRequest }).pipe(
        Effect.provideService(ReadRuntime, harness.runtime),
        Effect.provideService(HttpServerRequest.HttpServerRequest, requestService),
      );
      const abandoned = yield* read.pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      expect(harness.openConnections()).toBe(1);
      yield* Fiber.interrupt(abandoned);

      const exit = yield* Fiber.await(abandoned);
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(harness.snapshot().statements.at(-1)).toBe('ROLLBACK');
      expect(harness.snapshot().stages).not.toContain('handler_executed');
      expect(harness.snapshot().evidenceWrites).toBe(0);
      expect(harness.openConnections()).toBe(0);

      expect(yield* read).toEqual(payload);
      expect(harness.snapshot().evidenceWrites).toBe(1);
      expect(harness.openConnections()).toBe(0);
    }),
  );
});

it.effect('validates correlation before authentication or ReadRuntime acquisition', () =>
  Effect.gen(function* validateCorrelationFirst() {
    let authenticationCalls = 0;
    const handler = makeGovernedReadHttpHandler({
      authenticatePrincipal: () => {
        authenticationCalls += 1;
        return Effect.succeed(principal);
      },
      problems,
      registration,
    });
    const exit = yield* Effect.exit(
      handler({
        payload: { query: 'fixture' },
        request: {
          headers: Headers.fromInput({
            authorization: 'Bearer private',
            'x-correlation-id': '   ',
          }),
        },
      }),
    ).pipe(
      Effect.provideService(ReadRuntime, readRuntime),
      Effect.provideService(HttpServerRequest.HttpServerRequest, requestService),
    );
    expect(authenticationCalls).toBe(0);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Cause.squash(exit.cause)).toEqual(problems.invalid());
    }
  }),
);

it.effect('sanitizes synchronous defects across correlation validation and authentication', () =>
  Effect.gen(function* sanitizeSynchronousDefects() {
    const cases = [
      {
        handler: makeGovernedReadHttpHandler({
          authenticatePrincipal: () => Effect.succeed(principal),
          problems: {
            ...problems,
            invalid: () => {
              throw new Error('private invalid-problem factory detail');
            },
          },
          registration,
        }),
        headers: Headers.empty,
      },
      {
        handler: makeGovernedReadHttpHandler({
          authenticatePrincipal: (): Effect.Effect<typeof principal> => {
            throw new Error('private authentication adapter detail');
          },
          problems,
          registration,
        }),
        headers: Headers.fromInput({
          'x-correlation-id': 'synchronous-defect',
        }),
      },
    ];
    const exits = yield* Effect.forEach(
      cases,
      ({ handler, headers }) =>
        Effect.exit(handler({ payload: { query: 'fixture' }, request: { headers } })).pipe(
          Effect.provideService(ReadRuntime, readRuntime),
          Effect.provideService(HttpServerRequest.HttpServerRequest, requestService),
        ),
      { concurrency: 'unbounded' },
    );
    for (const exit of exits) {
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const publicFailure = Cause.squash(exit.cause);
        expect(publicFailure).toEqual(problems.internal());
        expect(yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(publicFailure)).not.toMatch(
          /private/u,
        );
      }
    }
  }),
);

it.effect('passes only payload, trusted principal, registration, and correlation to ReadRuntime', () =>
  Effect.gen(function* forwardTrustedReadInputs() {
    const payload = { query: 'fixture' };
    observed.length = 0;
    const handler = makeGovernedReadHttpHandler({
      authenticatePrincipal: (authorization) => {
        expect(Redacted.value(authorization)).toBe('Bearer private');
        return Effect.succeed(principal);
      },
      problems,
      registration,
    });
    const _assertDecodedPayloadInput = () =>
      handler({
        payload: {
          // @ts-expect-error The HTTP framework must pass the schema-decoded payload shape.
          query: 123,
        },
        request: { headers: Headers.empty },
      });
    const result = yield* handler({
      payload,
      request: {
        headers: Headers.fromInput({
          authorization: 'Bearer private',
          'x-correlation-id': 'correlation-test',
        }),
      },
    }).pipe(
      Effect.provideService(ReadRuntime, readRuntime),
      Effect.provideService(HttpServerRequest.HttpServerRequest, requestService),
    );
    expect(result).toEqual({ ok: true });
    expect(observed).toEqual([
      {
        input: payload,
        principal,
        registration,
        transport: { correlationId: 'correlation-test' },
      },
    ]);
  }),
);

it.effect('names the request on every log written while its Read runs', () =>
  Effect.gen(function* identifyReadLogs() {
    // What an owner's handler or routine logs while the Read runs.
    const loggingRuntime: ReadRuntimeService = {
      ...readRuntime,
      runRead: () =>
        Effect.logWarning('An owner routine invocation failed').pipe(
          Effect.andThen(
            Effect.fail(new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'unavailable' })),
          ),
        ),
    };
    const handler = makeGovernedReadHttpHandler({
      authenticatePrincipal: () => Effect.succeed(principal),
      problems,
      registration,
    });
    const logEntries: string[] = [];
    yield* handler({
      payload: { query: 'fixture' },
      request: { headers: Headers.fromInput({ 'x-correlation-id': 'correlation-read' }) },
    }).pipe(
      Effect.exit,
      Effect.provideService(ReadRuntime, loggingRuntime),
      Effect.provideService(HttpServerRequest.HttpServerRequest, requestService),
      Effect.provideService(Logger.CurrentLoggers, capturedLoggers(logEntries)),
    );
    expect(logEntries).toHaveLength(2);
    for (const entry of logEntries) {
      expect(entry).toContain('"correlationId":"correlation-read"');
    }
  }),
);

it.effect('interrupts the Read once the deadline its caller stated passes, and answers unavailable', () =>
  Effect.gen(function* statedDeadline() {
    let interrupted = false;
    const waitingRuntime: ReadRuntimeService = {
      ...readRuntime,
      runRead: () => Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => (interrupted = true)))),
    };
    const handler = makeGovernedReadHttpHandler({
      authenticatePrincipal: () => Effect.succeed(principal),
      problems,
      registration,
    });
    const fiber = yield* handler({
      payload: { query: 'fixture' },
      request: { headers: Headers.fromInput({ 'x-correlation-id': 'deadline-read', 'x-ontos-deadline-ms': '250' }) },
    }).pipe(
      Effect.provideService(ReadRuntime, waitingRuntime),
      Effect.provideService(HttpServerRequest.HttpServerRequest, requestService),
      Effect.forkChild,
    );
    yield* TestClock.adjust('249 millis');
    expect(interrupted).toBe(false);
    yield* TestClock.adjust('1 millis');
    const exit = yield* Fiber.await(fiber);
    expect(interrupted).toBe(true);
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toStrictEqual(problems.unavailable());
  }),
);

it.effect('answers a passed deadline only after the interrupted Read has cleaned up', () =>
  Effect.gen(function* deadlineAwaitsCleanup() {
    const cleaning = yield* Deferred.make<null>();
    const release = yield* Deferred.make<null>();
    const cleaningRuntime: ReadRuntimeService = {
      ...readRuntime,
      runRead: () =>
        Effect.never.pipe(
          Effect.ensuring(Deferred.succeed(cleaning, null).pipe(Effect.andThen(Deferred.await(release)))),
        ),
    };
    const handler = makeGovernedReadHttpHandler({
      authenticatePrincipal: () => Effect.succeed(principal),
      problems,
      registration,
    });
    const fiber = yield* handler({
      payload: { query: 'fixture' },
      request: { headers: Headers.fromInput({ 'x-correlation-id': 'cleanup-read', 'x-ontos-deadline-ms': '250' }) },
    }).pipe(
      Effect.provideService(ReadRuntime, cleaningRuntime),
      Effect.provideService(HttpServerRequest.HttpServerRequest, requestService),
      Effect.forkChild,
    );
    yield* TestClock.adjust('250 millis');
    yield* Deferred.await(cleaning);
    expect(fiber.pollUnsafe()).toBeUndefined();
    yield* Deferred.succeed(release, null);
    const exit = yield* Fiber.await(fiber);
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toStrictEqual(problems.unavailable());
  }),
);

it.effect('reports a defect beside an interruption in either order, and an interruption alone as no defect', () =>
  Effect.gen(function* mixedCauses() {
    const defect = Cause.die(new Error('private rollback detail'));
    const interruption = Cause.interrupt(1);
    for (const { cause, defective } of [
      { cause: interruption, defective: false },
      { cause: defect, defective: true },
      { cause: Cause.combine(interruption, defect), defective: true },
      { cause: Cause.combine(defect, interruption), defective: true },
    ]) {
      const failingRuntime: ReadRuntimeService = { ...readRuntime, runRead: () => Effect.failCause(cause) };
      const handler = makeGovernedReadHttpHandler({
        authenticatePrincipal: () => Effect.succeed(principal),
        problems,
        registration,
      });
      const logEntries: string[] = [];
      const exit = yield* handler({
        payload: { query: 'fixture' },
        request: { headers: Headers.fromInput({ 'x-correlation-id': 'mixed-cause' }) },
      }).pipe(
        Effect.exit,
        Effect.provideService(ReadRuntime, failingRuntime),
        Effect.provideService(HttpServerRequest.HttpServerRequest, requestService),
        Effect.provideService(Logger.CurrentLoggers, capturedLoggers(logEntries)),
      );
      if (!Exit.isFailure(exit)) {
        expect.unreachable('A failed cause must not become an answer');
      }
      expect(diagnosticsOf(logEntries)).toHaveLength(defective ? 1 : 0);
      expect(logEntries.join('\n')).not.toMatch(/private rollback detail/u);
      if (defective) {
        expect(Cause.squash(exit.cause)).toEqual(problems.internal());
      } else {
        expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      }
    }
  }),
);

it.effect('records what became of every Read under its correlation, without any value of it', () =>
  Effect.gen(function* recordEveryRead() {
    const unavailable = new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'PRIVATE_REASON' });
    const runtimes = [
      { ...readRuntime, runRead: readRuntime.runRead },
      { ...readRuntime, runRead: () => Effect.fail(unavailable) },
    ];
    const logEntries: string[] = [];
    for (const runtime of runtimes) {
      const handler = makeGovernedReadHttpHandler({
        authenticatePrincipal: () => Effect.succeed(principal),
        problems,
        registration,
      });
      yield* handler({
        payload: { query: 'PRIVATE_PAYLOAD' },
        request: { headers: Headers.fromInput({ 'x-correlation-id': 'correlation-record' }) },
      }).pipe(
        Effect.exit,
        Effect.provideService(ReadRuntime, runtime),
        Effect.provideService(HttpServerRequest.HttpServerRequest, requestService),
        Effect.provideService(Logger.CurrentLoggers, capturedLoggers(logEntries)),
      );
    }
    const records = yield* Schema.decodeUnknownEffect(
      Schema.Struct({
        annotations: Schema.Record(Schema.String, Schema.Unknown),
        level: Schema.String,
        message: Schema.Unknown,
      }).pipe(Schema.fromJsonString, Schema.Array),
    )(logEntries);
    const { readKey } = registration.descriptor;
    expect(records).toEqual([
      {
        annotations: { correlationId: 'correlation-record' },
        level: 'INFO',
        message: [expect.stringMatching(/\S/u), { readKey }],
      },
      {
        annotations: { correlationId: 'correlation-record' },
        level: 'WARN',
        message: [
          expect.stringMatching(/\S/u),
          { failures: [{ code: 'read_handler_unavailable', tag: 'ReadHandlerUnavailable' }], readKey },
        ],
      },
    ]);
    expect(logEntries.join('\n')).not.toMatch(/PRIVATE_/u);
  }),
);

it.effect(
  'records a Read refused at principal authentication under its correlation and trace, without its credential',
  () =>
    Effect.gen(function* recordRefusedAuthentication() {
      const logEntries: string[] = [];
      let runtimeCalls = 0;
      const countingRuntime: ReadRuntimeService = {
        ...readRuntime,
        runRead: (input) => {
          runtimeCalls += 1;
          return readRuntime.runRead(input);
        },
      };
      const answers: unknown[] = [];
      for (const refusal of [problems.authentication(), problems.unavailable()]) {
        const handler = makeGovernedReadHttpHandler({
          authenticatePrincipal: () => Effect.fail(refusal),
          problems,
          registration,
        });
        const exit = yield* handler({
          payload: { query: 'PRIVATE_PAYLOAD' },
          request: {
            headers: Headers.fromInput({
              authorization: 'Bearer PRIVATE_CREDENTIAL',
              'x-correlation-id': 'correlation-refused',
              'x-trace-id': 'trace-refused',
            }),
          },
        }).pipe(
          Effect.exit,
          Effect.provideService(ReadRuntime, countingRuntime),
          Effect.provideService(HttpServerRequest.HttpServerRequest, requestService),
          Effect.provideService(Logger.CurrentLoggers, capturedLoggers(logEntries)),
        );
        answers.push(Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined);
      }
      // The answer is the owner's declared problem, as before, and the Read did not run.
      expect(answers).toEqual([problems.authentication(), problems.unavailable()]);
      expect(runtimeCalls).toBe(0);
      const records = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          annotations: Schema.Record(Schema.String, Schema.Unknown),
          level: Schema.String,
          message: Schema.Unknown,
        }).pipe(Schema.fromJsonString, Schema.Array),
      )(logEntries);
      const { owningModuleKey, readKey } = registration.descriptor;
      const annotations = { correlationId: 'correlation-refused', traceId: 'trace-refused' };
      expect(records).toEqual(
        ['unauthenticated', 'unavailable'].map((refusal) => ({
          annotations,
          level: 'WARN',
          message: [expect.stringMatching(/\S/u), { owningModuleKey, readKey, refusal }],
        })),
      );
      expect(logEntries.join('\n')).not.toMatch(/PRIVATE_/u);
    }),
);

it.effect('sanitizes unexpected defects at the complete governed handler boundary', () =>
  Effect.gen(function* sanitizeHandlerDefects() {
    // SAFETY: This test double exercises only the handler's runRead call and deliberately omits no
    // other ReadRuntimeService member; remove when the generic runtime interface exposes a test port.
    const defectRuntime = {
      runRead: () => Effect.die(new Error('private database connection detail')),
    } as ReadRuntimeService;
    const handler = makeGovernedReadHttpHandler({
      authenticatePrincipal: () => Effect.succeed(principal),
      problems,
      registration,
    });
    const logEntries: string[] = [];
    const exit = yield* Effect.exit(
      handler({
        payload: { query: 'fixture' },
        request: {
          headers: Headers.fromInput({
            'x-correlation-id': 'correlation-defect',
          }),
        },
      }),
    ).pipe(
      Effect.provideService(ReadRuntime, defectRuntime),
      Effect.provideService(HttpServerRequest.HttpServerRequest, requestService),
      Effect.provideService(Logger.CurrentLoggers, capturedLoggers(logEntries)),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const publicFailure = Cause.squash(exit.cause);
      expect(publicFailure).toEqual(problems.internal());
      expect(yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(publicFailure)).not.toMatch(
        /private database connection detail/u,
      );
    }
    const diagnostics = diagnosticsOf(logEntries);
    expect(diagnostics.length).toBe(1);
    expect(logEntries.join('\n')).not.toMatch(/private database connection detail/u);
    expect(diagnostics[0] ?? '').toMatch(/correlation-defect/u);
  }),
);

it.effect('logs only fixed classifications for internal Core read failures', () =>
  Effect.gen(function* logInternalReadFailures() {
    const secretReason = 'PRIVATE_REASON_CANARY sql-input jwt-claims result-data';
    const secretCause = 'PRIVATE_CAUSE_CANARY database-connection';
    const failures = [
      {
        failure: new ReadEvidenceValidationError({ code: 'read_evidence_invalid', reason: secretReason }),
        failureCategory: 'evidence_validation',
        reasonCode: 'read_evidence_invalid',
      },
      {
        failure: new ReadHandlerExecutionError({ code: 'read_handler_execution_failed', reason: secretReason }),
        failureCategory: 'core_execution',
        reasonCode: 'read_handler_execution_failed',
      },
      {
        failure: new ReadResultValidationError({ code: 'read_result_invalid', reason: secretReason }),
        failureCategory: 'result_validation',
        reasonCode: 'read_result_invalid',
      },
    ];
    for (const { failure, failureCategory, reasonCode } of failures) {
      Object.defineProperty(failure, 'cause', { enumerable: false, value: new Error(secretCause) });
      const failingRuntime: ReadRuntimeService = { ...readRuntime, runRead: () => Effect.fail(failure) };
      const handler = makeGovernedReadHttpHandler({
        authenticatePrincipal: () => Effect.succeed(principal),
        problems,
        registration,
      });
      const logEntries: string[] = [];
      const exit = yield* handler({
        payload: { query: 'PRIVATE_PAYLOAD_CANARY' },
        request: { headers: Headers.fromInput({ 'x-correlation-id': 'internal-read-failure' }) },
      }).pipe(
        Effect.exit,
        Effect.provideService(ReadRuntime, failingRuntime),
        Effect.provideService(HttpServerRequest.HttpServerRequest, requestService),
        Effect.provideService(Logger.CurrentLoggers, capturedLoggers(logEntries)),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toEqual(problems.internal());
      }
      const diagnostics = diagnosticsOf(logEntries);
      expect(diagnostics).toHaveLength(1);
      const captured = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(
          Schema.Struct({
            annotations: Schema.Record(Schema.String, Schema.String),
            message: Schema.String,
          }),
        ),
      )(diagnostics[0]);
      expect(captured.annotations).toEqual({ failureCategory, reasonCode });
      expect(diagnostics.join('\n')).not.toMatch(/readKey/u);
      expect(logEntries.join('\n')).not.toMatch(/PRIVATE_|lastStage|reason"|cause"|principalId/u);
    }
  }),
);

it.effect('adds no diagnostic beyond the Read record for denied or unavailable Core read failures', () =>
  Effect.gen(function* preserveExpectedReadFailures() {
    for (const [failure, expected] of coreFailures) {
      if (expected.kind !== 'forbidden' && expected.kind !== 'unavailable') {
        continue;
      }
      const failingRuntime: ReadRuntimeService = { ...readRuntime, runRead: () => Effect.fail(failure) };
      const handler = makeGovernedReadHttpHandler({
        authenticatePrincipal: () => Effect.succeed(principal),
        problems,
        registration,
      });
      const logEntries: string[] = [];
      const exit = yield* handler({
        payload: { query: 'fixture' },
        request: { headers: Headers.fromInput({ 'x-correlation-id': 'expected-read-failure' }) },
      }).pipe(
        Effect.exit,
        Effect.provideService(ReadRuntime, failingRuntime),
        Effect.provideService(HttpServerRequest.HttpServerRequest, requestService),
        Effect.provideService(Logger.CurrentLoggers, capturedLoggers(logEntries)),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toEqual(expected);
      }
      expect(diagnosticsOf(logEntries)).toEqual([]);
    }
  }),
);

it.effect('maps only schema-declared owner failures to concrete public Problems', () =>
  Effect.gen(function* mapsDeclaredOwnerFailure() {
    class DeclaredHttpDomainFailure extends Schema.TaggedError<DeclaredHttpDomainFailure>()(
      'DeclaredHttpDomainFailure',
      { reasonCode: Schema.Literal('PURPOSE_NOT_ALLOWED') },
    ) {}
    const DeclaredHttpDomainProblemSchema = Schema.TaggedStruct('DeclaredHttpDomainProblem', {
      detail: Schema.String,
      reasonCode: Schema.Literal('PURPOSE_NOT_ALLOWED'),
      status: Schema.Literal(422),
      title: Schema.String,
      type: Schema.String,
    });
    const domainRegistration = defineRead(
      {
        ...registration.descriptor,
        domainErrorSchema: DeclaredHttpDomainFailure,
      },
      () =>
        Effect.fail(
          new DeclaredHttpDomainFailure({
            reasonCode: 'PURPOSE_NOT_ALLOWED',
          }),
        ),
      () => Effect.succeed({}),
      () => ({ kind: 'module', moduleId: 'core.shell' }),
    );
    // SAFETY: This test double exercises only the handler's runRead call and deliberately omits no
    // other ReadRuntimeService member; remove when the generic runtime interface exposes a test port.
    const domainRuntime = {
      runRead: () =>
        Effect.fail(
          new DeclaredHttpDomainFailure({
            reasonCode: 'PURPOSE_NOT_ALLOWED',
          }),
        ),
    } as ReadRuntimeService;
    const handler = makeGovernedReadHttpHandler({
      authenticatePrincipal: () => Effect.succeed(principal),
      mapDomainError: (error: DeclaredHttpDomainFailure) => ({
        _tag: 'DeclaredHttpDomainProblem' as const,
        detail: 'The requested purpose is not allowed.',
        reasonCode: error.reasonCode,
        status: 422 as const,
        title: 'Request cannot be fulfilled',
        type: 'https://ontos.test/problems/domain-policy',
      }),
      problems,
      registration: domainRegistration,
    });
    const exit = yield* Effect.exit(
      handler({
        payload: { query: 'fixture' },
        request: {
          headers: Headers.fromInput({
            'x-correlation-id': 'correlation-domain',
          }),
        },
      }),
    ).pipe(
      Effect.provideService(ReadRuntime, domainRuntime),
      Effect.provideService(HttpServerRequest.HttpServerRequest, requestService),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.squash(exit.cause);
      expect(Schema.is(DeclaredHttpDomainProblemSchema)(failure)).toBe(true);
      expect(failure).toMatchObject({
        detail: expect.stringMatching(/\S/u),
        reasonCode: 'PURPOSE_NOT_ALLOWED',
        status: 422,
        title: expect.stringMatching(/\S/u),
        type: 'https://ontos.test/problems/domain-policy',
      });
    }

    const _compileOnlyInvalidMapper = () =>
      makeGovernedReadHttpHandler({
        authenticatePrincipal: () => Effect.succeed(principal),
        // @ts-expect-error Domain mappers must return a declared public Problem Details value.
        mapDomainError: () => 'not-a-problem',
        problems,
        registration: domainRegistration,
      });

    const leakingHandler = makeGovernedReadHttpHandler({
      authenticatePrincipal: () => Effect.succeed(principal),
      mapDomainError: (error: DeclaredHttpDomainFailure) => ({
        _tag: 'DeclaredHttpDomainProblem' as const,
        detail: 'The requested purpose is not allowed.',
        reasonCode: error.reasonCode,
        secret: 'owner-private-diagnostic',
        status: 422 as const,
        title: 'Request cannot be fulfilled',
        type: 'https://ontos.test/problems/domain-policy',
      }),
      problems,
      registration: domainRegistration,
    });
    const leakingExit = yield* Effect.exit(
      leakingHandler({
        payload: { query: 'fixture' },
        request: {
          headers: Headers.fromInput({
            'x-correlation-id': 'correlation-domain-leak',
          }),
        },
      }),
    ).pipe(
      Effect.provideService(ReadRuntime, domainRuntime),
      Effect.provideService(HttpServerRequest.HttpServerRequest, requestService),
    );
    expect(Exit.isFailure(leakingExit)).toBe(true);
    if (Exit.isFailure(leakingExit)) {
      expect(Cause.squash(leakingExit.cause)).toEqual(problems.internal());
    }
  }),
);

it.effect('uses the configured receiver audience instead of an HTTP audience header', () =>
  Effect.gen(function* receiverAudience() {
    observed.length = 0;
    const handler = makeGovernedReadHttpHandler({
      audience: 'test.receiver.api',
      authenticatePrincipal: () => Effect.succeed(principal),
      problems,
      registration,
    });
    yield* handler({
      payload: { query: 'fixture' },
      request: {
        headers: Headers.fromInput({
          audience: 'untrusted-request-audience',
          'x-correlation-id': 'receiver-audience-test',
        }),
      },
    }).pipe(
      Effect.provideService(ReadRuntime, readRuntime),
      Effect.provideService(HttpServerRequest.HttpServerRequest, requestService),
    );
    expect(observed.map((input) => input.audience)).toEqual(['test.receiver.api']);
  }),
);

it.layer(FetchHttpClient.layer)((suite) => {
  suite.effect("answers a governed read over HTTP with the owner's phases in server-timing", () =>
    Effect.gen(function* servedReadTiming() {
      const handler = makeGovernedReadHttpHandler({
        authenticatePrincipal: () => Effect.succeed(principal),
        problems,
        registration,
      });
      // One statement span inside the read, as the real runtime's would be.
      const counted: ReadRuntimeService = {
        runRead: (input) => readRuntime.runRead(input).pipe(Effect.withSpan('postgres')),
      };
      const response = yield* servedResponse(
        HttpServerRequest.HttpServerRequest.use((request) =>
          handler({ payload: { query: 'fixture' }, request }).pipe(
            Effect.provideService(ReadRuntime, counted),
            Effect.map((result) => HttpServerResponse.jsonUnsafe(result)),
          ),
        ),
        { authorization: 'Bearer private', 'x-correlation-id': 'served-read' },
      );
      expect(response.status).toBe(200);
      expect(response.headers['server-timing']).toContain('owner-sql-count;dur=1');
    }),
  );
});

const problemSchema = <const Kind extends string, const Status extends number>(kind: Kind, status: Status) =>
  Schema.Struct({ kind: Schema.Literal(kind), status: Schema.Literal(status) }).pipe(HttpApiSchema.status(status));
const servedReadResult = Schema.Struct({ ok: Schema.Literal(true) });

/** The status and the logs of one Read, mounted the way an owner mounts it: behind the platform's request log. */
const loggedRead = (
  runRead: ReadRuntimeService['runRead'],
  success: typeof servedReadResult = servedReadResult,
  signal: AbortSignal | null = null,
) =>
  Effect.gen(function* serveLoggedRead() {
    const api = HttpApi.make('GovernedReadLogFixture').add(
      HttpApiGroup.make('reads').add(
        HttpApiEndpoint.get('fixture', '/reads/fixture', {
          error: [
            problemSchema('authentication', 401),
            problemSchema('forbidden', 403),
            problemSchema('internal', 500),
            problemSchema('invalid', 400),
            problemSchema('not-found', 404),
            problemSchema('policy-conflict', 409),
            problemSchema('policy-ineligible', 422),
            problemSchema('unavailable', 503),
          ],
          success,
        }),
      ),
    );
    const read = makeGovernedReadHttpHandler({
      authenticatePrincipal: () => Effect.succeed(principal),
      problems,
      registration,
    });
    const handlers = HttpApiBuilder.group(api, 'reads', (group) =>
      group.handle('fixture', ({ request }) =>
        read({ payload: { query: 'fixture' }, request }).pipe(Effect.provideService(ReadRuntime, { runRead })),
      ),
    );
    const logEntries: string[] = [];
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        api.pipe(
          HttpApiBuilder.layer,
          Layer.provide(handlers),
          Layer.provide(HttpServer.layerServices),
          Layer.provideMerge(Layer.succeed(Logger.CurrentLoggers, capturedLoggers(logEntries))),
          HttpRouter.toWebHandler,
        ),
      ),
      (handler) => Effect.promise(() => handler.dispose()),
    );
    const { status } = yield* Effect.promise(() =>
      server.handler(
        new Request('https://ontos.test/reads/fixture', { headers: { 'x-correlation-id': 'logged-read' }, signal }),
        Context.empty(),
      ),
    );
    return { logEntries, status };
  });

it.effect('logs a served Read once, and keeps the request line of every answer that is an error', () =>
  Effect.gen(function* logServedReadOnce() {
    const linesOf = ({ logEntries, status }: Effect.Success<ReturnType<typeof loggedRead>>) => ({
      requestLines: logEntries.filter((entry) => entry.includes('"http.status"')).length,
      served: logEntries.filter((entry) => entry.includes('A governed Read was served')).length,
      status,
    });

    expect(linesOf(yield* loggedRead(readRuntime.runRead))).toEqual({ requestLines: 0, served: 1, status: 200 });
    const denied = new ReadPermissionDenied({ code: 'read_permission_denied', reason });
    expect(linesOf(yield* loggedRead(() => Effect.fail(denied)))).toEqual({ requestLines: 1, served: 0, status: 403 });
    const failed = new ReadHandlerExecutionError({ code: 'read_handler_execution_failed', reason });
    expect(linesOf(yield* loggedRead(() => Effect.fail(failed)))).toEqual({ requestLines: 1, served: 0, status: 500 });
    // The Read succeeded, but its answer does not encode: only the request line says the caller got a 500.
    const unencodable = servedReadResult.check(Schema.makeFilter(() => false));
    expect(linesOf(yield* loggedRead(readRuntime.runRead, unencodable))).toEqual({
      requestLines: 1,
      served: 1,
      status: 500,
    });
  }),
);

it.effect('answers a caller that left 499 once its Read has cleaned up, and 500 when that cleanup failed', () =>
  Effect.gen(function* abortedRequests() {
    for (const { cleanup, expected } of [
      { cleanup: Effect.void, expected: 499 },
      { cleanup: Effect.die(new Error('private rollback detail')), expected: 500 },
    ]) {
      const caller = new AbortController();
      const entered = yield* Deferred.make<null>();
      const cleaning = yield* Deferred.make<null>();
      const release = yield* Deferred.make<null>();
      const answer = yield* loggedRead(
        () =>
          Deferred.succeed(entered, null).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(
              Deferred.succeed(cleaning, null).pipe(Effect.andThen(Deferred.await(release)), Effect.andThen(cleanup)),
            ),
          ),
        servedReadResult,
        caller.signal,
      ).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      caller.abort();
      yield* Deferred.await(cleaning);
      expect(answer.pollUnsafe()).toBeUndefined();
      yield* Deferred.succeed(release, null);
      expect((yield* Fiber.join(answer)).status).toBe(expected);
    }
  }),
);

import { Effect, Logger, Redacted, References, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { defineAction } from '../../src/actions/definition.ts';
import { ActionRuntime } from '../../src/actions/runtime.ts';
import { runGovernedActionHttp } from '../../src/http/http-instrumentation-seam.ts';
import { defineOntosModuleManifest } from '../../src/modules/manifest.ts';
import { defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import { defineVerticalRuntimeRegistration } from '../../src/modules/runtime-registration.ts';
import { makeActionTestHarness } from '../../src/testing/actions.ts';
import { makeModuleContractFixture } from '../../src/testing/module-contract.ts';
import { fixtureActionAccess } from '../support/access-declaration-fixtures.ts';

const moduleKey = 'test.request-record';

const principal = {
  authBindingId: '10000000-0000-4000-8000-000000000001',
  authContextRef: 'better-auth-session:request-record-test',
  authMethod: 'session',
  principalId: '20000000-0000-4000-8000-000000000001',
  tenantId: '30000000-0000-4000-8000-000000000001',
} as const;

class LabelRefused extends Schema.TaggedError<LabelRefused>()('LabelRefused', {
  code: Schema.Literal('label_refused'),
  reason: Schema.String,
}) {}

/** An Action whose handler refuses with a reason that repeats what the caller sent. */
const refusingAction = defineAction(
  {
    accessDeclaration: fixtureActionAccess(moduleKey),
    accessEvidencePolicy: { captureMode: 'metadata_only', policyKey: `${moduleKey}.read.v1` },
    actionKey: `${moduleKey}.rename`,
    auditProfile: 'standard',
    domainErrorSchema: LabelRefused,
    domainEvents: {},
    entrypoint: defineTenantModuleEntrypoint({
      access: 'write',
      authorization: { kind: 'action_execution', provisioning: 'tenant_membership_default' },
      entrypointKey: `${moduleKey}.rename`,
      moduleKey,
      role: 'action',
    }),
    idempotency: 'required',
    legalEntityScope: 'optional',
    owningModuleKey: moduleKey,
    payloadSchema: Schema.Struct({ label: Schema.String }),
    policies: [],
    resultSchema: Schema.Struct({ label: Schema.String }),
    schemaVersion: '1',
  },
  Effect.fn(function* refuseLabel(payload) {
    return yield* new LabelRefused({ code: 'label_refused', reason: `${payload.label} is taken` });
  }),
);

const harness = () => {
  const base = makeModuleContractFixture({ appId: 'test-request-record', moduleId: moduleKey }).manifest;
  const manifest = defineOntosModuleManifest({
    ...base,
    publicSurface: { ...base.publicSurface, actions: [refusingAction], api: {}, components: {} },
  });
  return makeActionTestHarness({
    actionPermission: 'allowed',
    ownerRegistration: defineVerticalRuntimeRegistration({ actions: [refusingAction], manifest, outboxWorkers: [] }),
  });
};

/** Collects every log line of a step, with its annotations. */
const capturing = (entries: string[]) =>
  new Set([
    Logger.make((options) => {
      entries.push(JSON.stringify(Logger.formatStructured.log(options)));
    }),
  ]);

const LineSchema = Schema.fromJsonString(
  Schema.Struct({
    annotations: Schema.Record(Schema.String, Schema.Unknown),
    level: Schema.String,
    message: Schema.Unknown,
  }),
);

const recordsOf = (entries: readonly string[]) =>
  entries
    .filter((entry) => entry.includes('An Action request did not succeed'))
    .map((entry) => Schema.decodeUnknownSync(LineSchema)(entry));

it.effect('records which invocation was refused and with what, without any value of the request', () =>
  Effect.gen(function* refusedRequestRecord() {
    const entries: string[] = [];
    const { runtime, snapshot } = yield* harness();
    const refused = yield* runGovernedActionHttp({
      endpointHeaders: { idempotencyKey: 'rename-once', traceId: 'trace-7' },
      internalProblem: () => 'internal' as const,
      invalidCorrelationProblem: () => 'invalid' as const,
      mapError: (error) => error._tag,
      payload: { label: 'Soukroma-12' },
      principal: { authenticate: () => Effect.succeed(principal) },
      registration: refusingAction,
      requestHeaders: { authorization: Redacted.make('Bearer test'), 'x-correlation-id': 'support-42' },
    }).pipe(
      Effect.flip,
      Effect.provideService(ActionRuntime, runtime),
      Effect.provideService(Logger.CurrentLoggers, capturing(entries)),
      Effect.provideService(References.MinimumLogLevel, 'Info'),
    );

    expect(refused).toBe('LabelRefused');
    const [invocation] = snapshot().invocations;
    expect(recordsOf(entries)).toEqual([
      {
        annotations: expect.objectContaining({
          actionKey: `${moduleKey}.rename`,
          correlationId: 'support-42',
          traceId: 'trace-7',
        }),
        level: 'WARN',
        message: [
          'An Action request did not succeed',
          {
            failures: [{ code: 'label_refused', tag: 'LabelRefused' }],
            invocationId: invocation?.actionInvocationId,
          },
        ],
      },
    ]);
    expect(entries.join('\n')).not.toContain('Soukroma');
  }),
);

it.effect('records a request refused before any invocation exists, and nothing of one that succeeds', () =>
  Effect.gen(function* refusedBeforeInvocation() {
    const entries: string[] = [];
    const { runtime, snapshot } = yield* harness();
    yield* runtime
      .runAction({
        payload: { label: 'Soukroma-13' },
        principal,
        registration: refusingAction,
        transport: { correlationId: 'support-43' },
      })
      .pipe(Effect.flip, Effect.provideService(Logger.CurrentLoggers, capturing(entries)));

    expect(snapshot().invocations).toEqual([]);
    expect(recordsOf(entries).map(({ message }) => message)).toEqual([
      [
        'An Action request did not succeed',
        { failures: [expect.objectContaining({ tag: 'ActionIdempotencyKeyRequired' })] },
      ],
    ]);
    expect(entries.join('\n')).not.toContain('Soukroma');
  }),
);

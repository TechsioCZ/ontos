import { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import { Cause, Effect, Logger, Redacted, References, Schema } from 'effect';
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
// A process that installs the redacting loggers is on a storefront request path, which is what keeps bound values out
// of its query errors.
import '../../src/observability/runtime-loggers.ts';

const moduleKey = 'test.query-error';
const statement = 'update labels set label = $1';

const principal = {
  authBindingId: '10000000-0000-4000-8000-000000000001',
  authContextRef: 'better-auth-session:query-error-test',
  authMethod: 'session',
  principalId: '20000000-0000-4000-8000-000000000001',
  tenantId: '30000000-0000-4000-8000-000000000001',
} as const;

/** What the driver reports for a failed statement, as Drizzle raises it: its text and every bound value. */
const queryFailure = (value: string) =>
  new EffectDrizzleQueryError({ cause: new Error('connection terminated'), params: [value], query: statement });

class LabelRefused extends Schema.TaggedError<LabelRefused>()('LabelRefused', {
  code: Schema.Literal('label_refused'),
  reason: Schema.String,
}) {}

/** An Action whose handler dies on a failed statement that bound what the caller sent. */
const failingAction = defineAction(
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
  Effect.fn(function* failStatement(payload) {
    return yield* Effect.die(queryFailure(payload.label));
  }),
);

const harness = () => {
  const base = makeModuleContractFixture({ appId: 'test-query-error', moduleId: moduleKey }).manifest;
  const manifest = defineOntosModuleManifest({
    ...base,
    publicSurface: { ...base.publicSurface, actions: [failingAction], api: {}, components: {} },
  });
  return makeActionTestHarness({
    actionPermission: 'allowed',
    ownerRegistration: defineVerticalRuntimeRegistration({ actions: [failingAction], manifest, outboxWorkers: [] }),
  });
};

/** Collects every log line of a step, its cause included. */
const capturing = (entries: string[]) =>
  new Set([
    Logger.make((options) => {
      entries.push(JSON.stringify(Logger.formatStructured.log(options)));
    }),
  ]);

it.effect('logs the failed statement of an unexpected Action defect without any value it bound', () =>
  Effect.gen(function* defectWithBoundValues() {
    const entries: string[] = [];
    const { runtime } = yield* harness();
    const answered = yield* runGovernedActionHttp({
      endpointHeaders: { idempotencyKey: 'rename-once', traceId: 'trace-7' },
      internalProblem: () => 'internal' as const,
      invalidCorrelationProblem: () => 'invalid' as const,
      mapError: (error) => error._tag,
      payload: { label: 'Soukroma-12' },
      principal: { authenticate: () => Effect.succeed(principal) },
      registration: failingAction,
      requestHeaders: { authorization: Redacted.make('Bearer test'), 'x-correlation-id': 'support-42' },
    }).pipe(
      Effect.flip,
      Effect.provideService(ActionRuntime, runtime),
      Effect.provideService(Logger.CurrentLoggers, capturing(entries)),
      Effect.provideService(References.MinimumLogLevel, 'Info'),
    );

    expect(answered).toBe('ActionHandlerExecutionError');
    const transcript = entries.join('\n');
    expect(transcript).toContain('Unexpected Action execution defect');
    expect(transcript).toContain(statement);
    expect(transcript).not.toContain('Soukroma');
  }),
);

it.effect('keeps bound values out of a query error that another failure wraps', () =>
  Effect.sync(() => {
    const wrapped = Cause.fail(new Error('The owner write failed', { cause: queryFailure('Soukroma-13') }));
    const printed = Cause.pretty(wrapped);
    expect(printed).toContain(statement);
    expect(printed).not.toContain('Soukroma');
  }),
);

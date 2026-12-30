import { ReadDefinitionInvariantError } from '../../src/reads/read-definition-invariant-error.ts';
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { trustVerifiedGatewayPrincipalContext } from '../../src/auth/system-principal-context-provenance.ts';
import { defineOntosModuleManifest } from '../../src/modules/manifest.ts';
import { defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import { defineVerticalRuntimeRegistration } from '../../src/modules/runtime-registration.ts';
import { requireTrustedNow } from '../../src/operations/transaction-time.ts';
import { defineRead } from '../../src/reads/definition.ts';
import type { ReadLoadContext } from '../../src/reads/context.ts';
import { makeModuleContractFixture } from '../../src/testing/module-contract.ts';
import { makeReadTestHarness } from '../../src/testing/reads.ts';

const loadFormRevision = 'a'.repeat(64);

// A read here has one step, its handler, written bare or as `{ load: handler }`. A staged read adds
// `prepare` and `finish` to the same plain object; nothing else may sit on it.
const loadFormDescriptor = (readKey: string) => ({
  accessDeclaration: {
    key: `${readKey}.read`,
    kind: 'read' as const,
    modes: ['run' as const],
    placement: { group: 'inventory', level: 'basic' as const },
    risk: 'routine' as const,
    selectors: [],
  },
  accessKind: 'detail' as const,
  entrypoint: defineTenantModuleEntrypoint({
    access: 'read',
    authorization: { kind: 'protected' },
    entrypointKey: readKey,
    moduleKey: 'test.read-load',
    role: 'api',
  }),
  evidencePolicy: { captureMode: 'metadata_only' as const, policyKey: `${readKey}.evidence` },
  inputSchema: Schema.Struct({ name: Schema.String }),
  legalEntityScope: 'forbidden' as const,
  owningModuleKey: 'test.read-load',
  policies: [],
  readKey,
  resultSchema: Schema.Array(Schema.String),
  schemaVersion: '1',
});
const loadFormScope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '11111111-1111-4111-8111-111111111111',
    authContextRef: 'better-auth-session:read-load',
    authMethod: 'session',
    principalId: '22222222-2222-4222-8222-222222222222',
    tenantId: '33333333-3333-4333-8333-333333333333',
  }),
  correlationId: 'read-load',
};
const loadFormHandler = (input: { readonly name: string }, context: ReadLoadContext<{ readonly suffix: string }>) =>
  Effect.succeed({
    evidence: { resultCount: 2 },
    result: [input.name, `${context.readKey}:${context.scope.tenantId}:${context.services.suffix}`],
  });
const loadFormServices = () => Effect.succeed({ suffix: 'owner' });
/** A synthetic owner for the runtime probe, not a production module. */
const loadFormOwner = makeModuleContractFixture({ appId: 'read-load-test', moduleId: 'test.read-load' }).manifest;

// Each value below satisfies the `{ load }` type (an object that is no fresh literal may carry more keys,
// and a getter or a non-enumerable property still types as `load`), so only the definition-time check
// stands between it and a registration.
const withPrepare = { load: loadFormHandler, prepare: () => Effect.undefined };
const withPrepared = { load: loadFormHandler, prepared: {} };
const withFinish = { finish: () => Effect.undefined, load: loadFormHandler };
const withExtraKey = { extra: true, load: loadFormHandler };
const withSymbolKey = { load: loadFormHandler, [Symbol('extra')]: true };
const withHiddenLoad = Object.defineProperties({ load: loadFormHandler }, { load: { enumerable: false } });
const withLoadThatIsNoHandler = Object.defineProperties({ load: loadFormHandler }, { load: { value: 'no handler' } });
const withInheritedLoad = Object.setPrototypeOf(Object.defineProperties({}, {}), withExtraKey) satisfies object;
const handlerArray = Object.assign([loadFormHandler], { load: loadFormHandler });
// Its own property descriptor shows the handler, and reading the property gives another function.
const withSubstitutingProxy = new Proxy(
  { load: loadFormHandler },
  { get: () => () => Effect.succeed({ evidence: { resultCount: 0 }, result: [] }) },
);
// The own key is `load` alone; the steps sit on the prototype, where an own-key check does not look.
const withStepsOnPrototype = Object.setPrototypeOf({ load: loadFormHandler }, { prepare: () => Effect.undefined });

it('refuses every other shape of the { load } form at definition', () => {
  const define = (definition: { readonly load: typeof loadFormHandler }) => () =>
    defineRead(loadFormDescriptor('test.read-load.refused'), definition, loadFormServices);
  // `prepare` and `finish` are a staged read's own steps, so they define; `prepared` is no step.
  expect(define(withPrepare)).not.toThrow();
  expect(define(withFinish)).not.toThrow();
  expect(define(withPrepared)).toThrow(ReadDefinitionInvariantError);
  expect(define(withExtraKey)).toThrow(ReadDefinitionInvariantError);
  expect(define(withSymbolKey)).toThrow(ReadDefinitionInvariantError);
  expect(define(withHiddenLoad)).toThrow(ReadDefinitionInvariantError);
  expect(define(withLoadThatIsNoHandler)).toThrow(ReadDefinitionInvariantError);
  expect(define(withInheritedLoad)).toThrow(ReadDefinitionInvariantError);
  expect(define(handlerArray)).toThrow(ReadDefinitionInvariantError);
  expect(define(withStepsOnPrototype)).toThrow(ReadDefinitionInvariantError);
  expect(define(withSubstitutingProxy)).toThrow(ReadDefinitionInvariantError);
  expect(define(Object.setPrototypeOf({ load: loadFormHandler }, null))).not.toThrow();
});

it.layer(NodeCrypto.layer)('the { load } form through the read runtime', (suite) => {
  suite.effect('answers, stages and records evidence exactly as the bare handler does', () =>
    Effect.gen(function* sameRuntimeBehaviour() {
      const readKey = 'test.read-load.runtime';
      const bare = defineRead(loadFormDescriptor(readKey), loadFormHandler, loadFormServices);
      const wrapped = defineRead(loadFormDescriptor(readKey), { load: loadFormHandler }, loadFormServices);
      const run = Effect.fn('ReadLoadForm.run')(function* runReadLoadForm(registration: typeof bare) {
        const harness = yield* makeReadTestHarness({
          access: 'allowed',
          executeOwnerQuery: () => Effect.die('The handler runs no owner SQL'),
          operationTime: DateTime.toDateUtc(DateTime.makeUnsafe('2026-11-18T12:00:00.000Z')),
          ownerAuthorizationDecision: 'allowed',
          ownerRegistration: defineVerticalRuntimeRegistration({
            actions: [],
            manifest: defineOntosModuleManifest({
              ...loadFormOwner,
              publicSurface: { ...loadFormOwner.publicSurface, actions: [], api: {}, components: {} },
            }),
            outboxWorkers: [],
            reads: [registration],
          }),
          scope: loadFormScope,
        });
        const result = yield* harness.runtime.runRead({
          input: { name: 'probe' },
          principal: loadFormScope,
          registration,
          transport: { correlationId: loadFormScope.correlationId },
        });
        return { result, snapshot: harness.snapshot() };
      });
      const bareRun = yield* run(bare);
      const wrappedRun = yield* run(wrapped);
      expect(bareRun.result).toEqual(['probe', `${readKey}:${loadFormScope.tenantId}:owner`]);
      expect(wrappedRun).toEqual(bareRun);
    }),
  );

  // Without a release the owner step and the owner transaction each ask for the time; a release admission already named it.
  for (const { asked, principal, release } of [
    { asked: 2, principal: loadFormScope, release: {} },
    {
      asked: 0,
      principal: trustVerifiedGatewayPrincipalContext(loadFormScope, loadFormRevision),
      release: { compositionRevision: loadFormRevision },
    },
  ]) {
    suite.effect(
      `names the earlier of the database and the application clock as the trusted now, in ${asked} statements of its own`,
      () =>
        Effect.gen(function* twoClocks() {
          const stored = DateTime.makeUnsafe('2026-11-18T12:00:00.000Z');
          const registration = defineRead(
            loadFormDescriptor('test.read-load.clock'),
            {
              load: (_input, { prepared }: ReadLoadContext<{ readonly suffix: string }, DateTime.Utc>) =>
                Effect.succeed({ evidence: { resultCount: 1 }, result: [DateTime.formatIso(prepared)] }),
              prepare: (_input, context) => requireTrustedNow(context),
            },
            loadFormServices,
          );
          const harness = yield* makeReadTestHarness({
            access: 'allowed',
            executeOwnerQuery: () => Effect.die('The read runs no owner SQL'),
            operationTime: DateTime.toDateUtc(stored),
            ...release,
            ownerAuthorizationDecision: 'allowed',
            ownerRegistration: defineVerticalRuntimeRegistration({
              actions: [],
              manifest: defineOntosModuleManifest({
                ...loadFormOwner,
                publicSurface: { ...loadFormOwner.publicSurface, actions: [], api: {}, components: {} },
              }),
              outboxWorkers: [],
              reads: [registration],
            }),
            scope: principal,
          });
          const nowWith = Effect.fn('ReadLoadForm.nowWith')(function* nowWith(applicationAhead: number) {
            const local = stored.pipe(DateTime.add({ milliseconds: applicationAhead }));
            yield* local.pipe(DateTime.toEpochMillis, TestClock.setTime);
            return yield* harness.runtime.runRead({
              input: { name: 'clock' },
              principal,
              registration,
              transport: { correlationId: loadFormScope.correlationId },
            });
          });
          expect(yield* nowWith(-20)).toEqual(['2026-11-18T11:59:59.980Z']);
          expect(yield* nowWith(20)).toEqual(['2026-11-18T12:00:00.000Z']);
          expect(yield* nowWith(5000)).toEqual(['2026-11-18T12:00:00.000Z']);
          const clockReads = harness
            .snapshot()
            .statements.filter((statement) => statement === 'select transaction_timestamp() as operation_at');
          expect(clockReads).toHaveLength(3 * asked);
        }),
    );
  }
});

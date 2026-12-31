import { ReadDefinitionInvariantError } from '../../src/reads/read-definition-invariant-error.ts';
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { GatewayAssertionReplayError } from '../../src/auth/gateway-assertion-replay-error.ts';
import {
  trustRepeatableReadPrincipalContext,
  trustVerifiedGatewayPrincipalContext,
} from '../../src/auth/system-principal-context-provenance.ts';
import { defineOntosModuleManifest } from '../../src/modules/manifest.ts';
import { defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import { defineVerticalRuntimeRegistration } from '../../src/modules/runtime-registration.ts';
import { OperationContextUnavailable } from '../../src/operations/errors.ts';
import { trustedNow, trustedNowAtLatest } from '../../src/operations/transaction-time.ts';
import { ReadPermissionDenied } from '../../src/reads/errors.ts';
import { defineRead } from '../../src/reads/definition.ts';
import type { ReadFinishContext, ReadLoadContext } from '../../src/reads/context.ts';
import { makeModuleContractFixture } from '../../src/testing/module-contract.ts';
import { makeReadTestHarness } from '../../src/testing/reads.ts';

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

  suite.effect('gives every step the database clock, wherever the application clock stands', () =>
    Effect.gen(function* twoClocks() {
      const stored = DateTime.makeUnsafe('2026-11-18T12:00:00.000Z');
      const registration = defineRead(
        loadFormDescriptor('test.read-load.clock'),
        {
          finish: (_input, { loaded, prepared }: ReadFinishContext<DateTime.Utc, DateTime.Utc>) =>
            trustedNow.pipe(
              Effect.map((finished) => ({
                evidence: { resultCount: 1 },
                result: [prepared, loaded, finished].map(DateTime.formatIso),
              })),
            ),
          load: (_input, _context: ReadLoadContext<{ readonly suffix: string }, DateTime.Utc>) => trustedNow,
          prepare: () => trustedNow,
        },
        loadFormServices,
      );
      const harness = yield* makeReadTestHarness({
        access: 'allowed',
        executeOwnerQuery: () => Effect.die('The read runs no owner SQL'),
        operationTime: DateTime.toDateUtc(stored),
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
      const nowWith = Effect.fn('ReadLoadForm.nowWith')(function* nowWith(applicationAhead: number) {
        const local = stored.pipe(DateTime.add({ milliseconds: applicationAhead }));
        yield* local.pipe(DateTime.toEpochMillis, TestClock.setTime);
        return yield* harness.runtime.runRead({
          input: { name: 'clock' },
          principal: loadFormScope,
          registration,
          transport: { correlationId: loadFormScope.correlationId },
        });
      });
      const databaseTime = '2026-11-18T12:00:00.000Z';
      for (const applicationAhead of [-300_000, -5000, -20, 20, 5000, 300_000]) {
        expect(yield* nowWith(applicationAhead)).toEqual([databaseTime, databaseTime, databaseTime]);
      }
      expect(yield* Effect.flip(trustedNow)).toBeInstanceOf(OperationContextUnavailable);
    }),
  );

  suite.effect('has an assertion nothing redeemed judged at the database instant before any owner step runs', () =>
    Effect.gen(function* leasedRead() {
      const stored = DateTime.makeUnsafe('2026-11-18T12:00:00.000Z');
      const compositionRevision = 'a'.repeat(64);
      const verified = trustVerifiedGatewayPrincipalContext(loadFormScope, compositionRevision, undefined, {
        appId: 'pricing',
        buildMarker: 'pricing@1',
        principalId: '44444444-4444-4444-8444-444444444444',
      });
      let loads = 0;
      const registration = defineRead(
        loadFormDescriptor('test.read-load.lease'),
        {
          load: Effect.fnUntraced(function* countLoad(
            _input: { readonly name: string },
            _context: ReadLoadContext<{ readonly suffix: string }>,
          ) {
            loads += 1;
            return { evidence: { resultCount: 1 }, result: [DateTime.formatIso(yield* trustedNowAtLatest)] };
          }),
        },
        loadFormServices,
      );
      const harness = yield* makeReadTestHarness({
        access: 'allowed',
        compositionRevision,
        executeOwnerQuery: () => Effect.die('The read runs no owner SQL'),
        operationTime: DateTime.toDateUtc(stored),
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
      const judged: string[] = [];
      const present = (usable: boolean) => {
        let admitted = false;
        return harness.runtime.runRead({
          input: { name: 'lease' },
          principal: trustRepeatableReadPrincipalContext(verified, {
            admit: Effect.fnUntraced(function* judge(databaseNow: DateTime.Utc) {
              judged.push(DateTime.formatIso(databaseNow));
              if (!usable) {
                return yield* new GatewayAssertionReplayError({ reason: 'The assertion has ended' });
              }
              admitted = true;
              return yield* Effect.void;
            }),
            admitted: Effect.sync(() => admitted),
          }),
          registration,
          transport: { correlationId: loadFormScope.correlationId },
        });
      };
      for (const applicationAhead of [-300_000, -20, 20, 300_000]) {
        yield* stored.pipe(DateTime.add({ milliseconds: applicationAhead }), DateTime.toEpochMillis, TestClock.setTime);
        // The owner judges what others stated from the instant the admission already carried.
        expect(yield* present(true)).toEqual(['2026-11-18T12:00:00.001Z']);
      }
      expect(loads).toBe(4);
      expect(yield* Effect.flip(present(false))).toBeInstanceOf(ReadPermissionDenied);
      expect(loads).toBe(4);
      expect(new Set(judged)).toEqual(new Set(['2026-11-18T12:00:00.000Z']));
      expect(harness.snapshot().statements.filter((sql) => sql.startsWith('select clock_timestamp() as'))).toEqual([]);
    }),
  );
});

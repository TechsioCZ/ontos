import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import {
  OwnerCoverageOperationKeySchema,
  OwnerReadPageSchema,
  OwnerReadRequestSchema,
  OwnerReadRowSchema,
  SearchOwnerModuleIdSchema,
} from '../../src/search/coverage/contract.ts';
import type {
  CurrentReadDecision,
  OwnerReadContext,
  OwnerReadOutcome,
  OwnerReadPage,
  OwnerReadPolicy,
  OwnerReadRequest,
} from '../../src/search/coverage/contract.ts';
import { makeOwnerCoverageReader } from '../../src/search/coverage/runtime.ts';
import type { OwnerReadPageInput } from '../../src/search/coverage/runtime.ts';
import { callOkSchema, declaredCall, moduleOperation } from '../../src/sdk/index.ts';

const tenantId = '00000000-0000-4000-8000-000000000001';
const principalId = '00000000-0000-4000-8000-000000000002';
const ownerModuleId = Schema.decodeSync(SearchOwnerModuleIdSchema)('owner.catalog');
const operationKey = Schema.decodeSync(OwnerCoverageOperationKeySchema)('owner.catalog.controlled-set');
const operation = moduleOperation({
  kind: 'read',
  path: '/reads/controlled-set',
  provider: { entrypointKey: 'owner.catalog.controlled-set', moduleId: 'owner.catalog', schemaVersion: '1' },
  request: OwnerReadRequestSchema,
  response: OwnerReadPageSchema,
});
const calls = { records: declaredCall(operation, 'search.owner-records') };
const principal = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authBindingId: '00000000-0000-4000-8000-000000000003',
  authContextRef: 'session:search-coverage',
  authMethod: 'session',
  principalId,
  tenantId,
});
const row = (resourceId: string) =>
  Schema.decodeSync(OwnerReadRowSchema)({
    fields: [{ key: 'name', value: resourceId }],
    ref: { moduleId: 'owner.catalog', resourceId, resourceType: 'owner.catalog.record', tenantId },
    revision: '1',
  });
const one = row('one');
const two = row('two');
const instant = DateTime.makeUnsafe(Date.parse('2026-12-01T10:00:00.000Z'));
const request: OwnerReadPageInput = {
  callName: 'records',
  predicate: { status: 'active' },
  sort: { direction: 'asc', key: 'id' },
  time: { kind: 'current' },
};

const page = (
  input: OwnerReadRequest,
  rows: Extract<OwnerReadPage, { kind: 'page' }>['rows'],
  position: Extract<OwnerReadPage, { kind: 'page' }>['position'],
): Extract<OwnerReadPage, { kind: 'page' }> => ({
  coverage: {
    binding: input.binding,
    consistency: { asOf: instant, key: 'revision:1', kind: 'revision' },
    evidenceRef: 'owner-set:1',
    kind: 'owner-set',
    operationKey,
    ownerModuleId,
  },
  kind: 'page',
  position,
  rows,
});
const nextRequest = (outcome: OwnerReadOutcome): OwnerReadPageInput => {
  expect(outcome.kind).toBe('incomplete');
  if (outcome.kind === 'incomplete' && outcome.next.kind === 'continue') {
    return { ...request, continuation: outcome.next.continuation };
  }
  return { ...request, continuation: {} };
};
const fixture = (
  answer: (input: OwnerReadRequest) => OwnerReadPage = (input) =>
    input.cursor === undefined
      ? page(input, [one], { cursor: 'page:2', kind: 'more' })
      : page(input, [two], { kind: 'end' }),
  policyOverrides: Partial<OwnerReadPolicy> = {},
) => {
  const invocations: OwnerReadRequest[] = [];
  let authorizationChecks = 0;
  const policy: OwnerReadPolicy = {
    authorizeCurrent: () => {
      authorizationChecks += 1;
      return Effect.succeed({ kind: 'allowed', scopeRevision: 'scope:1' });
    },
    authorizeRow: () => Effect.succeed('allowed'),
    validateRequest: () => Effect.succeed('valid'),
    verifyCoverage: () => Effect.succeed('valid'),
    verifyRow: () => Effect.succeed('valid'),
    ...policyOverrides,
  };
  const context: OwnerReadContext = {
    call: (_name: string, ...args: readonly unknown[]) =>
      Schema.decodeUnknownEffect(Schema.toType(OwnerReadRequestSchema))(args[0]).pipe(
        Effect.orDie,
        Effect.map((input) => {
          invocations.push(input);
          return callOkSchema(Schema.toType(OwnerReadPageSchema)).make({ value: answer(input) });
        }),
      ),
    configurationRevision: 'config:1',
    consumer: 'ontos-search',
    consumerScope: 'staff:catalog',
    purpose: 'structured-read',
    scope: { ...principal, correlationId: 'coverage:1' },
  };
  return {
    authorizationChecks: () => authorizationChecks,
    context,
    invocations,
    reader: makeOwnerCoverageReader(calls, policy),
  };
};

it.effect('accumulates a known authorized set across pages, preserving one owner consistency basis', () =>
  Effect.gen(function* coverageScenario1() {
    const f = fixture();
    const first = yield* f.reader.readPage(request, f.context);
    expect(first.kind).toBe('incomplete');
    const result = yield* f.reader.readPage(nextRequest(first), {
      ...f.context,
      scope: { ...f.context.scope, correlationId: 'coverage:2' },
    });
    expect(result.kind).toBe('complete');
    if (result.kind === 'complete') {
      expect(result.rows.map(({ ref }) => ref.resourceId)).toEqual(['one', 'two']);
    }
    expect(f.invocations[1]?.cursor).toBe('page:2');
    expect(f.invocations[1]?.consistency?.kind).toBe('revision');
    expect(f.authorizationChecks()).toBe(6);
  }),
);

it.effect('a final transport page and ANN-like rows without owner coverage never prove completeness', () =>
  Effect.gen(function* coverageScenario2() {
    const f = fixture((input) => ({ ...page(input, [one], { kind: 'end' }), coverage: { kind: 'unproven' } }));
    expect(yield* f.reader.readPage(request, f.context)).toEqual({
      kind: 'incomplete',
      next: { kind: 'restart' },
      rows: [one],
    });
  }),
);

it.effect('owner-proven zero is complete; unsupported and unavailable are never a zero', () =>
  Effect.gen(function* coverageScenario3() {
    const zero = fixture((input) => page(input, [], { kind: 'end' }));
    expect((yield* zero.reader.readPage(request, zero.context)).kind).toBe('complete');
    for (const kind of ['unsupported', 'unavailable'] as const) {
      const f = fixture(() => ({ kind }));
      expect((yield* f.reader.readPage(request, f.context)).kind).toBe('unavailable');
    }
  }),
);

it.effect('revocation between pages rechecks Current authorization and sends no second owner read', () =>
  Effect.gen(function* coverageScenario4() {
    let decision: CurrentReadDecision = { kind: 'allowed', scopeRevision: 'scope:1' };
    const f = fixture(undefined, { authorizeCurrent: () => Effect.succeed(decision) });
    const first = yield* f.reader.readPage(request, f.context);
    decision = { kind: 'denied' };
    expect(yield* f.reader.readPage(nextRequest(first), f.context)).toEqual({ kind: 'unavailable', reason: 'denied' });
    expect(f.invocations).toHaveLength(1);
  }),
);

it.effect(
  'changed predicate, sort, consumer, configuration, Legal Entity or effective principal invalidates continuation',
  () =>
    Effect.gen(function* coverageScenario5() {
      const f = fixture();
      const first = yield* f.reader.readPage(request, f.context);
      const resumed = nextRequest(first);
      const otherPrincipal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
        ...principal,
        principalId: '00000000-0000-4000-8000-000000000009',
      });
      const entityPrincipal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
        ...principal,
        legalEntityId: '00000000-0000-4000-8000-000000000008',
      });
      const changes: readonly [OwnerReadPageInput, OwnerReadContext][] = [
        [{ ...resumed, predicate: { status: 'inactive' } }, f.context],
        [{ ...resumed, sort: { direction: 'desc', key: 'id' } }, f.context],
        [resumed, { ...f.context, consumer: 'commerce-search' }],
        [resumed, { ...f.context, purpose: 'other-purpose' }],
        [resumed, { ...f.context, configurationRevision: 'config:2' }],
        [resumed, { ...f.context, scope: { ...otherPrincipal, correlationId: 'coverage:2' } }],
        [resumed, { ...f.context, scope: { ...entityPrincipal, correlationId: 'coverage:2' } }],
      ];
      for (const [input, context] of changes) {
        expect(yield* f.reader.readPage(input, context)).toEqual({
          kind: 'incomplete',
          next: { kind: 'restart' },
          rows: [],
        });
      }
      expect(f.invocations).toHaveLength(1);
    }),
);

it.effect('forged or copied continuation data cannot become a cursor or a permission grant', () =>
  Effect.gen(function* coverageScenario6() {
    const f = fixture();
    const first = yield* f.reader.readPage(request, f.context);
    const copied =
      first.kind === 'incomplete' && first.next.kind === 'continue' ? structuredClone(first.next.continuation) : {};
    for (const continuation of [{ cursor: 'page:2' }, copied]) {
      expect(yield* f.reader.readPage({ ...request, continuation }, f.context)).toEqual({
        kind: 'incomplete',
        next: { kind: 'restart' },
        rows: [],
      });
    }
    expect(f.invocations).toHaveLength(1);
  }),
);

it.effect('unsupported or changed owner consistency yields verified partial rows and restart, not complete', () =>
  Effect.gen(function* coverageScenario7() {
    for (const kind of ['unsupported', 'changed'] as const) {
      const f = fixture((input) => {
        const result = page(input, input.cursor === undefined ? [one] : [two], {
          cursor: input.cursor === undefined ? 'page:2' : 'page:3',
          kind: 'more',
        });
        if (input.cursor === undefined || result.coverage.kind !== 'owner-set') {
          return result;
        }
        return {
          ...result,
          coverage: {
            ...result.coverage,
            consistency:
              kind === 'unsupported' ? { kind: 'unsupported' } : { asOf: instant, key: 'revision:2', kind: 'revision' },
          },
        };
      });
      const first = yield* f.reader.readPage(request, f.context);
      expect(yield* f.reader.readPage(nextRequest(first), f.context)).toEqual({
        kind: 'incomplete',
        next: { kind: 'restart' },
        rows: [one, two],
      });
    }
  }),
);

it.effect('wrong predicate binding and rejected owner proof cannot certify complete coverage', () =>
  Effect.gen(function* coverageScenario8() {
    const f = fixture((input) => {
      const result = page(input, [one], { kind: 'end' });
      if (result.coverage.kind !== 'owner-set') {
        return result;
      }
      return {
        ...result,
        coverage: { ...result.coverage, binding: { ...input.binding, predicateFingerprint: 'wrong' } },
      };
    });
    expect((yield* f.reader.readPage(request, f.context)).kind).toBe('incomplete');
    const rejected = fixture((input) => page(input, [one], { kind: 'end' }), {
      verifyCoverage: () => Effect.succeed('invalid'),
    });
    expect((yield* rejected.reader.readPage(request, rejected.context)).kind).toBe('incomplete');
  }),
);

it.effect('a repeated identity or looping owner cursor cannot double-count or silently omit records', () =>
  Effect.gen(function* coverageScenario9() {
    const duplicates = fixture((input) =>
      page(input, [one], input.cursor === undefined ? { cursor: 'page:2', kind: 'more' } : { kind: 'end' }),
    );
    const first = yield* duplicates.reader.readPage(request, duplicates.context);
    expect((yield* duplicates.reader.readPage(nextRequest(first), duplicates.context)).kind).toBe('incomplete');
    const loop = fixture((input) =>
      page(input, input.cursor === undefined ? [one] : [two], { cursor: 'same', kind: 'more' }),
    );
    const started = yield* loop.reader.readPage(request, loop.context);
    const result = yield* loop.reader.readPage(nextRequest(started), loop.context);
    expect(result.kind === 'incomplete' && result.next.kind).toBe('restart');
  }),
);

it.effect('previously emitted rows are reauthorized and cannot survive revocation in a complete response', () =>
  Effect.gen(function* coverageScenario10() {
    let hidden = false;
    const f = fixture(undefined, {
      authorizeRow: (value) => Effect.succeed(hidden && value.ref.resourceId === 'one' ? 'denied' : 'allowed'),
    });
    const first = yield* f.reader.readPage(request, f.context);
    hidden = true;
    expect(yield* f.reader.readPage(nextRequest(first), f.context)).toEqual({
      kind: 'incomplete',
      next: { kind: 'restart' },
      rows: [two],
    });
  }),
);

it.effect('Commerce returns no continuation token retaining customer query hashes or row history', () =>
  Effect.gen(function* coverageScenario11() {
    const f = fixture();
    const context: OwnerReadContext = { ...f.context, consumer: 'commerce-search' };
    const result = yield* f.reader.readPage(request, context);
    expect(result).toEqual({ kind: 'incomplete', next: { kind: 'restart' }, rows: [one] });
    const internal = yield* f.reader.readPage(request, f.context);
    expect(yield* f.reader.readPage(nextRequest(internal), context)).toEqual({
      kind: 'incomplete',
      next: { kind: 'restart' },
      rows: [],
    });
    expect(f.invocations).toHaveLength(2);
  }),
);

it.effect('stale owner facts cannot survive a Current partial or complete read', () =>
  Effect.gen(function* coverageScenario12() {
    const f = fixture((input) => page(input, [one, two], { kind: 'end' }), {
      verifyRow: (value) => Effect.succeed(value.ref.resourceId === 'one' ? 'invalid' : 'valid'),
    });
    expect(yield* f.reader.readPage(request, f.context)).toEqual({
      kind: 'incomplete',
      next: { kind: 'restart' },
      rows: [two],
    });
  }),
);

it.effect('a supported authorized historical cut carries its real time instead of being relabeled Current', () =>
  Effect.gen(function* coverageScenario13() {
    const f = fixture((input) => page(input, [one], { kind: 'end' }));
    const result = yield* f.reader.readPage({ ...request, time: { instant, kind: 'at' } }, f.context);
    expect(result.kind).toBe('complete');
    if (result.kind === 'complete') {
      expect(result.coverage.binding.time.kind).toBe('at');
    }
    const otherTime = DateTime.makeUnsafe(Date.parse('2026-12-01T11:00:00.000Z'));
    expect((yield* f.reader.readPage({ ...request, time: { instant: otherTime, kind: 'at' } }, f.context)).kind).toBe(
      'incomplete',
    );
  }),
);

it.effect('unsupported owner predicates and unregistered calls never reach governed retrieval', () =>
  Effect.gen(function* coverageScenario14() {
    const f = fixture(undefined, { validateRequest: () => Effect.succeed('unsupported') });
    expect(yield* f.reader.readPage(request, f.context)).toEqual({ kind: 'unavailable', reason: 'unsupported' });
    expect(f.invocations).toHaveLength(0);
    const registered = fixture();
    expect(yield* registered.reader.readPage({ ...request, callName: 'toString' }, registered.context)).toEqual({
      kind: 'unavailable',
      reason: 'unsupported',
    });
    expect(registered.invocations).toHaveLength(0);
  }),
);

it.effect('mutating previously released payloads cannot tamper with retained continuation evidence', () =>
  Effect.gen(function* coverageScenario15() {
    const payload = { label: 'original' };
    const changed = { ...row('mutable'), fields: [{ key: 'payload', value: payload }] };
    const f = fixture((input) => page(input, [changed], { cursor: 'page:2', kind: 'more' }));
    const first = yield* f.reader.readPage(request, f.context);
    payload.label = 'tampered';
    expect(yield* f.reader.readPage(nextRequest(first), f.context)).toEqual({
      kind: 'incomplete',
      next: { kind: 'restart' },
      rows: [],
    });
    expect(f.invocations).toHaveLength(1);
  }),
);

it.effect('a changed authorization scope or revoked release gate cannot issue a complete result', () =>
  Effect.gen(function* coverageScenario16() {
    let revision = 'scope:1';
    const f = fixture(undefined, {
      authorizeCurrent: () => Effect.succeed({ kind: 'allowed', scopeRevision: revision }),
    });
    const first = yield* f.reader.readPage(request, f.context);
    revision = 'scope:2';
    expect(yield* f.reader.readPage(nextRequest(first), f.context)).toEqual({
      kind: 'incomplete',
      next: { kind: 'restart' },
      rows: [],
    });
    expect(f.invocations).toHaveLength(1);
    let authorizations = 0;
    const revoked = fixture((input) => page(input, [one], { kind: 'end' }), {
      authorizeCurrent: () => {
        authorizations += 1;
        return Effect.succeed(authorizations >= 3 ? { kind: 'denied' } : { kind: 'allowed', scopeRevision: 'scope:1' });
      },
    });
    expect(yield* revoked.reader.readPage(request, revoked.context)).toEqual({ kind: 'unavailable', reason: 'denied' });
  }),
);

it.effect('the owner verifier sees the accumulated authorized set, not just pagination metadata', () =>
  Effect.gen(function* coverageScenario17() {
    const observed: string[][] = [];
    const f = fixture(undefined, {
      verifyCoverage: (_coverage, _context, set) => {
        const identities = set.rows.map(({ ref }) => ref.resourceId);
        observed.push(identities);
        return Effect.succeed(!set.endOfSet || identities.join(',') === 'one,two' ? 'valid' : 'invalid');
      },
    });
    const first = yield* f.reader.readPage(request, f.context);
    expect((yield* f.reader.readPage(nextRequest(first), f.context)).kind).toBe('complete');
    expect(observed).toEqual([['one'], ['one', 'two']]);
    const omitted = fixture((input) => page(input, [one], { kind: 'end' }), {
      verifyCoverage: (_coverage, _context, set) =>
        Effect.succeed(set.endOfSet && set.rows.length !== 2 ? 'invalid' : 'valid'),
    });
    expect((yield* omitted.reader.readPage(request, omitted.context)).kind).toBe('incomplete');
  }),
);

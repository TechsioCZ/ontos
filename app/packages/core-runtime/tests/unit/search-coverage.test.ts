import { DateTime, Deferred, Effect, Exit, Fiber, Schema, Scope } from 'effect';
import { expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { OwnerReadAccess } from '../../src/search/owner-coverage/access.ts';
import {
  OwnerCoverageOperationKeySchema,
  OwnerReadPageSchema,
  OwnerReadRequestSchema,
  OwnerReadRowSchema,
  SearchOwnerModuleIdSchema,
} from '../../src/search/owner-coverage/contract.ts';
import type {
  CurrentReadDecision,
  OwnerReadContext,
  OwnerReadOutcome,
  OwnerReadPage,
  OwnerReadPolicy,
  OwnerReadRequest,
  OwnerReadRow,
} from '../../src/search/owner-coverage/contract.ts';
import { makeOwnerCoverageReader } from '../../src/search/owner-coverage/runtime.ts';
import type { OwnerReadPageInput } from '../../src/search/owner-coverage/runtime.ts';
import { callOkSchema, declaredCall, moduleOperation } from '../../src/sdk/index.ts';

const tenantId = '00000000-0000-4000-8000-000000000001';
const principalId = '00000000-0000-4000-8000-000000000002';
const fixtures = Effect.gen(function* coverageFixtures() {
  const ownerModuleId = yield* Schema.decodeUnknownEffect(SearchOwnerModuleIdSchema)('owner.catalog');
  const operationKey = yield* Schema.decodeUnknownEffect(OwnerCoverageOperationKeySchema)(
    'owner.catalog.controlled-set',
  );
  const operation = moduleOperation({
    kind: 'read',
    path: '/reads/controlled-set',
    provider: { entrypointKey: 'owner.catalog.controlled-set', moduleId: 'owner.catalog', schemaVersion: '1' },
    request: OwnerReadRequestSchema,
    response: OwnerReadPageSchema,
  });
  const calls = { records: declaredCall(operation, 'search.owner-records') };
  const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
    authBindingId: '00000000-0000-4000-8000-000000000003',
    authContextRef: 'session:search-coverage',
    authMethod: 'session',
    principalId,
    tenantId,
  });
  const row = (resourceId: string, tenant = tenantId) =>
    Schema.decodeUnknownEffect(OwnerReadRowSchema)({
      fields: [{ key: 'name', value: resourceId }],
      ref: { moduleId: 'owner.catalog', resourceId, resourceType: 'owner.catalog.record', tenantId: tenant },
      revision: '1',
    });
  const one = yield* row('one');
  const two = yield* row('two');
  const instant = DateTime.makeUnsafe({ day: 1, hour: 10, month: 12, year: 2026 });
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
  const fixture = Effect.fn('CoverageTest.fixture')(function* fixture(
    answer: (input: OwnerReadRequest) => OwnerReadPage = (input) =>
      input.cursor === undefined
        ? page(input, [one], { cursor: 'page:2', kind: 'more' })
        : page(input, [two], { kind: 'end' }),
    policyOverrides: Partial<OwnerReadPolicy> = {},
  ) {
    const reader = yield* makeOwnerCoverageReader();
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
          Effect.flatMap((input) => {
            invocations.push(input);
            return Schema.decodeUnknownEffect(OwnerReadPageSchema.pipe(Schema.toType, callOkSchema))({
              _tag: 'Ok',
              value: answer(input),
            }).pipe(Effect.orDie);
          }),
        ),
      configurationRevision: 'config:1',
      consumer: 'ontos-search',
      consumerScope: 'staff:catalog',
      purpose: 'structured-read',
      scope: { ...principal, correlationId: 'coverage:1' },
    };
    return {
      access: { calls, context, policy },
      authorizationChecks: () => authorizationChecks,
      context,
      invocations,
      reader,
      readPage: (input: OwnerReadPageInput, authority: OwnerReadContext = context) =>
        reader.readPage(input).pipe(Effect.provideService(OwnerReadAccess, { calls, context: authority, policy })),
    };
  });
  return { fixture, instant, nextRequest, one, page, principal, request, row, two };
});

it.effect('accumulates a known authorized set across pages, preserving one owner consistency basis', () =>
  Effect.gen(function* coverageScenario1() {
    const { fixture, nextRequest, request } = yield* fixtures;
    const f = yield* fixture();
    const first = yield* f.readPage(request, f.context);
    expect(first.kind).toBe('incomplete');
    const result = yield* f.readPage(nextRequest(first), {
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

it.effect('J7-07: equal business numbers retain distinct owner identities and company access across pages', () =>
  Effect.gen(function* companyRecords() {
    const { fixture, nextRequest, page, principal, request, row } = yield* fixtures;
    const companyA = '00000000-0000-4000-8000-000000000008';
    const companyB = '00000000-0000-4000-8000-000000000009';
    const fields = [{ key: 'businessNumber', value: 'INV-42' }];
    const a = { ...(yield* row('record-a')), fields };
    const b = { ...(yield* row('record-b')), fields };
    const records = [
      { company: companyA, record: a },
      { company: companyB, record: b },
    ];
    const grants = new Set([companyA, companyB]);
    const f = yield* fixture(
      (input) =>
        input.cursor === undefined
          ? page(input, [a], { cursor: 'page:2', kind: 'more' })
          : page(input, [b], { kind: 'end' }),
      {
        authorizeRow: ({ ref }, { scope }) => {
          const owner = records.find(
            ({ record }) =>
              record.ref.tenantId === ref.tenantId &&
              record.ref.moduleId === ref.moduleId &&
              record.ref.resourceType === ref.resourceType &&
              record.ref.resourceId === ref.resourceId,
          );
          return Effect.succeed(
            owner !== undefined &&
              scope.principalId === principalId &&
              grants.has(owner.company) &&
              (scope.legalEntityId === undefined || scope.legalEntityId === owner.company)
              ? 'allowed'
              : 'denied',
          );
        },
      },
    );
    const both = yield* f.readPage(nextRequest(yield* f.readPage(request)));
    expect(both.kind).toBe('complete');
    if (both.kind === 'complete') {
      expect(both.rows).toEqual([a, b]);
    }

    const scoped = (legalEntityId: string) =>
      Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({ ...principal, legalEntityId }).pipe(
        Effect.map((identity) => ({ ...f.context, scope: { ...identity, correlationId: 'coverage:company' } })),
      );
    const onlyA = yield* scoped(companyA);
    const onlyB = yield* scoped(companyB);
    const first = yield* f.readPage(request, onlyA);
    expect(yield* f.readPage(nextRequest(first), onlyA)).toEqual({
      kind: 'incomplete',
      next: { kind: 'restart' },
      rows: [a],
    });
    const resumed = nextRequest(yield* f.readPage(request, onlyA));
    const before = f.invocations.length;
    expect(yield* f.readPage(resumed, onlyB)).toEqual({ kind: 'incomplete', next: { kind: 'restart' }, rows: [] });
    expect(f.invocations).toHaveLength(before);
    expect(yield* f.readPage(request, onlyB)).toEqual({ kind: 'incomplete', next: { kind: 'restart' }, rows: [] });
    const tenantPage = yield* f.readPage(request);
    grants.delete(companyA);
    expect(yield* f.readPage(nextRequest(tenantPage))).toEqual({
      kind: 'incomplete',
      next: { kind: 'restart' },
      rows: [b],
    });
  }),
);

it.effect('J9-04: top-k cannot match the authorized set even when the owner claims terminal coverage', () =>
  Effect.gen(function* authorizedSetOracle() {
    const { fixture, nextRequest, one, page, request, row } = yield* fixtures;
    const authorized = new Set(['one', 'two']);
    const matchesAuthorizedSet = (rows: readonly OwnerReadRow[]) =>
      rows.length === authorized.size &&
      new Set(rows.map(({ ref }) => ref.resourceId)).size === rows.length &&
      rows.every(
        ({ ref }) =>
          ref.tenantId === tenantId &&
          ref.moduleId === 'owner.catalog' &&
          ref.resourceType === 'owner.catalog.record' &&
          authorized.has(ref.resourceId),
      );
    const observed: string[][] = [];
    const verifyCoverage: OwnerReadPolicy['verifyCoverage'] = (_coverage, _context, set) => {
      observed.push(set.rows.map(({ ref }) => ref.resourceId));
      return Effect.succeed(!set.endOfSet || matchesAuthorizedSet(set.rows) ? 'valid' : 'invalid');
    };

    expect(matchesAuthorizedSet([one, one])).toBe(false);
    expect(matchesAuthorizedSet([one, yield* row('three')])).toBe(false);
    expect(matchesAuthorizedSet([one, yield* row('two', '00000000-0000-4000-8000-000000000004')])).toBe(false);
    const full = yield* fixture(undefined, { verifyCoverage });
    const first = yield* full.readPage(request);
    if (first.kind === 'incomplete') {
      expect(first.rows).toEqual([one]);
      expect(matchesAuthorizedSet(first.rows)).toBe(false);
    }
    const result = yield* full.readPage(nextRequest(first));
    expect(result.kind).toBe('complete');
    if (result.kind === 'complete') {
      expect(matchesAuthorizedSet(result.rows)).toBe(true);
    }
    expect(observed).toEqual([['one'], ['one', 'two']]);

    const truncated = yield* fixture((input) => page(input, [one], { kind: 'end' }), { verifyCoverage });
    const terminal = yield* truncated.readPage(request);
    expect(terminal).toEqual({ kind: 'incomplete', next: { kind: 'restart' }, rows: [one] });
  }),
);

it.effect('a final transport page and ANN-like rows without owner coverage never prove completeness', () =>
  Effect.gen(function* coverageScenario2() {
    const { fixture, one, page, request } = yield* fixtures;
    const f = yield* fixture((input) => ({ ...page(input, [one], { kind: 'end' }), coverage: { kind: 'unproven' } }));
    expect(yield* f.readPage(request, f.context)).toEqual({
      kind: 'incomplete',
      next: { kind: 'restart' },
      rows: [one],
    });
  }),
);

it.effect('owner-proven zero is complete; unsupported and unavailable are never a zero', () =>
  Effect.gen(function* coverageScenario3() {
    const { fixture, page, request } = yield* fixtures;
    const zero = yield* fixture((input) => page(input, [], { kind: 'end' }));
    expect((yield* zero.readPage(request, zero.context)).kind).toBe('complete');
    for (const kind of ['unsupported', 'unavailable'] as const) {
      const f = yield* fixture(() => ({ kind }));
      expect((yield* f.readPage(request, f.context)).kind).toBe('unavailable');
    }
  }),
);

it.effect('revocation between pages rechecks Current authorization and sends no second owner read', () =>
  Effect.gen(function* coverageScenario4() {
    const { fixture, nextRequest, request } = yield* fixtures;
    let decision: CurrentReadDecision = { kind: 'allowed', scopeRevision: 'scope:1' };
    const f = yield* fixture(undefined, { authorizeCurrent: () => Effect.succeed(decision) });
    const first = yield* f.readPage(request, f.context);
    const resumed = nextRequest(first);
    decision = { kind: 'denied' };
    expect(yield* f.readPage(resumed)).toEqual({ kind: 'unavailable', reason: 'denied' });
    decision = { kind: 'allowed', scopeRevision: 'scope:1' };
    expect(yield* f.readPage(resumed)).toEqual({ kind: 'incomplete', next: { kind: 'restart' }, rows: [] });
    expect(f.invocations).toHaveLength(1);
  }),
);

it.effect('a reused call name cannot forward a cursor to a different owner contract or requirement', () =>
  Effect.gen(function* changedOwnerContract() {
    const { fixture, nextRequest, request } = yield* fixtures;
    const f = yield* fixture();
    const { operation, requirementKey } = f.access.calls.records;
    const changedSchema = { ...operation, provider: { ...operation.provider, schemaVersion: '2' } };
    for (const records of [declaredCall(changedSchema, requirementKey), declaredCall(operation, 'search.other')]) {
      const resumed = nextRequest(yield* f.readPage(request));
      const outcome = yield* f.reader
        .readPage(resumed)
        .pipe(Effect.provideService(OwnerReadAccess, { ...f.access, calls: { records } }));
      expect(outcome).toEqual({ kind: 'incomplete', next: { kind: 'restart' }, rows: [] });
    }
    expect(f.invocations.map(({ cursor }) => cursor)).toEqual([undefined, undefined]);
  }),
);

it.effect(
  'changed predicate, sort, consumer, configuration, Legal Entity or effective principal invalidates continuation',
  () =>
    Effect.gen(function* coverageScenario5() {
      const { fixture, nextRequest, principal, request } = yield* fixtures;
      const f = yield* fixture();
      const otherPrincipal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
        ...principal,
        principalId: '00000000-0000-4000-8000-000000000009',
      });
      const entityPrincipal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
        ...principal,
        legalEntityId: '00000000-0000-4000-8000-000000000008',
      });
      const changes: readonly [OwnerReadPageInput, OwnerReadContext][] = [
        [{ ...request, predicate: { status: 'inactive' } }, f.context],
        [{ ...request, sort: { direction: 'desc', key: 'id' } }, f.context],
        [request, { ...f.context, consumer: 'commerce-search' }],
        [request, { ...f.context, purpose: 'other-purpose' }],
        [request, { ...f.context, configurationRevision: 'config:2' }],
        [request, { ...f.context, scope: { ...otherPrincipal, correlationId: 'coverage:2' } }],
        [request, { ...f.context, scope: { ...entityPrincipal, correlationId: 'coverage:2' } }],
      ];
      for (const [input, context] of changes) {
        const { continuation } = nextRequest(yield* f.readPage(request));
        expect(yield* f.readPage({ ...input, continuation }, context)).toEqual({
          kind: 'incomplete',
          next: { kind: 'restart' },
          rows: [],
        });
      }
      expect(f.invocations).toHaveLength(changes.length);
    }),
);

it.effect('forged or copied continuation data cannot become a cursor or a permission grant', () =>
  Effect.gen(function* coverageScenario6() {
    const { fixture, request } = yield* fixtures;
    const f = yield* fixture();
    const first = yield* f.readPage(request, f.context);
    const copied =
      first.kind === 'incomplete' && first.next.kind === 'continue' ? structuredClone(first.next.continuation) : {};
    for (const continuation of [{ cursor: 'page:2' }, copied]) {
      expect(yield* f.readPage({ ...request, continuation }, f.context)).toEqual({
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
    const { fixture, instant, nextRequest, one, page, request, two } = yield* fixtures;
    for (const kind of ['unsupported', 'changed'] as const) {
      const f = yield* fixture((input) => {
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
      const first = yield* f.readPage(request, f.context);
      expect(yield* f.readPage(nextRequest(first), f.context)).toEqual({
        kind: 'incomplete',
        next: { kind: 'restart' },
        rows: [one, two],
      });
    }
  }),
);

it.effect('wrong predicate binding and rejected owner proof cannot certify complete coverage', () =>
  Effect.gen(function* coverageScenario8() {
    const { fixture, one, page, request } = yield* fixtures;
    const f = yield* fixture((input) => {
      const result = page(input, [one], { kind: 'end' });
      if (result.coverage.kind !== 'owner-set') {
        return result;
      }
      return {
        ...result,
        coverage: { ...result.coverage, binding: { ...input.binding, predicateFingerprint: 'wrong' } },
      };
    });
    expect(yield* f.readPage(request)).toEqual({ kind: 'incomplete', next: { kind: 'restart' }, rows: [] });
    const rejected = yield* fixture((input) => page(input, [one], { kind: 'end' }), {
      verifyCoverage: () => Effect.succeed('invalid'),
    });
    expect((yield* rejected.readPage(request, rejected.context)).kind).toBe('incomplete');
  }),
);

it.effect('a repeated identity or looping owner cursor cannot double-count or silently omit records', () =>
  Effect.gen(function* coverageScenario9() {
    const { fixture, nextRequest, one, page, request, two } = yield* fixtures;
    const duplicates = yield* fixture((input) =>
      page(input, [one], input.cursor === undefined ? { cursor: 'page:2', kind: 'more' } : { kind: 'end' }),
    );
    const first = yield* duplicates.readPage(request, duplicates.context);
    expect((yield* duplicates.readPage(nextRequest(first), duplicates.context)).kind).toBe('incomplete');
    const loop = yield* fixture((input) =>
      page(input, input.cursor === undefined ? [one] : [two], { cursor: 'same', kind: 'more' }),
    );
    const started = yield* loop.readPage(request, loop.context);
    const result = yield* loop.readPage(nextRequest(started), loop.context);
    expect(result.kind === 'incomplete' && result.next.kind).toBe('restart');
  }),
);

it.effect('J7-04: exhausting 100 unique cursors releases only verified rows and requires a restart', () =>
  Effect.gen(function* exhaustOwnerCursors() {
    const { fixture, nextRequest, one, page, request, two } = yield* fixtures;
    const cursorBudget = 100;
    let position = 0;
    const authorized: string[] = [];
    const verified: string[] = [];
    const f = yield* fixture(
      (input) => {
        expect(input.cursor).toBe(position === 0 ? undefined : `cursor:${position}`);
        const rows = [];
        if (position === 0) {
          rows.push(one);
        } else if (position === cursorBudget) {
          rows.push(two);
        }
        position += 1;
        return page(input, rows, { cursor: `cursor:${position}`, kind: 'more' });
      },
      {
        authorizeRow: ({ ref }) => {
          if (position > cursorBudget) {
            authorized.push(ref.resourceId);
          }
          return Effect.succeed('allowed');
        },
        verifyRow: ({ ref }) => {
          if (position > cursorBudget) {
            verified.push(ref.resourceId);
          }
          return Effect.succeed('valid');
        },
      },
    );
    let input = request;
    for (let retained = 0; retained < cursorBudget; retained += 1) {
      const result = yield* f.readPage(input);
      expect(result.kind === 'incomplete' && result.next.kind).toBe('continue');
      input = nextRequest(result);
    }
    expect(yield* f.readPage(input)).toStrictEqual({
      kind: 'incomplete',
      next: { kind: 'restart' },
      rows: [one, two],
    });
    expect(authorized).toEqual(['one', 'two']);
    expect(verified).toEqual(['one', 'two']);
    expect(yield* f.readPage(input)).toStrictEqual({ kind: 'incomplete', next: { kind: 'restart' }, rows: [] });
    expect(f.invocations).toHaveLength(cursorBudget + 1);
  }),
);

it.effect('previously emitted rows are reauthorized and cannot survive revocation in a complete response', () =>
  Effect.gen(function* coverageScenario10() {
    const { fixture, nextRequest, request, two } = yield* fixtures;
    let hidden = false;
    const f = yield* fixture(undefined, {
      authorizeRow: (value) => Effect.succeed(hidden && value.ref.resourceId === 'one' ? 'denied' : 'allowed'),
    });
    const first = yield* f.readPage(request, f.context);
    hidden = true;
    expect(yield* f.readPage(nextRequest(first), f.context)).toEqual({
      kind: 'incomplete',
      next: { kind: 'restart' },
      rows: [two],
    });
  }),
);

it.effect('Commerce returns no continuation token retaining customer query hashes or row history', () =>
  Effect.gen(function* coverageScenario11() {
    const { fixture, nextRequest, one, request } = yield* fixtures;
    const f = yield* fixture();
    const context: OwnerReadContext = { ...f.context, consumer: 'commerce-search' };
    const result = yield* f.readPage(request, context);
    expect(result).toEqual({ kind: 'incomplete', next: { kind: 'restart' }, rows: [one] });
    const internal = yield* f.readPage(request, f.context);
    expect(yield* f.readPage(nextRequest(internal), context)).toEqual({
      kind: 'incomplete',
      next: { kind: 'restart' },
      rows: [],
    });
    expect(f.invocations).toHaveLength(2);
  }),
);

it.effect('stale owner facts cannot survive a Current partial or complete read', () =>
  Effect.gen(function* coverageScenario12() {
    const { fixture, one, page, request, two } = yield* fixtures;
    const f = yield* fixture((input) => page(input, [one, two], { kind: 'end' }), {
      verifyRow: (value) => Effect.succeed(value.ref.resourceId === 'one' ? 'invalid' : 'valid'),
    });
    expect(yield* f.readPage(request, f.context)).toEqual({
      kind: 'incomplete',
      next: { kind: 'restart' },
      rows: [two],
    });
  }),
);

it.effect('a supported authorized historical cut carries its real time instead of being relabeled Current', () =>
  Effect.gen(function* coverageScenario13() {
    const { fixture, instant, one, page, request } = yield* fixtures;
    const f = yield* fixture((input) => page(input, [one], { kind: 'end' }));
    const result = yield* f.readPage({ ...request, time: { instant, kind: 'at' } }, f.context);
    expect(result.kind).toBe('complete');
    if (result.kind === 'complete') {
      expect(result.coverage.binding.time.kind).toBe('at');
    }
    const otherTime = DateTime.makeUnsafe({ day: 1, hour: 11, month: 12, year: 2026 });
    expect(yield* f.readPage({ ...request, time: { instant: otherTime, kind: 'at' } })).toEqual({
      kind: 'incomplete',
      next: { kind: 'restart' },
      rows: [],
    });
  }),
);

it.effect('unsupported owner predicates and unregistered calls never reach governed retrieval', () =>
  Effect.gen(function* coverageScenario14() {
    const { fixture, request } = yield* fixtures;
    const f = yield* fixture(undefined, { validateRequest: () => Effect.succeed('unsupported') });
    expect(yield* f.readPage(request, f.context)).toEqual({ kind: 'unavailable', reason: 'unsupported' });
    expect(f.invocations).toHaveLength(0);
    const registered = yield* fixture();
    expect(yield* registered.readPage({ ...request, callName: 'toString' }, registered.context)).toEqual({
      kind: 'unavailable',
      reason: 'unsupported',
    });
    expect(registered.invocations).toHaveLength(0);
  }),
);

it.effect('mutating previously released payloads cannot tamper with retained continuation evidence', () =>
  Effect.gen(function* coverageScenario15() {
    const { fixture, nextRequest, page, request, row } = yield* fixtures;
    const payload = { label: 'original' };
    const changed = { ...(yield* row('mutable')), fields: [{ key: 'payload', value: payload }] };
    const f = yield* fixture((input) => page(input, [changed], { cursor: 'page:2', kind: 'more' }));
    const first = yield* f.readPage(request, f.context);
    payload.label = 'tampered';
    expect(yield* f.readPage(nextRequest(first), f.context)).toEqual({
      kind: 'incomplete',
      next: { kind: 'restart' },
      rows: [],
    });
    expect(f.invocations).toHaveLength(1);
  }),
);

it.effect('a changed authorization scope or revoked release gate cannot issue a complete result', () =>
  Effect.gen(function* coverageScenario16() {
    const { fixture, nextRequest, one, page, request } = yield* fixtures;
    let revision = 'scope:1';
    const f = yield* fixture(undefined, {
      authorizeCurrent: () => Effect.succeed({ kind: 'allowed', scopeRevision: revision }),
    });
    const first = yield* f.readPage(request, f.context);
    revision = 'scope:2';
    expect(yield* f.readPage(nextRequest(first), f.context)).toEqual({
      kind: 'incomplete',
      next: { kind: 'restart' },
      rows: [],
    });
    expect(f.invocations).toHaveLength(1);
    let authorizations = 0;
    const revoked = yield* fixture((input) => page(input, [one], { kind: 'end' }), {
      authorizeCurrent: () => {
        authorizations += 1;
        return Effect.succeed(authorizations >= 3 ? { kind: 'denied' } : { kind: 'allowed', scopeRevision: 'scope:1' });
      },
    });
    expect(yield* revoked.readPage(request, revoked.context)).toEqual({ kind: 'unavailable', reason: 'denied' });
  }),
);

it.effect('revocation during a rejected coverage check also blocks partial release', () =>
  Effect.gen(function* revokedDuringProof() {
    const { fixture, request } = yield* fixtures;
    let decision: CurrentReadDecision = { kind: 'allowed', scopeRevision: 'scope:1' };
    const f = yield* fixture(undefined, {
      authorizeCurrent: () => Effect.succeed(decision),
      verifyCoverage: () => {
        decision = { kind: 'denied' };
        return Effect.succeed('invalid');
      },
    });
    expect(yield* f.readPage(request)).toEqual({ kind: 'unavailable', reason: 'denied' });
  }),
);

it.effect('scope closure permanently revokes a leaked reader and its identity-only continuation', () =>
  Effect.gen(function* closeReadSession() {
    const { fixture, nextRequest, request } = yield* fixtures;
    const leaked = yield* Effect.scoped(
      Effect.gen(function* acquireReadSession() {
        const f = yield* fixture();
        const first = yield* f.readPage(request);
        if (first.kind === 'incomplete' && first.next.kind === 'continue') {
          expect(Reflect.ownKeys(first.next.continuation)).toEqual([]);
        }
        return { f, resumed: nextRequest(first) };
      }),
    );
    expect(yield* leaked.f.readPage(leaked.resumed)).toEqual({
      kind: 'incomplete',
      next: { kind: 'restart' },
      rows: [],
    });
    expect(yield* leaked.f.readPage(request)).toEqual({ kind: 'incomplete', next: { kind: 'restart' }, rows: [] });
    expect(leaked.f.invocations).toHaveLength(1);
    const fresh = yield* fixture();
    expect(yield* fresh.readPage(leaked.resumed)).toEqual({ kind: 'incomplete', next: { kind: 'restart' }, rows: [] });
    expect(fresh.invocations).toHaveLength(0);
  }),
);

it.effect('a consumed receipt cannot replay retained owner evidence', () =>
  Effect.gen(function* consumeContinuation() {
    const { fixture, nextRequest, request } = yield* fixtures;
    const f = yield* fixture();
    const first = yield* f.readPage(request);
    const resumed = nextRequest(first);
    expect((yield* f.readPage(resumed)).kind).toBe('complete');
    expect(yield* f.readPage(resumed)).toEqual({ kind: 'incomplete', next: { kind: 'restart' }, rows: [] });
    expect(f.invocations).toHaveLength(2);
  }),
);

it.effect('closing the session during reauthorization prevents dispatch of the retained cursor', () =>
  Effect.gen(function* closeDuringAuthorization() {
    const { fixture, nextRequest, request } = yield* fixtures;
    const scope = yield* Effect.acquireRelease(Scope.make(), (current) => Scope.close(current, Exit.void));
    const f = yield* fixture().pipe(Scope.provide(scope));
    const resumed = nextRequest(yield* f.readPage(request));
    const policy: OwnerReadPolicy = {
      ...f.access.policy,
      authorizeCurrent: () =>
        Scope.close(scope, Exit.void).pipe(Effect.as({ kind: 'allowed', scopeRevision: 'scope:1' } as const)),
    };
    const outcome = yield* f.reader
      .readPage(resumed)
      .pipe(Effect.provideService(OwnerReadAccess, { ...f.access, policy }));
    expect(outcome).toEqual({ kind: 'incomplete', next: { kind: 'restart' }, rows: [] });
    expect(f.invocations).toHaveLength(1);
  }),
);

it.effect('closing an active session cannot resurrect retained evidence when an owner proof resumes', () =>
  Effect.gen(function* closeActiveSession() {
    const { fixture, request } = yield* fixtures;
    const verifying = yield* Deferred.make<true>();
    const resume = yield* Deferred.make<true>();
    const scope = yield* Effect.acquireRelease(Scope.make(), (current) => Scope.close(current, Exit.void));
    const f = yield* fixture(undefined, {
      verifyCoverage: () =>
        Deferred.succeed(verifying, true).pipe(
          Effect.andThen(Deferred.await(resume)),
          Effect.map(() => 'valid' as const),
        ),
    }).pipe(Scope.provide(scope));
    const read = yield* Effect.forkChild(
      f.reader.readPage(request).pipe(Effect.provideService(OwnerReadAccess, f.access)),
    );
    yield* Deferred.await(verifying);
    yield* Scope.close(scope, Exit.void);
    yield* Deferred.succeed(resume, true);
    expect(yield* Fiber.join(read)).toEqual({ kind: 'incomplete', next: { kind: 'restart' }, rows: [] });
    expect(yield* f.readPage(request)).toEqual({ kind: 'incomplete', next: { kind: 'restart' }, rows: [] });
    expect(f.invocations).toHaveLength(1);
  }),
);

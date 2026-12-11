import { CoreSearchResourceRefSchema } from '@app/core-runtime';
import type { CoreSearchResourceRef } from '@app/core-runtime';
import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import { callOkSchema, declaredCall, moduleOperation } from '@app/core-runtime/sdk';
import { OwnerReadAccess } from '@app/core-runtime/search/owner-coverage/access';
import {
  OwnerCoverageOperationKeySchema,
  OwnerReadPageSchema,
  OwnerReadRequestSchema,
  SearchOwnerModuleIdSchema,
} from '@app/core-runtime/search/owner-coverage/contract';
import type { OwnerReadPage } from '@app/core-runtime/search/owner-coverage/contract';
import type { OwnerReadPageInput } from '@app/core-runtime/search/owner-coverage/runtime';
import { RelationshipAccess } from '@app/core-runtime/search/relations/access';
import {
  OwnerRelationIdSchema,
  RelationshipInvalid,
  RelationshipReadRequestSchema,
  RelationshipReadResponseSchema,
} from '@app/core-runtime/search/relations/contract';
import type { OwnerRelationship, RelationshipPolicy } from '@app/core-runtime/search/relations/contract';
import type { RelationshipTraversalInput } from '@app/core-runtime/search/relations/runtime';
import { DateTime, Effect, Match, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  makeOntosCompleteReadRegistry,
  ontosCompleteReadRegistry,
} from '../../api/ontos-search/governed-search/complete-read.ts';
import {
  makeOntosRelationshipRegistry,
  ontosRelationshipRegistry,
} from '../../api/ontos-search/governed-search/relations.ts';

const tenantId = '00000000-0000-4000-8000-000000000001';
const moduleId = 'owner.records';
const resourceType = 'owner.records.item';
const consumer = 'ontos-search';
const purpose = 'staff-record-review';
const readName = 'records';
const commerce = 'commerce-search';
const manager = 'manager';
const mentor = 'mentor';
const instant = DateTime.makeUnsafe({ day: 1, month: 1, year: 1970 });
const scopeFixture = Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
  authBindingId: '00000000-0000-4000-8000-000000000003',
  authContextRef: 'session:staff-record-review',
  authMethod: 'session',
  principalId: '00000000-0000-4000-8000-000000000002',
  tenantId,
}).pipe(Effect.map((principal) => ({ ...principal, correlationId: 'staff-review:1' })));
const ref = (resourceId: string, tenant = tenantId) =>
  Schema.decodeUnknownEffect(CoreSearchResourceRefSchema)({ moduleId, resourceId, resourceType, tenantId: tenant });
const pageInput: OwnerReadPageInput = {
  callName: readName,
  predicate: { status: 'active' },
  sort: { direction: 'asc', key: 'id' },
  time: { kind: 'current' },
};
const traversalInput = (root: CoreSearchResourceRef): RelationshipTraversalInput => ({
  budget: { depth: 4, durationMs: 1000, fanout: 10, nodes: 10, reads: 10 },
  operations: [manager],
  roots: [root],
});

const coverageFixture = Effect.gen(function* coverageFixture() {
  const scope = yield* scopeFixture;
  const [a, b] = yield* Effect.all([ref('a'), ref('b')] as const);
  const ownerModuleId = yield* Schema.decodeUnknownEffect(SearchOwnerModuleIdSchema)(moduleId);
  const entrypointKey = 'owner.records.controlled-set';
  const operationKey = yield* Schema.decodeUnknownEffect(OwnerCoverageOperationKeySchema)(entrypointKey);
  const operation = moduleOperation({
    kind: 'read',
    path: '/reads/controlled-set',
    provider: { entrypointKey, moduleId, schemaVersion: '1' },
    request: OwnerReadRequestSchema,
    response: OwnerReadPageSchema,
  });
  const observedEnds: boolean[] = [];
  const reads: string[] = [];
  const access: typeof OwnerReadAccess.Service = {
    calls: { [readName]: declaredCall(operation, 'search.owner-records') },
    context: {
      call: (name, ...args) => {
        reads.push(name);
        return Schema.decodeUnknownEffect(Schema.toType(OwnerReadRequestSchema))(args[0]).pipe(
          Effect.orDie,
          Effect.flatMap((request) => {
            const first = request.cursor === undefined;
            const page: OwnerReadPage = {
              coverage: {
                binding: request.binding,
                consistency: { asOf: instant, key: 'record-set:1', kind: 'revision' },
                evidenceRef: 'owner-set:1',
                kind: 'owner-set',
                operationKey,
                ownerModuleId,
              },
              kind: 'page',
              position: first ? { cursor: 'page:2', kind: 'more' } : { kind: 'end' },
              rows: [{ fields: [], ref: first ? a : b, revision: '1' }],
            };
            return Schema.decodeUnknownEffect(callOkSchema(Schema.toType(OwnerReadPageSchema)))({
              _tag: 'Ok',
              value: page,
            }).pipe(Effect.orDie);
          }),
        );
      },
      configurationRevision: 'config:1',
      consumer,
      consumerScope: 'staff:records',
      purpose,
      scope,
    },
    policy: {
      authorizeCurrent: () => Effect.succeed({ kind: 'allowed', scopeRevision: 'permissions:1' }),
      authorizeRow: () => Effect.succeed('allowed'),
      validateRequest: () => Effect.succeed('valid'),
      verifyCoverage: (_coverage, _context, observed) => {
        observedEnds.push(observed.endOfSet);
        return Effect.succeed('valid');
      },
      verifyRow: () => Effect.succeed('valid'),
    },
  };
  return { access, observedEnds, reads };
});

const relationshipFixture = Effect.fn('GovernedCoverage.relationshipFixture')(function* relationshipFixture(
  authorizeCurrent: RelationshipPolicy['authorizeCurrent'],
) {
  const scope = yield* scopeFixture;
  const [a, b, c, d, e] = yield* Effect.all([ref('a'), ref('b'), ref('c'), ref('d'), ref('e')] as const);
  const ownerModuleId = yield* Schema.decodeUnknownEffect(SearchOwnerModuleIdSchema)(moduleId);
  const edge = (relation: string, source: CoreSearchResourceRef, target: CoreSearchResourceRef) =>
    Schema.decodeUnknownEffect(OwnerRelationIdSchema)(`${source.resourceId}:${target.resourceId}`).pipe(
      Effect.map((relationId): OwnerRelationship => ({
        fields: [{ key: 'meaning', value: 'linked' }],
        ownerModuleId,
        relation,
        relationId,
        revision: '1',
        source,
        sourceBasis: 'records:1',
        target,
        validFrom: instant,
      })),
    );
  const edges = yield* Effect.all([
    edge(manager, a, b),
    edge(manager, b, a),
    edge(manager, b, c),
    edge(mentor, a, d),
    edge(mentor, b, e),
  ]);
  const calls: string[] = [];
  const reads: string[] = [];
  const access: typeof RelationshipAccess.Service = {
    context: {
      call: (name, ...args) => {
        calls.push(name);
        return Schema.decodeUnknownEffect(Schema.toType(RelationshipReadRequestSchema))(args[0]).pipe(
          Effect.orDie,
          Effect.flatMap(({ source }) => {
            reads.push(source.resourceId);
            return Schema.decodeUnknownEffect(callOkSchema(Schema.toType(RelationshipReadResponseSchema)))({
              _tag: 'Ok',
              value: {
                edges: edges.filter((item) => item.relation === name && item.source.resourceId === source.resourceId),
                exhausted: true,
                kind: 'current',
              },
            }).pipe(Effect.orDie);
          }),
        );
      },
      consumer,
      consumerScope: 'staff:records',
      purpose,
      scope,
    },
    policy: { authorizeCurrent },
    registrations: [manager, mentor].map((relation) => ({
      callName: relation,
      consumers: [consumer, commerce],
      declaration: declaredCall(
        moduleOperation({
          kind: 'read',
          path: `/reads/${relation}`,
          provider: { entrypointKey: `${moduleId}.${relation}`, moduleId, schemaVersion: '1' },
          request: RelationshipReadRequestSchema,
          response: RelationshipReadResponseSchema,
        }),
        `search.owner-${relation}`,
      ),
      direction: 'forward',
      kind: 'routed',
      purposes: [purpose],
      relation,
      sourceType: resourceType,
      targetType: resourceType,
    })),
  };
  const registry = makeOntosRelationshipRegistry();
  return {
    access,
    calls,
    input: traversalInput(a),
    reads,
    traverse: (input: RelationshipTraversalInput) =>
      registry.traverse(input).pipe(Effect.provideService(RelationshipAccess, access)),
  };
});

const consumeTraversal = (outcome: Effect.Success<ReturnType<typeof ontosRelationshipRegistry.traverse>>) =>
  Match.value(outcome).pipe(
    Match.when({ kind: Match.is('bounded', 'incomplete') }, ({ hits }) => hits.map(({ ref: hit }) => hit.resourceId)),
    Match.when({ kind: Match.is('unavailable', 'unsupported') }, ({ kind }) => kind),
    Match.exhaustive,
  );

it.effect('returns unsupported instead of an empty successful answer without installed owners', () =>
  Effect.gen(function* unsupportedOwners() {
    const root = yield* ref('a');
    expect(yield* ontosCompleteReadRegistry.readPage(pageInput)).toEqual({
      kind: 'unavailable',
      reason: 'unsupported',
    });
    expect(consumeTraversal(yield* ontosRelationshipRegistry.traverse(traversalInput(root)))).toBe('unsupported');
  }),
);

it.effect('releases verified partial rows and requires the owner end proof for completion', () =>
  Effect.gen(function* ownerProof() {
    const { access, observedEnds } = yield* coverageFixture;
    const reader = yield* makeOntosCompleteReadRegistry();
    const readPage = (input: OwnerReadPageInput) =>
      reader.readPage(input).pipe(Effect.provideService(OwnerReadAccess, access));
    const first = yield* readPage(pageInput);
    expect(first).toMatchObject({
      kind: 'incomplete',
      next: { kind: 'continue' },
      rows: [{ ref: { resourceId: 'a' } }],
    });
    if (first.kind === 'incomplete' && first.next.kind === 'continue') {
      const next = { ...pageInput, continuation: first.next.continuation };
      expect(yield* readPage(next)).toMatchObject({
        coverage: { evidenceRef: 'owner-set:1', kind: 'owner-set' },
        kind: 'complete',
        rows: [{ ref: { resourceId: 'a' } }, { ref: { resourceId: 'b' } }],
      });
      expect(yield* readPage(next)).toEqual({ kind: 'incomplete', next: { kind: 'restart' }, rows: [] });
    }
    expect(observedEnds).toEqual([false, true]);
  }),
);

it.effect('does not certify completeness when the owner cannot verify its terminal page', () =>
  Effect.gen(function* terminalProofRejected() {
    const { access } = yield* coverageFixture;
    const reader = yield* makeOntosCompleteReadRegistry();
    const readPage = (input: OwnerReadPageInput) =>
      reader.readPage(input).pipe(
        Effect.provideService(OwnerReadAccess, {
          ...access,
          policy: {
            ...access.policy,
            verifyCoverage: (_coverage, _context, { endOfSet }) => Effect.succeed(endOfSet ? 'invalid' : 'valid'),
          },
        }),
      );
    const first = yield* readPage(pageInput);
    expect(first).toMatchObject({ kind: 'incomplete', next: { kind: 'continue' } });
    if (first.kind === 'incomplete' && first.next.kind === 'continue') {
      expect(yield* readPage({ ...pageInput, continuation: first.next.continuation })).toMatchObject({
        kind: 'incomplete',
        next: { kind: 'restart' },
      });
    }
  }),
);

it.effect('reauthorizes the preceding owner edge before expanding a second hop or releasing it', () =>
  Effect.gen(function* revokeBeforeExpansion() {
    let basisChecks = 0;
    const { input, reads, traverse } = yield* relationshipFixture((target) => {
      if (target.kind !== 'owner-basis') {
        return Effect.succeed('allowed');
      }
      basisChecks += 1;
      return Effect.succeed(basisChecks === 1 ? 'allowed' : 'denied');
    });
    expect(yield* traverse(input)).toEqual({ hits: [], kind: 'bounded' });
    expect(reads).toEqual(['a']);
    expect(basisChecks).toBe(3);
  }),
);

it.effect('stops cycles and respects the read budget without certifying completeness', () =>
  Effect.gen(function* boundedTraversal() {
    const { input, reads, traverse } = yield* relationshipFixture(() => Effect.succeed('allowed'));
    expect(yield* traverse({ ...input, operations: ['unregistered-link'] })).toEqual({ kind: 'unsupported' });
    expect(reads).toEqual([]);
    const result = yield* traverse(input);
    expect(result).toMatchObject({
      hits: [{ ref: { resourceId: 'b' } }, { ref: { resourceId: 'c' } }],
      kind: 'bounded',
    });
    expect(consumeTraversal(result)).toEqual(['b', 'c']);
    expect(reads).toEqual(['a', 'b', 'c']);
    reads.length = 0;
    expect(yield* traverse({ ...input, budget: { ...input.budget, reads: 1 } })).toMatchObject({
      hits: [{ ref: { resourceId: 'b' } }],
      kind: 'incomplete',
    });
    expect(reads).toEqual(['a']);
  }),
);

it.effect('rejects ordered selections of distinct relations before reading any owner', () =>
  Effect.gen(function* orderedSelection() {
    const { calls, input, traverse } = yield* relationshipFixture(() => Effect.succeed('allowed'));
    expect(yield* traverse({ ...input, operations: [manager, mentor] })).toEqual({ kind: 'unsupported' });
    expect(calls).toEqual([]);
  }),
);

it.effect('reports a typed failure for malformed operations without reading any owner', () =>
  Effect.gen(function* malformedOperations() {
    const { calls, input, traverse } = yield* relationshipFixture(() => Effect.succeed('allowed'));
    const missing = { ...input };
    Reflect.deleteProperty(missing, 'operations');
    const nonArray = { ...input };
    Reflect.set(nonArray, 'operations', manager);
    expect(Schema.is(RelationshipInvalid)(yield* Effect.flip(traverse(missing)))).toBe(true);
    expect(Schema.is(RelationshipInvalid)(yield* Effect.flip(traverse(nonArray)))).toBe(true);
    const invalidSelections = [[''], ['x'.repeat(1001)], Array.from({ length: 129 }, () => manager)];
    const failures = yield* Effect.all(
      invalidSelections.map((operations) => Effect.flip(traverse({ ...input, operations }))),
    );
    expect(failures.every(Schema.is(RelationshipInvalid))).toBe(true);
    expect(calls).toEqual([]);
  }),
);

it.effect('rejects the Commerce consumer even with otherwise admissible owner adapters', () =>
  Effect.gen(function* commerceConsumer() {
    const coverage = yield* coverageFixture;
    const relationships = yield* relationshipFixture(() => Effect.succeed('allowed'));
    const reader = yield* makeOntosCompleteReadRegistry();
    const registry = makeOntosRelationshipRegistry();
    expect(
      yield* reader.readPage(pageInput).pipe(
        Effect.provideService(OwnerReadAccess, {
          ...coverage.access,
          context: { ...coverage.access.context, consumer: commerce },
        }),
      ),
    ).toEqual({ kind: 'unavailable', reason: 'unsupported' });
    expect(
      yield* registry.traverse(relationships.input).pipe(
        Effect.provideService(RelationshipAccess, {
          ...relationships.access,
          context: { ...relationships.access.context, consumer: commerce },
        }),
      ),
    ).toEqual({ kind: 'unsupported' });
    expect(coverage.reads).toEqual([]);
    expect(relationships.calls).toEqual([]);
  }),
);

it.effect('keeps unsupported selections distinct from Core rejecting a foreign-tenant root', () =>
  Effect.gen(function* unsupportedOrUnavailable() {
    const { access, calls, input, traverse } = yield* relationshipFixture(() => Effect.succeed('allowed'));
    const registry = makeOntosRelationshipRegistry();
    expect(
      yield* registry.traverse(input).pipe(
        Effect.provideService(RelationshipAccess, {
          ...access,
          context: { ...access.context, purpose: 'another-purpose' },
        }),
      ),
    ).toEqual({ kind: 'unsupported' });
    expect(yield* traverse({ ...input, operations: [] })).toEqual({ kind: 'unsupported' });
    const foreign = yield* ref('a', '00000000-0000-4000-8000-000000000004');
    const unavailable = yield* traverse({ ...input, roots: [foreign] });
    expect(unavailable).toEqual({ kind: 'unavailable' });
    expect(consumeTraversal(unavailable)).toBe('unavailable');
    expect(calls).toEqual([]);
  }),
);

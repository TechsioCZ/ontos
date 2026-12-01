import { DateTime, Deferred, Effect, Fiber, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { SearchOwnerModuleIdSchema } from '../../src/search/coverage/contract.ts';
import { CoreSearchResourceRefSchema } from '../../src/search/projection.ts';
import type { CoreSearchResourceRef } from '../../src/search/projection.ts';
import {
  OwnerRelationIdSchema,
  RelationshipReadRequestSchema,
  RelationshipReadResponseSchema,
} from '../../src/search/relations/contract.ts';
import type {
  OwnerRelationship,
  RelationshipContext,
  RelationshipOutcome,
  RelationshipPolicy,
  RelationshipReadRequest,
  RelationshipRegistration,
} from '../../src/search/relations/contract.ts';
import { makeRelationshipTraversal } from '../../src/search/relations/runtime.ts';
import type { RelationshipTraversalInput } from '../../src/search/relations/runtime.ts';
import { callOkSchema, declaredCall, moduleOperation } from '../../src/sdk/index.ts';

const tenantId = '00000000-0000-4000-8000-000000000001';
const ownerModuleId = Schema.decodeSync(SearchOwnerModuleIdSchema)('owner.catalog');
const principal = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authBindingId: '00000000-0000-4000-8000-000000000003',
  authContextRef: 'session:relationships',
  authMethod: 'session',
  principalId: '00000000-0000-4000-8000-000000000002',
  tenantId,
});
const ref = (resourceId: string): CoreSearchResourceRef =>
  Schema.decodeSync(CoreSearchResourceRefSchema)({
    moduleId: 'owner.catalog',
    resourceId,
    resourceType: 'owner.catalog.node',
    tenantId,
  });
const a = ref('a');
const b = ref('b');
const c = ref('c');
const d = ref('d');
const edge = (source: CoreSearchResourceRef, target: CoreSearchResourceRef, relation = 'link'): OwnerRelationship => ({
  fields: [{ key: 'meaning', value: relation }],
  ownerModuleId,
  relation,
  relationId: Schema.decodeSync(OwnerRelationIdSchema)(`${source.resourceId}:${relation}:${target.resourceId}`),
  revision: '1',
  source,
  sourceBasis: 'owner-revision:1',
  target,
  validFrom: DateTime.makeUnsafe(0),
});
const registration = (name = 'link'): RelationshipRegistration => ({
  callName: name,
  consumers: ['ontos-search', 'commerce-search'],
  declaration: declaredCall(
    moduleOperation({
      kind: 'read',
      path: `/reads/${name}`,
      provider: { entrypointKey: `owner.catalog.${name}`, moduleId: 'owner.catalog', schemaVersion: '1' },
      request: RelationshipReadRequestSchema,
      response: RelationshipReadResponseSchema,
    }),
    `search.relationship.${name}`,
  ),
  direction: 'forward',
  purposes: ['discovery'],
  relation: name,
  sourceType: 'owner.catalog.node',
  targetType: 'owner.catalog.node',
});
const input: RelationshipTraversalInput = {
  budget: { depth: 4, durationMs: 1000, fanout: 10, nodes: 100, reads: 20 },
  operations: ['link'],
  roots: [a],
};
const fixture = (
  edges: readonly OwnerRelationship[],
  authorize: RelationshipPolicy['authorizeCurrent'] = () => Effect.succeed('allowed'),
  registrations: readonly RelationshipRegistration[] = [registration()],
) => {
  const reads: RelationshipReadRequest[] = [];
  const context: RelationshipContext = {
    call: (_name: string, ...args: readonly unknown[]) =>
      Schema.decodeUnknownEffect(Schema.toType(RelationshipReadRequestSchema))(args[0]).pipe(
        Effect.orDie,
        Effect.map((request) => {
          reads.push(request);
          return callOkSchema(Schema.toType(RelationshipReadResponseSchema)).make({
            value: {
              edges: edges.filter(
                (value) =>
                  value.relation === request.relation &&
                  (request.direction === 'forward' ? value.source : value.target).resourceId ===
                    request.source.resourceId,
              ),
              exhausted: true,
              kind: 'current',
            },
          });
        }),
      ),
    consumer: 'ontos-search',
    consumerScope: 'staff:catalog',
    purpose: 'discovery',
    scope: { ...principal, correlationId: 'relations:1' },
  };
  return { context, reads, traversal: makeRelationshipTraversal(registrations, { authorizeCurrent: authorize }) };
};
const denyHiddenIntermediary: RelationshipPolicy['authorizeCurrent'] = (target) =>
  Effect.succeed(target.kind === 'resource' && target.ref.resourceId === 'b' ? 'denied' : 'allowed');
const ids = (outcome: RelationshipOutcome) =>
  outcome.kind === 'unavailable' ? [] : outcome.hits.map(({ ref: value }) => value.resourceId).toSorted();

it.effect('composes compatible registered reads dynamically and retains exact directed owner path evidence', () =>
  Effect.gen(function* relationsScenario1() {
    const f = fixture([edge(a, b, 'first'), edge(b, c, 'second')], undefined, [
      registration('first'),
      registration('second'),
    ]);
    const result = yield* f.traversal.traverse({ ...input, operations: ['first', 'second'] }, f.context);
    expect(result.kind).toBe('bounded');
    expect(ids(result)).toEqual(['b', 'c']);
    if (result.kind !== 'unavailable') {
      expect(
        result.hits
          .find(({ ref: value }) => value.resourceId === 'c')
          ?.paths[0]?.map((step) => [step.callName, step.edge.revision, step.edge.sourceBasis, step.direction]),
      ).toEqual([
        ['first', '1', 'owner-revision:1', 'forward'],
        ['second', '1', 'owner-revision:1', 'forward'],
      ]);
    }
  }),
);

it.effect('a hidden intermediary is never expanded or disclosed; an independent authorized path survives', () =>
  Effect.gen(function* relationsScenario2() {
    const baseline = fixture([edge(a, c)], denyHiddenIntermediary);
    const hidden = fixture([edge(a, b), edge(b, d), edge(a, c)], denyHiddenIntermediary);
    const expected = yield* baseline.traversal.traverse(input, baseline.context);
    const result = yield* hidden.traversal.traverse(input, hidden.context);
    expect(result).toEqual(expected);
    expect(hidden.reads.some(({ source }) => source.resourceId === 'b')).toBe(false);
    if (result.kind !== 'unavailable') {
      expect(
        result.hits.flatMap((hit) => hit.paths.flatMap((path) => path.map((step) => step.edge.relationId))),
      ).not.toContain('a:link:b');
    }
  }),
);

it.effect('edge, used-field and owner-basis gates independently block influence and descendant reads', () =>
  Effect.gen(function* relationsScenario3() {
    for (const deniedKind of ['edge', 'field', 'owner-basis'] as const) {
      const f = fixture([edge(a, b), edge(b, c)], (target) =>
        Effect.succeed(target.kind === deniedKind ? 'denied' : 'allowed'),
      );
      expect(ids(yield* f.traversal.traverse(input, f.context))).toEqual([]);
      expect(f.reads.map(({ source }) => source.resourceId)).toEqual(['a']);
    }
  }),
);

it.effect('rechecks the prior path before expansion when Current relation authorization is revoked', () =>
  Effect.gen(function* relationsScenario4() {
    let checks = 0;
    const f = fixture([edge(a, b), edge(b, c)], (target) => {
      if (target.kind === 'owner-basis' && target.edge.source.resourceId === 'a') {
        checks += 1;
        return Effect.succeed(checks === 1 ? 'allowed' : 'denied');
      }
      return Effect.succeed('allowed');
    });
    const result = yield* f.traversal.traverse(input, f.context);
    expect(ids(result)).toEqual([]);
    expect(f.reads.map(({ source }) => source.resourceId)).toEqual(['a']);
  }),
);

it.effect('terminates cycles, deduplicates identity, and preserves two independent safe proofs', () =>
  Effect.gen(function* relationsScenario5() {
    const f = fixture([edge(a, b), edge(b, a), edge(a, c), edge(b, d), edge(c, d)]);
    const result = yield* f.traversal.traverse(input, f.context);
    expect(result.kind).toBe('bounded');
    expect(ids(result)).toEqual(['b', 'c', 'd']);
    if (result.kind !== 'unavailable') {
      expect(result.hits.find(({ ref: value }) => value.resourceId === 'd')?.paths).toHaveLength(2);
    }
    expect(f.reads.length).toBeLessThanOrEqual(5);
  }),
);

it.effect('duplicate owner edges do not consume fanout or duplicate a path', () =>
  Effect.gen(function* relationsScenario6() {
    const f = fixture([edge(a, b), edge(a, b), edge(a, c)]);
    const result = yield* f.traversal.traverse({ ...input, budget: { ...input.budget, fanout: 2 } }, f.context);
    expect(result.kind).toBe('bounded');
    expect(ids(result)).toEqual(['b', 'c']);
    if (result.kind !== 'unavailable') {
      expect(result.hits[0]?.paths).toHaveLength(1);
    }
  }),
);

it.effect('read, node, fanout and depth limits produce truthful incomplete rather than complete sets', () =>
  Effect.gen(function* relationsScenario7() {
    for (const limit of [{ reads: 1 }, { nodes: 2 }, { fanout: 1 }, { depth: 1 }]) {
      const f = fixture([edge(a, b), edge(a, c), edge(b, d)]);
      const result = yield* f.traversal.traverse({ ...input, budget: { ...input.budget, ...limit } }, f.context);
      expect(result.kind).toBe('incomplete');
      expect(ids(result)).not.toContain('a');
    }
  }),
);

it.effect('unregistered, wrong-direction, foreign-Tenant and incompatible consumer operations are refused', () =>
  Effect.gen(function* relationsScenario8() {
    const f = fixture([edge(a, b)]);
    expect(yield* f.traversal.traverse({ ...input, operations: ['invented'] }, f.context)).toEqual({
      kind: 'unavailable',
    });
    const foreign = yield* Schema.decodeUnknownEffect(CoreSearchResourceRefSchema)({
      ...a,
      tenantId: '00000000-0000-4000-8000-000000000009',
    });
    expect(yield* f.traversal.traverse({ ...input, roots: [foreign] }, f.context)).toEqual({ kind: 'unavailable' });
    const internal = fixture([edge(a, b)], undefined, [{ ...registration(), consumers: ['ontos-search'] }]);
    expect(yield* internal.traversal.traverse(input, { ...internal.context, consumer: 'commerce-search' })).toEqual({
      kind: 'unavailable',
    });
    const reverse = fixture([edge(a, b)], undefined, [{ ...registration(), direction: 'reverse' }]);
    expect(ids(yield* reverse.traversal.traverse(input, reverse.context))).toEqual([]);
    expect(f.reads).toHaveLength(0);
  }),
);

it.effect('expired owner evidence and an unavailable Current gate cannot release graph projection facts', () =>
  Effect.gen(function* relationsScenario9() {
    const stale = fixture([{ ...edge(a, b), validTo: DateTime.makeUnsafe(0) }]);
    expect(ids(yield* stale.traversal.traverse(input, stale.context))).toEqual([]);
    const unavailable = fixture([edge(a, b)], () => Effect.succeed('unavailable'));
    expect(yield* unavailable.traversal.traverse(input, unavailable.context)).toEqual({ kind: 'unavailable' });
    expect(unavailable.reads).toHaveLength(0);
  }),
);

it.effect('Commerce resource disclosure gates run independently from internal relation availability', () =>
  Effect.gen(function* relationsScenario10() {
    const f = fixture([edge(a, b)], (target, context) =>
      Effect.succeed(
        context.consumer === 'commerce-search' && target.kind === 'resource' && target.ref.resourceId === 'b'
          ? 'denied'
          : 'allowed',
      ),
    );
    expect(ids(yield* f.traversal.traverse(input, f.context))).toEqual(['b']);
    expect(ids(yield* f.traversal.traverse(input, { ...f.context, consumer: 'commerce-search' }))).toEqual([]);
  }),
);

it.effect('the time budget interrupts a stalled governed read without releasing unverified paths', () =>
  Effect.scoped(
    Effect.gen(function* relationsScenario11() {
      const started = yield* Deferred.make<true>();
      const f = fixture([]);
      let interrupted = false;
      const context: RelationshipContext = {
        ...f.context,
        call: () =>
          Deferred.succeed(started, true).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(
              Effect.sync(() => {
                interrupted = true;
              }),
            ),
          ),
      };
      const fiber = yield* Effect.forkChild(f.traversal.traverse(input, context));
      yield* Deferred.await(started);
      yield* TestClock.adjust('1 second');
      expect(yield* Fiber.join(fiber)).toEqual({ kind: 'unavailable' });
      expect(interrupted).toBe(true);
    }),
  ),
);

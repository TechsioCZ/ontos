import { DateTime, Deferred, Effect, Fiber, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { RelationshipAccess } from '../../src/search/relations/access.ts';
import { SearchOwnerModuleIdSchema } from '../../src/search/owner-coverage/contract.ts';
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
  kind: 'routed',
  purposes: ['discovery'],
  relation: name,
  sourceType: 'owner.catalog.node',
  targetType: 'owner.catalog.node',
});
const denyHiddenIntermediary: RelationshipPolicy['authorizeCurrent'] = (target) =>
  Effect.succeed(target.kind === 'resource' && target.ref.resourceId === 'b' ? 'denied' : 'allowed');
const ids = (outcome: RelationshipOutcome) =>
  outcome.kind === 'unavailable' ? [] : outcome.hits.map(({ ref: value }) => value.resourceId).toSorted();

const relationshipCall =
  (edges: readonly OwnerRelationship[], reads: RelationshipReadRequest[]): NonNullable<RelationshipContext['call']> =>
  (_name: string, ...args: readonly unknown[]) =>
    Schema.decodeUnknownEffect(Schema.toType(RelationshipReadRequestSchema))(args[0]).pipe(
      Effect.orDie,
      Effect.flatMap((request) => {
        reads.push(request);
        return Schema.decodeUnknownEffect(RelationshipReadResponseSchema.pipe(Schema.toType, callOkSchema))({
          _tag: 'Ok',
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
        }).pipe(Effect.orDie);
      }),
    );

const ref = (resourceId: string) =>
  Schema.decodeUnknownEffect(CoreSearchResourceRefSchema)({
    moduleId: 'owner.catalog',
    resourceId,
    resourceType: 'owner.catalog.node',
    tenantId,
  });

const fixtures = Effect.gen(function* relationshipFixtures() {
  const ownerModuleId = yield* Schema.decodeUnknownEffect(SearchOwnerModuleIdSchema)('owner.catalog');
  const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
    authBindingId: '00000000-0000-4000-8000-000000000003',
    authContextRef: 'session:relationships',
    authMethod: 'session',
    principalId: '00000000-0000-4000-8000-000000000002',
    tenantId,
  });
  const a = yield* ref('a');
  const b = yield* ref('b');
  const c = yield* ref('c');
  const d = yield* ref('d');
  const edge = Effect.fn('RelationsTest.edge')(function* edge(
    source: CoreSearchResourceRef,
    target: CoreSearchResourceRef,
    relation = 'link',
  ) {
    const relationId = yield* Schema.decodeUnknownEffect(OwnerRelationIdSchema)(
      `${source.resourceId}:${relation}:${target.resourceId}`,
    );
    return {
      fields: [{ key: 'meaning', value: relation }],
      ownerModuleId,
      relation,
      relationId,
      revision: '1',
      source,
      sourceBasis: 'owner-revision:1',
      target,
      validFrom: DateTime.makeUnsafe({ day: 1, month: 1, year: 1970 }),
    } satisfies OwnerRelationship;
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
      call: relationshipCall(edges, reads),
      consumer: 'ontos-search',
      consumerScope: 'staff:catalog',
      purpose: 'discovery',
      scope: { ...principal, correlationId: 'relations:1' },
    };
    const traversal = makeRelationshipTraversal();
    const access = { context, policy: { authorizeCurrent: authorize }, registrations };
    return {
      access,
      context,
      reads,
      traversal,
      traverse: (candidateInput: RelationshipTraversalInput, authority: RelationshipContext = context) =>
        traversal
          .traverse(candidateInput)
          .pipe(Effect.provideService(RelationshipAccess, { ...access, context: authority })),
    };
  };
  return { a, b, c, d, edge, fixture, input };
});

it.effect('composes compatible registered reads dynamically and retains exact directed owner path evidence', () =>
  Effect.gen(function* relationsScenario1() {
    const { a, b, c, edge, fixture, input } = yield* fixtures;
    const f = fixture([yield* edge(a, b, 'first'), yield* edge(b, c, 'second')], undefined, [
      registration('first'),
      registration('second'),
    ]);
    const result = yield* f.traverse({ ...input, operations: ['first', 'second'] }, f.context);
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
    const { a, b, c, d, edge, fixture, input } = yield* fixtures;
    const baseline = fixture([yield* edge(a, c)], denyHiddenIntermediary);
    const hidden = fixture([yield* edge(a, b), yield* edge(b, d), yield* edge(a, c)], denyHiddenIntermediary);
    const expected = yield* baseline.traverse(input, baseline.context);
    const result = yield* hidden.traverse(input, hidden.context);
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
    const { a, b, c, edge, fixture, input } = yield* fixtures;
    for (const deniedKind of ['edge', 'field', 'owner-basis'] as const) {
      const f = fixture([yield* edge(a, b), yield* edge(b, c)], (target) =>
        Effect.succeed(target.kind === deniedKind ? 'denied' : 'allowed'),
      );
      expect(ids(yield* f.traverse(input, f.context))).toEqual([]);
      expect(f.reads.map(({ source }) => source.resourceId)).toEqual(['a']);
    }
  }),
);

const edgeVersion = (value: OwnerRelationship) => `${value.relationId}@${value.revision}:${value.sourceBasis}`;

it.effect('an inferred relationship requires Current fixture owner confirmation of its exact basis', () =>
  Effect.gen(function* confirmInferredRelationship() {
    const { a, b, c, d, edge, fixture, input } = yield* fixtures;
    const prior = yield* edge(a, b);
    const proposal = { ...prior, sourceBasis: 'inference:proposal:1' };
    const descendant = yield* edge(b, c);
    const survivor = yield* edge(a, d);
    const confirmed = new Set([prior, descendant, survivor].map(edgeVersion));
    const deniedBases = new Set<string>();
    const authorize: RelationshipPolicy['authorizeCurrent'] = (target) => {
      if (target.kind === 'owner-basis' && !confirmed.has(edgeVersion(target.edge))) {
        deniedBases.add(edgeVersion(target.edge));
        return Effect.succeed('denied');
      }
      return Effect.succeed('allowed');
    };
    const f = fixture([proposal, descendant, survivor], authorize);
    const pending = yield* f.traverse(input);
    expect(deniedBases).toEqual(new Set([edgeVersion(proposal)]));
    expect(f.reads.map(({ source }) => source.resourceId)).toEqual(['a', 'd']);
    expect(ids(pending)).toEqual(['d']);
    expect(pending).toEqual(yield* fixture([descendant, survivor], authorize).traverse(input));

    confirmed.add(edgeVersion(proposal));
    const result = yield* f.traverse(input);
    expect(result.kind).toBe('bounded');
    expect(ids(result)).toEqual(['b', 'c', 'd']);
    if (result.kind !== 'unavailable') {
      expect(
        result.hits
          .find((hit) => hit.ref.resourceId === 'c')
          ?.paths.map((path) => path.map((step) => [edgeVersion(step.edge), step.direction])),
      ).toEqual([
        [
          [edgeVersion(proposal), 'forward'],
          [edgeVersion(descendant), 'forward'],
        ],
      ]);
    }
  }),
);

it.effect('replaying an unchanged projection after owner revocation has the same effect as omitting the edge', () =>
  Effect.gen(function* replayRevokedRelationship() {
    const { a, b, c, d, edge, fixture, input } = yield* fixtures;
    const revoked = yield* edge(a, b);
    const descendant = yield* edge(b, c);
    const survivor = yield* edge(a, d);
    const projection = [revoked, descendant, survivor];
    const current = new Set(projection.map(edgeVersion));
    const rejected = new Set<string>();
    const f = fixture(projection, (target) => {
      if (target.kind === 'owner-basis' && !current.has(edgeVersion(target.edge))) {
        rejected.add(edgeVersion(target.edge));
        return Effect.succeed('denied');
      }
      return Effect.succeed('allowed');
    });
    expect(ids(yield* f.traverse(input))).toEqual(['b', 'c', 'd']);
    const replayStart = f.reads.length;
    current.delete(edgeVersion(revoked));
    const replay = yield* f.traverse(input);
    expect(rejected).toEqual(new Set([edgeVersion(revoked)]));
    expect(ids(replay)).toEqual(['d']);
    expect(replay).toEqual(yield* fixture([descendant, survivor]).traverse(input));
    expect(f.reads.slice(replayStart).map(({ source }) => source.resourceId)).toEqual(['a', 'd']);
  }),
);

it.effect('rechecks the prior path before expansion when Current relation authorization is revoked', () =>
  Effect.gen(function* relationsScenario4() {
    const { a, b, c, edge, fixture, input } = yield* fixtures;
    let checks = 0;
    const f = fixture([yield* edge(a, b), yield* edge(b, c)], (target) => {
      if (target.kind === 'owner-basis' && target.edge.source.resourceId === 'a') {
        checks += 1;
        return Effect.succeed(checks === 1 ? 'allowed' : 'denied');
      }
      return Effect.succeed('allowed');
    });
    const result = yield* f.traverse(input, f.context);
    expect(ids(result)).toEqual([]);
    expect(f.reads.map(({ source }) => source.resourceId)).toEqual(['a']);
  }),
);

it.effect('terminates cycles, deduplicates identity, and preserves two independent safe proofs', () =>
  Effect.gen(function* relationsScenario5() {
    const { a, b, c, d, edge, fixture, input } = yield* fixtures;
    const f = fixture([yield* edge(a, b), yield* edge(b, a), yield* edge(a, c), yield* edge(b, d), yield* edge(c, d)]);
    const result = yield* f.traverse(input, f.context);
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
    const { a, b, c, edge, fixture, input } = yield* fixtures;
    const f = fixture([yield* edge(a, b), yield* edge(a, b), yield* edge(a, c)]);
    const result = yield* f.traverse({ ...input, budget: { ...input.budget, fanout: 2 } }, f.context);
    expect(result.kind).toBe('bounded');
    expect(ids(result)).toEqual(['b', 'c']);
    if (result.kind !== 'unavailable') {
      expect(result.hits[0]?.paths).toHaveLength(1);
    }
  }),
);

it.effect('read, node, fanout and depth limits produce truthful incomplete rather than complete sets', () =>
  Effect.gen(function* relationsScenario7() {
    const { a, b, c, d, edge, fixture, input } = yield* fixtures;
    for (const limit of [{ reads: 1 }, { nodes: 2 }, { fanout: 1 }, { depth: 1 }]) {
      const f = fixture([yield* edge(a, b), yield* edge(a, c), yield* edge(b, d)]);
      const result = yield* f.traverse({ ...input, budget: { ...input.budget, ...limit } }, f.context);
      expect(result.kind).toBe('incomplete');
      expect(ids(result)).not.toContain('a');
    }
  }),
);

it.effect('unregistered, wrong-direction, foreign-Tenant and incompatible consumer operations are refused', () =>
  Effect.gen(function* relationsScenario8() {
    const { a, b, edge, fixture, input } = yield* fixtures;
    const f = fixture([yield* edge(a, b)]);
    expect(yield* f.traverse({ ...input, operations: ['invented'] }, f.context)).toEqual({
      kind: 'unavailable',
    });
    const foreign = yield* Schema.decodeUnknownEffect(CoreSearchResourceRefSchema)({
      ...a,
      tenantId: '00000000-0000-4000-8000-000000000009',
    });
    expect(yield* f.traverse({ ...input, roots: [foreign] }, f.context)).toEqual({ kind: 'unavailable' });
    const internal = fixture([yield* edge(a, b)], undefined, [{ ...registration(), consumers: ['ontos-search'] }]);
    expect(yield* internal.traverse(input, { ...internal.context, consumer: 'commerce-search' })).toEqual({
      kind: 'unavailable',
    });
    const reverse = fixture([yield* edge(a, b)], undefined, [{ ...registration(), direction: 'reverse' }]);
    expect(ids(yield* reverse.traverse(input, reverse.context))).toEqual([]);
    expect(f.reads).toHaveLength(0);
  }),
);

it.effect('expired owner evidence and an unavailable Current gate cannot release graph projection facts', () =>
  Effect.gen(function* relationsScenario9() {
    const { a, b, edge, fixture, input } = yield* fixtures;
    const stale = fixture([{ ...(yield* edge(a, b)), validTo: DateTime.makeUnsafe({ day: 1, month: 1, year: 1970 }) }]);
    expect(ids(yield* stale.traverse(input, stale.context))).toEqual([]);
    const unavailable = fixture([yield* edge(a, b)], () => Effect.succeed('unavailable'));
    expect(yield* unavailable.traverse(input, unavailable.context)).toEqual({ kind: 'unavailable' });
    expect(unavailable.reads).toHaveLength(0);
  }),
);

it.effect('Commerce resource disclosure gates run independently from internal relation availability', () =>
  Effect.gen(function* relationsScenario10() {
    const { a, b, edge, fixture, input } = yield* fixtures;
    const f = fixture([yield* edge(a, b)], (target, context) =>
      Effect.succeed(
        context.consumer === 'commerce-search' && target.kind === 'resource' && target.ref.resourceId === 'b'
          ? 'denied'
          : 'allowed',
      ),
    );
    expect(ids(yield* f.traverse(input, f.context))).toEqual(['b']);
    expect(ids(yield* f.traverse(input, { ...f.context, consumer: 'commerce-search' }))).toEqual([]);
  }),
);

it.effect('the time budget interrupts a stalled governed read without releasing unverified paths', () =>
  Effect.scoped(
    Effect.gen(function* relationsScenario11() {
      const { fixture, input } = yield* fixtures;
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
      const fiber = yield* Effect.forkChild(f.traverse(input, context));
      yield* Deferred.await(started);
      yield* TestClock.adjust('1 second');
      expect(yield* Fiber.join(fiber)).toEqual({ kind: 'unavailable' });
      expect(interrupted).toBe(true);
    }),
  ),
);

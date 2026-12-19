import { DateTime, Effect, Schema } from 'effect';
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
  RelationshipPolicy,
  RelationshipReadRequest,
  RelationshipRegistration,
} from '../../src/search/relations/contract.ts';
import { makeRelationshipTraversal } from '../../src/search/relations/runtime.ts';
import type { RelationshipTraversalInput } from '../../src/search/relations/runtime.ts';
import { callOkSchema, declaredCall, moduleOperation } from '../../src/sdk/index.ts';

const tenantId = '00000000-0000-4000-8000-000000000001';
const moduleId = 'owner.catalog';
const nodeType = 'owner.catalog.node';
const callName = 'link';
const purpose = 'discovery';
const ref = (resourceId: string) =>
  Schema.decodeUnknownEffect(CoreSearchResourceRefSchema)({
    moduleId,
    resourceId,
    resourceType: nodeType,
    tenantId,
  });

const recordReads =
  (edges: readonly OwnerRelationship[], reads: RelationshipReadRequest[]) => (request: RelationshipReadRequest) =>
    Effect.sync(() => {
      reads.push(request);
      return {
        edges: edges.filter((value) => value.source.resourceId === request.source.resourceId),
        exhausted: true,
        kind: 'current',
      } as const;
    });

const fixtures = Effect.gen(function* relationshipFixtures() {
  const ownerModuleId = yield* Schema.decodeUnknownEffect(SearchOwnerModuleIdSchema)(moduleId);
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
  const edge = Effect.fn('RelationsTest.edge')(function* edge(
    source: CoreSearchResourceRef,
    target: CoreSearchResourceRef,
    relation = callName,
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
    operations: [callName],
    roots: [a],
  };
  const common = {
    callName,
    consumers: ['ontos-search', 'commerce-search'],
    direction: 'forward',
    purposes: [purpose],
    relation: callName,
    sourceType: nodeType,
    targetType: nodeType,
  } as const;
  const routed: RelationshipRegistration = {
    ...common,
    declaration: declaredCall(
      moduleOperation({
        kind: 'read',
        path: '/reads/link',
        provider: { entrypointKey: 'owner.catalog.link', moduleId, schemaVersion: '1' },
        request: RelationshipReadRequestSchema,
        response: RelationshipReadResponseSchema,
      }),
      'search.relationship.link',
    ),
    kind: 'routed',
  };
  const run = (
    kind: RelationshipRegistration['kind'] | undefined,
    edges: readonly OwnerRelationship[],
    authorizeCurrent: RelationshipPolicy['authorizeCurrent'],
    candidate: RelationshipTraversalInput,
    withTransport: boolean,
  ) => {
    const reads: RelationshipReadRequest[] = [];
    const read = recordReads(edges, reads);
    const registration: RelationshipRegistration =
      kind === 'local' ? { ...common, kind, ownerModuleId, read } : { ...routed };
    if (kind === undefined) {
      Reflect.deleteProperty(registration, 'kind');
    }
    const call: NonNullable<RelationshipContext['call']> = (name, ...args) => {
      expect(kind).toBe('routed');
      expect(name).toBe(routed.callName);
      return Schema.decodeUnknownEffect(Schema.toType(RelationshipReadRequestSchema))(args[0]).pipe(
        Effect.flatMap(read),
        Effect.flatMap((value) =>
          Schema.decodeUnknownEffect(RelationshipReadResponseSchema.pipe(Schema.toType, callOkSchema))({
            _tag: 'Ok',
            value,
          }),
        ),
        Effect.orDie,
      );
    };
    const context = {
      consumer: 'commerce-search',
      consumerScope: 'guest:catalog',
      purpose,
      scope: { ...principal, correlationId: 'relations:1' },
    } satisfies RelationshipContext;
    return makeRelationshipTraversal()
      .traverse(candidate)
      .pipe(
        Effect.provideService(RelationshipAccess, {
          context: withTransport ? { ...context, call } : context,
          policy: { authorizeCurrent },
          registrations: [registration],
        }),
        Effect.map((outcome) => ({ outcome, reads })),
      );
  };
  return { a, b, c, edge, input, run };
});

const allow = () => Effect.succeed('allowed' as const);
const revoke = (): RelationshipPolicy['authorizeCurrent'] => {
  let checks = 0;
  return (target) => {
    if (target.kind === 'owner-basis') {
      checks += 1;
      return Effect.succeed(checks > 1 ? 'denied' : 'allowed');
    }
    return Effect.succeed('allowed');
  };
};

it.effect('routes and reads locally through the same path, policy and budget gates', () =>
  Effect.gen(function* relationshipParity() {
    const { a, b, c, edge, input, run } = yield* fixtures;
    const first = yield* edge(a, b);
    const edges = [first, yield* edge(b, c), yield* edge(b, a), first];
    const foreignOwner = yield* Schema.decodeUnknownEffect(SearchOwnerModuleIdSchema)('owner.foreign');
    const compare = Effect.fn('RelationsTest.compare')(function* compare(
      graph: readonly OwnerRelationship[],
      policy: () => RelationshipPolicy['authorizeCurrent'],
      candidate: RelationshipTraversalInput = input,
    ) {
      const routed = yield* run('routed', graph, policy(), candidate, true);
      const local = yield* run('local', graph, policy(), candidate, true);
      expect(local).toEqual(routed);
      return local;
    });
    const full = yield* compare(edges, () => allow);
    expect(full.outcome.kind).toBe('bounded');
    if (full.outcome.kind === 'bounded') {
      expect(full.outcome.hits).toHaveLength(2);
      expect(full.outcome.hits[1]?.paths[0]).toHaveLength(2);
    }
    expect(full.reads.map(({ source }) => source.resourceId)).toEqual(['a', 'b', 'c']);
    for (const denied of ['edge', 'field', 'owner-basis'] as const) {
      const result = yield* compare(
        edges,
        () => (target) => Effect.succeed(target.kind === denied ? 'denied' : 'allowed'),
      );
      expect(result.outcome).toEqual({ hits: [], kind: 'bounded' });
      expect(result.reads).toHaveLength(1);
    }
    const revoked = yield* compare(edges, revoke);
    expect(revoked.outcome).toEqual({ hits: [], kind: 'bounded' });
    expect(revoked.reads).toHaveLength(1);
    const wrongOwner = yield* compare([{ ...first, ownerModuleId: foreignOwner }], () => allow);
    expect(wrongOwner.outcome.kind).toBe('unavailable');
    const limited = yield* compare(edges, () => allow, { ...input, budget: { ...input.budget, reads: 1 } });
    expect(limited.outcome.kind).toBe('incomplete');
    expect(limited.reads).toHaveLength(1);
    expect(yield* run('local', edges, allow, input, false)).toEqual(full);
    expect(yield* run('routed', edges, allow, input, false)).toEqual({ outcome: { kind: 'unavailable' }, reads: [] });
  }),
);

it.effect('rejects an untagged registration without calling transport', () =>
  Effect.gen(function* rejectUntagged() {
    const { a, b, edge, input, run } = yield* fixtures;
    const edges = [yield* edge(a, b)];
    expect(yield* run(undefined, edges, allow, input, true)).toEqual({ outcome: { kind: 'unavailable' }, reads: [] });
  }),
);

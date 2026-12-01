import { Clock, DateTime, Effect, Schema } from 'effect';

import type { CoreSearchResourceRef } from '../projection.ts';
import type {
  OwnerRelationship,
  RelationshipAuthorizationTarget,
  RelationshipContext,
  RelationshipPathStep,
  RelationshipPolicy,
  RelationshipRegistration,
} from './contract.ts';

export class RelationshipGateUnavailable extends Schema.TaggedError<RelationshipGateUnavailable>()(
  'RelationshipGateUnavailable',
  {},
) {}
export const relationshipEndpoints = (edge: OwnerRelationship, direction: 'forward' | 'reverse') =>
  direction === 'forward' ? { source: edge.source, target: edge.target } : { source: edge.target, target: edge.source };
const currentEdge = (edge: OwnerRelationship, now: number): boolean =>
  DateTime.toEpochMillis(edge.validFrom) <= now &&
  (edge.validTo === undefined || now < DateTime.toEpochMillis(edge.validTo));
export const authorizeRelationshipTarget = Effect.fn('OwnerRelationships.authorizeTarget')(
  function* authorizeRelationshipTarget(
    target: RelationshipAuthorizationTarget,
    context: RelationshipContext,
    policy: RelationshipPolicy,
  ) {
    const decision = yield* policy.authorizeCurrent(target, context);
    if (decision === 'unavailable') {
      return yield* new RelationshipGateUnavailable({});
    }
    return decision === 'allowed';
  },
);
export const authorizeRelationshipStep = Effect.fn('OwnerRelationships.authorizeStep')(
  function* authorizeRelationshipStep(
    registration: RelationshipRegistration,
    edge: OwnerRelationship,
    source: CoreSearchResourceRef,
    target: CoreSearchResourceRef,
    context: RelationshipContext,
    policy: RelationshipPolicy,
  ) {
    const targets: readonly RelationshipAuthorizationTarget[] = [
      { kind: 'operation', registration, source },
      { kind: 'resource', ref: source },
      { edge, kind: 'edge' },
      { kind: 'resource', ref: target },
      ...edge.fields.map((field): RelationshipAuthorizationTarget => ({ edge, field: field.key, kind: 'field' })),
      { edge, kind: 'owner-basis' },
    ];
    const allowed = yield* Effect.reduce(
      targets,
      () => true,
      (safe, question) => (safe ? authorizeRelationshipTarget(question, context, policy) : Effect.succeed(false)),
    );
    return allowed && currentEdge(edge, yield* Clock.currentTimeMillis);
  },
);
export const authorizeRelationshipPath = (
  path: readonly RelationshipPathStep[],
  registry: ReadonlyMap<string, RelationshipRegistration>,
  context: RelationshipContext,
  policy: RelationshipPolicy,
) =>
  Effect.reduce(
    path,
    () => true,
    (safe, step) => {
      const registration = registry.get(step.callName);
      if (!safe || registration === undefined) {
        return Effect.succeed(false);
      }
      const linked = relationshipEndpoints(step.edge, step.direction);
      return authorizeRelationshipStep(registration, step.edge, linked.source, linked.target, context, policy);
    },
  );

import { Clock, DateTime, Effect, Schema } from 'effect';

import type { CoreSearchResourceRef } from '../projection.ts';
import { RelationshipAccess } from './access.ts';
import type {
  OwnerRelationship,
  RelationshipAuthorizationTarget,
  RelationshipPathStep,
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
  function* authorizeRelationshipTarget(target: RelationshipAuthorizationTarget) {
    const { context, policy } = yield* RelationshipAccess;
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
      (safe, question) => (safe ? authorizeRelationshipTarget(question) : Effect.succeed(false)),
    );
    return allowed && currentEdge(edge, yield* Clock.currentTimeMillis);
  },
);
export const authorizeRelationshipPath = Effect.fn('OwnerRelationships.authorizePath')(
  function* authorizeRelationshipPath(path: readonly RelationshipPathStep[]) {
    const { registrations } = yield* RelationshipAccess;
    return yield* Effect.reduce(
      path,
      () => true,
      (safe, step) => {
        const registration = registrations.find((entry) => entry.callName === step.callName);
        if (!safe || registration === undefined) {
          return Effect.succeed(false);
        }
        const linked = relationshipEndpoints(step.edge, step.direction);
        return authorizeRelationshipStep(registration, step.edge, linked.source, linked.target);
      },
    );
  },
);

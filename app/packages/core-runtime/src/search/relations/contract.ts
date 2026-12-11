import { Schema } from 'effect';
import type { Effect } from 'effect';

import type { OperationalScope } from '../../operations/context.ts';
import type { CallCapability, DeclaredCall, OperationRef } from '../../sdk/index.ts';
import { SearchOwnerModuleIdSchema } from '../owner-coverage/contract.ts';
import { CoreSearchResourceRefSchema } from '../projection.ts';
import type { CoreSearchResourceRef } from '../projection.ts';

const key = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000));
export const OwnerRelationIdSchema = key.pipe(Schema.brand('OwnerRelationId'));
export class RelationshipInvalid extends Schema.TaggedError<RelationshipInvalid>()('RelationshipInvalid', {
  cause: Schema.Defect(),
}) {}
const bound = Schema.Finite.check(Schema.isInt(), Schema.isGreaterThan(0));
export const RelationshipBudgetSchema = Schema.Struct({
  depth: bound.check(Schema.isLessThanOrEqualTo(32)),
  durationMs: bound.check(Schema.isLessThanOrEqualTo(60_000)),
  fanout: bound.check(Schema.isLessThanOrEqualTo(1000)),
  nodes: bound.check(Schema.isLessThanOrEqualTo(10_000)),
  reads: bound.check(Schema.isLessThanOrEqualTo(128)),
});
export type RelationshipBudget = typeof RelationshipBudgetSchema.Type;

export const OwnerRelationshipSchema = Schema.Struct({
  fields: Schema.Array(Schema.Struct({ key, value: Schema.Unknown })).check(Schema.isMaxLength(128)),
  ownerModuleId: SearchOwnerModuleIdSchema,
  relation: key,
  relationId: OwnerRelationIdSchema,
  revision: key,
  source: CoreSearchResourceRefSchema,
  sourceBasis: key,
  target: CoreSearchResourceRefSchema,
  validFrom: Schema.DateTimeUtcFromString,
  validTo: Schema.optionalKey(Schema.DateTimeUtcFromString),
});
export type OwnerRelationship = typeof OwnerRelationshipSchema.Type;

export const RelationshipReadRequestSchema = Schema.Struct({
  consumer: Schema.Literals(['ontos-search', 'commerce-search']),
  consumerScope: key,
  direction: Schema.Literals(['forward', 'reverse']),
  purpose: key,
  relation: key,
  source: CoreSearchResourceRefSchema,
});
export const RelationshipReadResponseSchema = Schema.Union([
  Schema.Struct({
    edges: Schema.Array(OwnerRelationshipSchema).check(Schema.isMaxLength(1000)),
    exhausted: Schema.Boolean,
    kind: Schema.Literal('current'),
  }),
  Schema.Struct({ kind: Schema.Literals(['unsupported', 'unavailable']) }),
]);
export type RelationshipReadRequest = typeof RelationshipReadRequestSchema.Type;
export type RelationshipReadResponse = typeof RelationshipReadResponseSchema.Type;
export type RelationshipReadOperation = OperationRef<
  typeof RelationshipReadRequestSchema,
  typeof RelationshipReadResponseSchema
>;
export type RelationshipCalls = Readonly<Record<string, DeclaredCall<RelationshipReadOperation>>>;

export type RelationshipRegistration = Readonly<{
  readonly callName: string;
  readonly consumers: readonly ('ontos-search' | 'commerce-search')[];
  readonly direction: 'forward' | 'reverse';
  readonly purposes: readonly string[];
  readonly relation: string;
  readonly sourceType: string;
  readonly targetType: string;
}> &
  (
    | Readonly<{ declaration: DeclaredCall<RelationshipReadOperation>; kind: 'routed' }>
    | Readonly<{
        kind: 'local';
        ownerModuleId: OwnerRelationship['ownerModuleId'];
        read: (request: RelationshipReadRequest) => Effect.Effect<RelationshipReadResponse>;
      }>
  );

export interface RelationshipContext {
  readonly call?: CallCapability<RelationshipCalls>;
  readonly consumer: 'ontos-search' | 'commerce-search';
  readonly consumerScope: string;
  readonly purpose: string;
  readonly scope: OperationalScope;
}

export type RelationshipAuthorizationTarget =
  | Readonly<{ kind: 'resource'; ref: CoreSearchResourceRef }>
  | Readonly<{ kind: 'operation'; registration: RelationshipRegistration; source: CoreSearchResourceRef }>
  | Readonly<{ edge: OwnerRelationship; kind: 'edge' }>
  | Readonly<{ edge: OwnerRelationship; field: string; kind: 'field' }>
  | Readonly<{ edge: OwnerRelationship; kind: 'owner-basis' }>;
export interface RelationshipPolicy {
  /** Current Permission/disclosure gates, and owner validation for `owner-basis`, are required. */
  readonly authorizeCurrent: (
    target: RelationshipAuthorizationTarget,
    context: RelationshipContext,
  ) => Effect.Effect<'allowed' | 'denied' | 'unavailable'>;
}

export interface RelationshipPathStep {
  readonly callName: string;
  readonly direction: 'forward' | 'reverse';
  readonly edge: OwnerRelationship;
}
export interface RelationshipHit {
  readonly paths: readonly (readonly RelationshipPathStep[])[];
  readonly ref: CoreSearchResourceRef;
}
/**
 * Internal outcome, never the public Commerce DTO. Bounded discovery does not certify a complete
 * domain set; J7 owner coverage and consumer-specific disclosure/partial policy remain separate.
 */
export type RelationshipOutcome =
  | Readonly<{ hits: readonly RelationshipHit[]; kind: 'bounded' | 'incomplete' }>
  | Readonly<{ kind: 'unavailable' }>;

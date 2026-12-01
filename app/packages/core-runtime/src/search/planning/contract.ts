import { Schema } from 'effect';

import type { OperationalScope } from '../../operations/context.ts';
import { CoreSearchResourceRefSchema } from '../projection.ts';

const key = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));
const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000));
export const PlanningPredicateIdSchema = key.pipe(Schema.brand('PlanningPredicateId'));
export const PlanningStepIdSchema = key.pipe(Schema.brand('PlanningStepId'));
export const PlanningConsumerSchema = Schema.Literals(['ontos-search', 'commerce-search']);
export const PlanningReadModeSchema = Schema.Literals(['candidates', 'browse']);
export type PlanningReadMode = typeof PlanningReadModeSchema.Type;

const positiveInteger = Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0));
const nonNegativeInteger = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));

export const PlanningPredicateValueSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('text'), value: key }),
  Schema.Struct({ kind: Schema.Literal('boolean'), value: Schema.Boolean }),
  Schema.Struct({
    amount: Schema.Number.check(Schema.isFinite()),
    // The owner validates the complete comparison basis; Core never converts it.
    basis: key,
    kind: Schema.Literal('quantity'),
    unit: key,
  }),
  Schema.Struct({ kind: Schema.Literal('reference'), ref: CoreSearchResourceRefSchema }),
]);

export const PlanningPredicateSchema = Schema.Struct({
  id: PlanningPredicateIdSchema,
  key,
  operator: Schema.Literals(['eq', 'lte', 'gte', 'before', 'after']),
  origin: Schema.Struct({ kind: Schema.Literals(['explicit-filter', 'interpreted']), locator: key }),
  owner: key,
  value: PlanningPredicateValueSchema,
});
export type PlanningPredicate = typeof PlanningPredicateSchema.Type;

export const PlanningPreferenceSchema = Schema.Struct({ kind: Schema.Literal('text'), text });
export const PlanningSortSchema = Schema.Struct({ direction: Schema.Literals(['asc', 'desc']), key });
export const PlanningModeSchema = Schema.Literals(['candidates', 'browse', 'complete']);
export type PlanningMode = typeof PlanningModeSchema.Type;

export const PlanningBudgetSchema = Schema.Struct({
  candidates: positiveInteger.check(Schema.isLessThanOrEqualTo(10_000)),
  costUnits: nonNegativeInteger.check(Schema.isLessThanOrEqualTo(1_000_000)),
  /** One cumulative monotonic deadline from execution admission through all model-input releases. */
  durationMs: positiveInteger.check(Schema.isLessThanOrEqualTo(60_000)),
  steps: positiveInteger.check(Schema.isLessThanOrEqualTo(32)),
  subqueries: positiveInteger.check(Schema.isLessThanOrEqualTo(128)),
  traversals: nonNegativeInteger.check(Schema.isLessThanOrEqualTo(32)),
});
export type PlanningBudget = typeof PlanningBudgetSchema.Type;

/**
 * A proposal has no authority-bearing context, fieldset, SQL, write or arbitrary selector.
 * Decode model/BFF input with onExcessProperty: 'error' before semantic validatePlan; this
 * schema establishes syntax only, never scope, permissions, owner facts or an executable plan.
 */
export const UntrustedSearchPlanSchema = Schema.Struct({
  budget: PlanningBudgetSchema,
  mode: PlanningModeSchema,
  predicates: Schema.Array(PlanningPredicateSchema).check(Schema.isMaxLength(64)),
  preferences: Schema.Array(PlanningPreferenceSchema).check(Schema.isMaxLength(16)),
  sort: PlanningSortSchema,
  steps: Schema.Array(
    Schema.Struct({
      // Each registered owner must decode this again with its strict argument schema.
      arguments: Schema.Unknown,
      dependsOn: Schema.Array(PlanningStepIdSchema).check(Schema.isMaxLength(32)),
      id: PlanningStepIdSchema,
      limit: positiveInteger.check(Schema.isLessThanOrEqualTo(10_000)),
      operation: key,
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
});
export type UntrustedSearchPlan = typeof UntrustedSearchPlanSchema.Type;
export type PlanningStep = UntrustedSearchPlan['steps'][number];

export const PlanningEvidenceSchema = Schema.Struct({
  fields: Schema.Array(Schema.Struct({ key, value: text })).check(Schema.isMaxLength(64)),
  locator: key,
  ref: CoreSearchResourceRefSchema,
  sourceRevision: key,
});
export type PlanningEvidence = typeof PlanningEvidenceSchema.Type;

/** Supplied by a governed application boundary, never decoded from a model proposal. */
export interface PlanningContext {
  readonly consumer: typeof PlanningConsumerSchema.Type;
  readonly consumerScope: string;
  readonly purpose: string;
  readonly scope: OperationalScope;
}

/**
 * The application establishes these requirements independently of the proposal. This seam does
 * not interpret natural language or certify an LLM's interpretation. Unresolved mandatory input
 * must be recorded here, even when a model omitted it from its proposal.
 */
export interface PlanningRequest {
  readonly ambiguities: readonly { readonly question: string; readonly requirement: string }[];
  readonly context: PlanningContext;
  readonly limits: PlanningBudget;
  readonly mode: PlanningMode;
  readonly predicates: readonly PlanningPredicate[];
  readonly preferences: UntrustedSearchPlan['preferences'];
  readonly requiredOperations: readonly string[];
  readonly sort: UntrustedSearchPlan['sort'];
}

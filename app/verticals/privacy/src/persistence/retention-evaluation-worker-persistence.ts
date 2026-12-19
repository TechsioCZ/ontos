import { defineScopedRoutine } from '@app/core-runtime';
import type { OutboxWorkerLegalEntityScope } from '@app/core-runtime';
import { Schema } from 'effect';

const RetentionWorkStatusSchema = Schema.Literals(['PENDING', 'READY', 'BLOCKED', 'INDETERMINATE', 'COMPLETED']);

const RoutineTimestampSchema = Schema.Union([Schema.Date, Schema.String]);

const RetentionEvaluationRoutineRowSchema = Schema.Struct({
  blocker_refs: Schema.Array(Schema.String),
  evaluated_at: RoutineTimestampSchema.pipe(Schema.OptionFromNullOr, Schema.toEncoded),
  outcome: Schema.Literals([
    'EVALUATED',
    'INVALID_INPUT',
    'NOT_DUE',
    'NOT_FOUND',
    'REPLAY',
    'SCOPE_MISMATCH',
    'STATE_AMBIGUOUS',
    'STATE_UNAVAILABLE',
  ]),
  owner_outcome_ref: Schema.String.pipe(Schema.OptionFromNullOr, Schema.toEncoded),
  reason: Schema.String,
  status: RetentionWorkStatusSchema.pipe(Schema.OptionFromNullOr, Schema.toEncoded),
  work_record: Schema.Unknown.pipe(Schema.OptionFromNullOr, Schema.toEncoded),
  work_ref: Schema.String.pipe(Schema.OptionFromNullOr, Schema.toEncoded),
});
export type RetentionEvaluationRoutineRow = typeof RetentionEvaluationRoutineRowSchema.Type;

const processRetentionEvaluationRoutine = defineScopedRoutine({
  name: 'process_retention_evaluation_work',
  ownerModuleKey: 'privacy.core',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'timestamptz' },
  ] as const,
  resultSchema: RetentionEvaluationRoutineRowSchema,
  routineKey: 'retention.evaluation-process',
  schema: 'privacy',
});

export const processRetentionEvaluationInScope = (
  scope: OutboxWorkerLegalEntityScope,
  input: {
    readonly evaluatedAt: Date;
    readonly messageId: string;
    readonly workRef: string;
  },
) =>
  scope.routineInvoker.invoke(processRetentionEvaluationRoutine, [input.workRef, input.messageId, input.evaluatedAt]);

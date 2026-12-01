import { Schema } from 'effect';
import type { Effect } from 'effect';

import type { OperationalScope } from '../../operations/context.ts';
import type { CallCapability, DeclaredCall, OperationRef } from '../../sdk/index.ts';
import type { OwnerReadContinuation } from './continuation.ts';
import { CoreSearchResourceRefSchema } from '../projection.ts';

const key = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000));
export const SearchOwnerModuleIdSchema = key.pipe(Schema.brand('SearchOwnerModuleId'));
export const OwnerCoverageOperationKeySchema = key.pipe(Schema.brand('OwnerCoverageOperationKey'));
export class OwnerCoverageInvalid extends Schema.TaggedError<OwnerCoverageInvalid>()('OwnerCoverageInvalid', {
  cause: Schema.Defect(),
  code: Schema.Literals(['schema', 'integrity']),
}) {}
export type { OwnerReadContinuation } from './continuation.ts';

export const OwnerReadTimeSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('current') }),
  Schema.Struct({ instant: Schema.DateTimeUtcFromString, kind: Schema.Literal('at') }),
]);
export const OwnerReadBindingSchema = Schema.Struct({
  contextFingerprint: key,
  mode: Schema.Literal('complete'),
  predicateFingerprint: key,
  sortFingerprint: key,
  time: OwnerReadTimeSchema,
});
export type OwnerReadBinding = typeof OwnerReadBindingSchema.Type;

export const OwnerReadConsistencySchema = Schema.Union([
  Schema.Struct({
    asOf: Schema.DateTimeUtcFromString,
    key,
    kind: Schema.Literals(['snapshot', 'revision']),
  }),
  Schema.Struct({ kind: Schema.Literal('unsupported') }),
]);
export type OwnerReadConsistency = typeof OwnerReadConsistencySchema.Type;

export const OwnerSetCoverageSchema = Schema.Struct({
  binding: OwnerReadBindingSchema,
  consistency: OwnerReadConsistencySchema,
  evidenceRef: key,
  kind: Schema.Literal('owner-set'),
  operationKey: OwnerCoverageOperationKeySchema,
  ownerModuleId: SearchOwnerModuleIdSchema,
});
export type OwnerSetCoverage = typeof OwnerSetCoverageSchema.Type;

export const OwnerReadRowSchema = Schema.Struct({
  fields: Schema.Array(Schema.Struct({ key, value: Schema.Unknown })).check(Schema.isMaxLength(128)),
  ref: CoreSearchResourceRefSchema,
  revision: key,
});
export type OwnerReadRow = typeof OwnerReadRowSchema.Type;

export const OwnerReadRequestSchema = Schema.Struct({
  binding: OwnerReadBindingSchema,
  consistency: Schema.optionalKey(OwnerReadConsistencySchema),
  cursor: Schema.optionalKey(key),
  predicate: Schema.Unknown,
  sort: Schema.Unknown,
});
export type OwnerReadRequest = typeof OwnerReadRequestSchema.Type;

export const OwnerReadPageSchema = Schema.Union([
  Schema.Struct({
    coverage: Schema.Union([OwnerSetCoverageSchema, Schema.Struct({ kind: Schema.Literal('unproven') })]),
    kind: Schema.Literal('page'),
    position: Schema.Union([
      Schema.Struct({ kind: Schema.Literal('end') }),
      Schema.Struct({ cursor: key, kind: Schema.Literal('more') }),
    ]),
    rows: Schema.Array(OwnerReadRowSchema).check(Schema.isMaxLength(1000)),
  }),
  Schema.Struct({ kind: Schema.Literals(['unsupported', 'unavailable']) }),
]);
export type OwnerReadPage = typeof OwnerReadPageSchema.Type;
export type OwnerReadOperation = OperationRef<typeof OwnerReadRequestSchema, typeof OwnerReadPageSchema>;
export type OwnerReadCalls = Readonly<Record<string, DeclaredCall<OwnerReadOperation>>>;

/** Established by the application, not accepted from a model's proposed operation arguments. */
export interface OwnerReadContext {
  readonly call: CallCapability<OwnerReadCalls>;
  readonly configurationRevision: string;
  readonly consumer: 'ontos-search' | 'commerce-search';
  readonly consumerScope: string;
  readonly purpose: string;
  readonly scope: OperationalScope;
}

export type CurrentReadDecision =
  | Readonly<{ kind: 'allowed'; scopeRevision: string }>
  | Readonly<{ kind: 'denied' | 'unavailable' }>;

/** Adopters supply real Current gates and owner coverage verification, never cached permission receipts. */
export interface OwnerReadPolicy {
  readonly authorizeCurrent: (
    context: OwnerReadContext,
    request: Readonly<{ predicate: unknown; sort: unknown; time: typeof OwnerReadTimeSchema.Type }>,
  ) => Effect.Effect<CurrentReadDecision>;
  readonly authorizeRow: (
    row: OwnerReadRow,
    context: OwnerReadContext,
  ) => Effect.Effect<'allowed' | 'denied' | 'unavailable'>;
  /** The registered owner validates predicate types, units, time meaning and the actual sort before use. */
  readonly validateRequest: (
    callName: string,
    request: Readonly<{ predicate: unknown; sort: unknown; time: typeof OwnerReadTimeSchema.Type }>,
  ) => Effect.Effect<'valid' | 'unsupported'>;
  readonly verifyCoverage: (
    coverage: OwnerSetCoverage,
    context: OwnerReadContext,
    observed: Readonly<{ endOfSet: boolean; rows: readonly OwnerReadRow[] }>,
  ) => Effect.Effect<'valid' | 'invalid' | 'unavailable'>;
  /** Checks the actual owner revision and declared time, including rows retained between internal pages. */
  readonly verifyRow: (
    row: OwnerReadRow,
    time: typeof OwnerReadTimeSchema.Type,
    context: OwnerReadContext,
    basis: OwnerReadConsistency | undefined,
  ) => Effect.Effect<'valid' | 'invalid' | 'unavailable'>;
}

/** Internal application outcome, not a public Commerce payload or permission receipt. */
export type OwnerReadOutcome =
  | Readonly<{ coverage: OwnerSetCoverage; kind: 'complete'; rows: readonly OwnerReadRow[] }>
  | Readonly<{
      kind: 'incomplete';
      next: Readonly<{ continuation: OwnerReadContinuation; kind: 'continue' }> | Readonly<{ kind: 'restart' }>;
      rows: readonly OwnerReadRow[];
    }>
  | Readonly<{
      kind: 'unavailable';
      reason: 'denied' | 'unsupported' | 'owner-unavailable' | 'authorization-unavailable';
    }>;

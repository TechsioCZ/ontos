import { defineScopedRoutine } from '@app/core-runtime';
import type { ScopedRoutineInvocationError, ScopedTransactionExecutor } from '@app/core-runtime';
import { DateTime, Effect, Option, Schema } from 'effect';

/*
 * The ordinary policy tables as the runtime role reaches them: one owner routine per lookup and per append, each
 * asserting the transaction's trusted scope. Every decision about what may be appended stays with the caller.
 */

const MODULE_KEY = 'commerce.assortment' as const;
const stored = Schema.String.pipe(Schema.brand('AssortmentPolicyRecordValue'));
const optionalStored = Schema.OptionFromNullOr(stored);
const instant = Schema.DateFromString;
const revisionNumber = Schema.Int;
const payload = Schema.Struct({ payload: Schema.Unknown });

const attribution = {
  actionInvocationId: stored,
  actorPrincipalId: stored,
  idempotencyKey: stored,
  provenanceRef: stored,
  reason: stored,
};

const StableRuleRecordSchema = Schema.Struct({
  ...attribution,
  createdAt: instant,
  stableCode: stored,
  stableRuleId: stored,
});
const RuleRevisionRecordSchema = Schema.Struct({
  ...attribution,
  effect: stored,
  purpose: stored,
  recordedAt: instant,
  revisionNumber,
  ruleRevisionId: stored,
  selectorKind: stored,
  selectorTargetOwnerModuleId: optionalStored,
  selectorTargetResourceId: optionalStored,
  selectorTargetResourceType: optionalStored,
  semanticFingerprint: stored,
  stableRuleId: stored,
});
const RuleRetirementRecordSchema = Schema.Struct({ ...attribution, effectiveAt: instant, stableRuleId: stored });
const BindingRecordSchema = Schema.Struct({
  ...attribution,
  applicabilityBindingId: stored,
  bindingKind: stored,
  channelResourceId: stored,
  customerGroupResourceId: optionalStored,
  effectiveFrom: instant,
  fixtureScopeVersion: optionalStored,
  marketResourceId: optionalStored,
  ruleRevisionId: stored,
  storefrontResourceId: optionalStored,
  subjectKind: optionalStored,
  subjectResourceId: optionalStored,
});
const BindingEndRecordSchema = Schema.Struct({ ...attribution, applicabilityBindingId: stored, effectiveAt: instant });

const tenantRoutine = <const Name extends string>(name: Name, routineKey: string) =>
  defineScopedRoutine({
    name,
    ownerModuleKey: MODULE_KEY,
    parameters: [
      { source: 'tenantId', type: 'uuid' },
      { source: 'input', type: 'jsonb' },
    ],
    resultSchema: payload,
    routineKey,
    schema: 'assortment',
  });
const legalEntityRoutine = <const Name extends string>(name: Name, routineKey: string) =>
  defineScopedRoutine({
    name,
    ownerModuleKey: MODULE_KEY,
    parameters: [
      { source: 'tenantId', type: 'uuid' },
      { source: 'legalEntityId', type: 'uuid' },
      { source: 'input', type: 'jsonb' },
    ],
    resultSchema: payload,
    routineKey,
    schema: 'assortment',
  });

const findStableRule = tenantRoutine('find_policy_stable_rule', 'policy.find-stable-rule');
const findRuleRevision = tenantRoutine('find_policy_rule_revision', 'policy.find-rule-revision');
const findRuleRetirement = tenantRoutine('find_policy_rule_retirement', 'policy.find-rule-retirement');
const findBinding = legalEntityRoutine('find_policy_binding', 'policy.find-binding');
const findBindingEnd = legalEntityRoutine('find_policy_binding_end', 'policy.find-binding-end');
const appendStableRule = tenantRoutine('append_policy_stable_rule', 'policy.append-stable-rule');
const appendRuleRevision = tenantRoutine('append_policy_rule_revision', 'policy.append-rule-revision');
const appendRuleRetirement = tenantRoutine('append_policy_rule_retirement', 'policy.append-rule-retirement');
const appendBinding = legalEntityRoutine('append_policy_binding', 'policy.append-binding');
const appendBindingEnd = legalEntityRoutine('append_policy_binding_end', 'policy.append-binding-end');

type Attribution = Readonly<Record<keyof typeof attribution, string>>;
type RuleRevisionAppend = Attribution &
  Readonly<{
    effect: string;
    purpose: string;
    revisionNumber: number;
    selectorKind: string;
    selectorTargetOwnerModuleId: string | null;
    selectorTargetResourceId: string | null;
    selectorTargetResourceType: string | null;
    semanticFingerprint: string;
    stableRuleId: string;
  }>;
type BindingAppend = Attribution &
  Readonly<{
    bindingKind: string;
    channelResourceId: string;
    customerGroupResourceId: string | null;
    effectiveFrom: DateTime.Utc;
    marketResourceId: string | null;
    ruleRevisionId: string;
    storefrontResourceId: string | null;
    subjectKind: string | null;
    subjectResourceId: string | null;
  }>;

/** At least one key is required; the routines refuse a lookup without one. */
type Lookup<Keys extends string> = Readonly<Partial<Record<Keys, string>>>;
type LockingLookup<Keys extends string> = Lookup<Keys> & Readonly<{ lock?: boolean }>;

export type AssortmentPolicyRecordFailure = ScopedRoutineInvocationError | Schema.SchemaError;

const StableRuleKeySchema = Schema.Struct({ stableRuleId: stored });
const BindingKeySchema = Schema.Struct({ applicabilityBindingId: stored });
const AppendedRevisionSchema = Schema.Struct({ revisionNumber, ruleRevisionId: stored });

/** The routine's one row, decoded by the record's own schema; `None` when it answered no row. */
const rowOf = <Value, Wire>(
  rows: Effect.Effect<readonly (typeof payload.Type)[], ScopedRoutineInvocationError>,
  schema: Schema.Codec<Value, Wire>,
): Effect.Effect<Option.Option<Value>, AssortmentPolicyRecordFailure> =>
  rows.pipe(
    Effect.flatMap(([row]) =>
      row === undefined ? Effect.succeedNone : Schema.decodeUnknownEffect(schema)(row.payload).pipe(Effect.asSome),
    ),
  );

const revisionRecord = (row: typeof RuleRevisionRecordSchema.Type) => ({
  ...row,
  selectorTargetOwnerModuleId: Option.getOrNull(row.selectorTargetOwnerModuleId),
  selectorTargetResourceId: Option.getOrNull(row.selectorTargetResourceId),
  selectorTargetResourceType: Option.getOrNull(row.selectorTargetResourceType),
});
const bindingRecord = (row: typeof BindingRecordSchema.Type) => ({
  ...row,
  customerGroupResourceId: Option.getOrNull(row.customerGroupResourceId),
  fixtureScopeVersion: Option.getOrNull(row.fixtureScopeVersion),
  marketResourceId: Option.getOrNull(row.marketResourceId),
  storefrontResourceId: Option.getOrNull(row.storefrontResourceId),
  subjectKind: Option.getOrNull(row.subjectKind),
  subjectResourceId: Option.getOrNull(row.subjectResourceId),
});

export const assortmentPolicyRecords = (transaction: ScopedTransactionExecutor) => ({
  appendBinding: (input: BindingAppend) =>
    rowOf(
      transaction.invoke(appendBinding, [{ ...input, effectiveFrom: DateTime.formatIso(input.effectiveFrom) }]),
      BindingKeySchema,
    ),
  appendBindingEnd: (input: Attribution & Readonly<{ applicabilityBindingId: string; effectiveAt: DateTime.Utc }>) =>
    rowOf(
      transaction.invoke(appendBindingEnd, [{ ...input, effectiveAt: DateTime.formatIso(input.effectiveAt) }]),
      BindingKeySchema,
    ),
  appendRuleRetirement: (input: Attribution & Readonly<{ effectiveAt: DateTime.Utc; stableRuleId: string }>) =>
    rowOf(
      transaction.invoke(appendRuleRetirement, [{ ...input, effectiveAt: DateTime.formatIso(input.effectiveAt) }]),
      StableRuleKeySchema,
    ),
  appendRuleRevision: (input: RuleRevisionAppend) =>
    rowOf(transaction.invoke(appendRuleRevision, [input]), AppendedRevisionSchema),
  appendStableRule: (input: Attribution & Readonly<{ stableCode: string }>) =>
    rowOf(transaction.invoke(appendStableRule, [input]), StableRuleKeySchema),
  findBinding: (key: LockingLookup<'applicabilityBindingId' | 'idempotencyKey'>) =>
    rowOf(transaction.invoke(findBinding, [key]), BindingRecordSchema).pipe(Effect.map(Option.map(bindingRecord))),
  findBindingEnd: (key: Lookup<'applicabilityBindingId' | 'idempotencyKey'>) =>
    rowOf(transaction.invoke(findBindingEnd, [key]), BindingEndRecordSchema),
  findRuleRetirement: (key: Lookup<'idempotencyKey' | 'stableRuleId'>) =>
    rowOf(transaction.invoke(findRuleRetirement, [key]), RuleRetirementRecordSchema),
  /** The latest Revision matching every given key. */
  findRuleRevision: (key: Lookup<'idempotencyKey' | 'ruleRevisionId' | 'stableRuleId'>) =>
    rowOf(transaction.invoke(findRuleRevision, [key]), RuleRevisionRecordSchema).pipe(
      Effect.map(Option.map(revisionRecord)),
    ),
  findStableRule: (key: LockingLookup<'idempotencyKey' | 'stableCode' | 'stableRuleId'>) =>
    rowOf(transaction.invoke(findStableRule, [key]), StableRuleRecordSchema),
});

import { defineScopedRoutine, trustedNow } from '@app/core-runtime';
import type { OperationalScope, ScopedRoutineInvocationError, ScopedTransactionExecutor } from '@app/core-runtime';
import { DateTime, Effect, Layer, Match, Option, Schema } from 'effect';

import { PurchaseApprovalTriggerEvidenceSourceFactory } from '../services/purchase-approval-trigger-evidence-source.ts';
import type {
  PurchaseApprovalTriggerCurrentEvidence,
  PurchaseApprovalTriggerEvidenceSource,
  PurchaseApprovalTriggerEvidenceSourceFactoryContract,
} from '../services/purchase-approval-trigger-evidence-source.ts';
import { ProfileCounterpartyRoleEligibilityResolverFactory } from '../profile-counterparty-role-eligibility.ts';
import { profilePersistenceServicesForTransaction } from './profile-persistence.ts';
import type { ProfilePersistenceDependencies } from './profile-persistence.ts';
import {
  PurchaseApprovalDependencyUnavailableSchema,
  PurchaseApprovalProfileEvidenceSchema,
  PurchaseApprovalProposalEvidenceSchema,
} from '../../shared/domain/purchase-limit-approval-trigger.ts';
import type { PurchaseApprovalDependencyUnavailable } from '../../shared/domain/purchase-limit-approval-trigger.ts';
import {
  PurchaseLimitDependencyUnavailableSchema,
  PurchaseLimitPolicyConflictSchema,
  PurchaseLimitPolicyServiceFactory,
  PurchaseLimitPolicySnapshotSchema,
  PurchaseLimitSubjectScopeMismatchSchema,
  resolveEffectivePurchaseLimitPolicy,
} from '../../shared/domain/purchase-limit-policy.ts';
import type {
  ChangeCounterpartyPurchaseLimitInput,
  ChangePrincipalPurchaseLimitOverrideInput,
  EffectivePurchaseLimitPolicyResult,
  PurchaseLimitDependencyUnavailable,
  PurchaseLimitPolicyConflict,
  PurchaseLimitPolicyMutationResult,
  PurchaseLimitPolicyService,
  PurchaseLimitPolicyServiceFactoryContract,
  PurchaseLimitPolicySnapshot,
  PurchaseLimitPolicySubject,
  PurchaseLimitSubjectScopeMismatch,
} from '../../shared/domain/purchase-limit-policy.ts';
import {
  PurchaseLimitComparableValueSchema,
  PurchaseLimitEvaluationSourceFactory,
  PurchaseLimitSellingLegalEntityIdSchema,
  PurchaseLimitSourceRevisionVectorSchema,
  PurchaseLimitStorefrontIdSchema,
} from '../../shared/domain/purchase-limit-evaluation.ts';
import type {
  PurchaseLimitEvaluationInput,
  PurchaseLimitEvaluationSourceFactoryContract,
  PurchaseLimitEvaluationSourceService,
  PurchaseLimitSourceRevisionVector,
} from '../../shared/domain/purchase-limit-evaluation.ts';
import {
  PurchaseLimitEvaluationCurrentFactsSchema,
  PurchaseLimitEvaluationCurrentnessPort,
} from '../../shared/domain/purchase-limit-evaluation-currentness-port.ts';
import type {
  PurchaseLimitEvaluationCurrentFacts,
  PurchaseLimitEvaluationCurrentnessPortService,
} from '../../shared/domain/purchase-limit-evaluation-currentness-port.ts';
import { PurchaseLimitFxUnavailableSchema } from '../../shared/domain/purchase-limit-fx-port.ts';
import type { PurchaseLimitFxPort, PurchaseLimitFxUnavailable } from '../../shared/domain/purchase-limit-fx-port.ts';
import type { PurchaseValue } from '../../shared/domain/purchase-limit.ts';

const PURCHASE_LIMIT_EVALUATION_SCOPE = 'commerce.customer-context.purchase-limit-evaluation-scope';
const MODULE_KEY = 'commerce.customer-context';
const POLICY_DEPENDENCY = 'commerce.customer-context.purchase-limit-policy';
const COUNTERPARTY_POLICY_SOURCE = 'counterparty-policy';
const PRINCIPAL_OVERRIDE_SOURCE = 'principal-override';
const PURCHASE_PROPOSAL_SOURCE = 'purchase-proposal';
const PURCHASING_PROFILE_SOURCE = 'purchasing-profile';
const PersistedPolicyKindSchema = Schema.Literals(['MONETARY_LIMIT', 'UNLIMITED']);

const PurchaseLimitPolicyRowSchema = Schema.Struct({
  amount: Schema.OptionFromNullOr(Schema.String),
  currency_code: Schema.OptionFromNullOr(Schema.String),
  outcome: Schema.Literals(['PRESENT', 'PROFILE_NOT_FOUND']),
  policy_id: Schema.OptionFromNullOr(Schema.String),
  policy_kind: Schema.OptionFromNullOr(Schema.Literals(['CLEARED', 'MONETARY_LIMIT', 'UNLIMITED'])),
  recorded_at: Schema.OptionFromNullOr(Schema.Union([Schema.Date, Schema.String])),
  revision: Schema.OptionFromNullOr(Schema.Int),
  source: Schema.OptionFromNullOr(Schema.Literals(['COUNTERPARTY_DEFAULT', 'PRINCIPAL_OVERRIDE'])),
  source_revision: Schema.OptionFromNullOr(Schema.String),
});
type PurchaseLimitPolicyRow = typeof PurchaseLimitPolicyRowSchema.Type;

const PurchaseLimitMutationRowSchema = Schema.Struct({
  current_amount: Schema.OptionFromNullOr(Schema.String),
  current_currency_code: Schema.OptionFromNullOr(Schema.String),
  current_policy_id: Schema.OptionFromNullOr(Schema.String),
  current_policy_kind: Schema.OptionFromNullOr(PersistedPolicyKindSchema),
  current_recorded_at: Schema.OptionFromNullOr(Schema.Union([Schema.Date, Schema.String])),
  current_revision: Schema.OptionFromNullOr(Schema.Int),
  outcome: Schema.Literals(['APPLIED', 'PROFILE_NOT_FOUND', 'REVISION_CONFLICT', 'UNCHANGED']),
  previous_amount: Schema.OptionFromNullOr(Schema.String),
  previous_currency_code: Schema.OptionFromNullOr(Schema.String),
  previous_policy_id: Schema.OptionFromNullOr(Schema.String),
  previous_policy_kind: Schema.OptionFromNullOr(PersistedPolicyKindSchema),
  previous_recorded_at: Schema.OptionFromNullOr(Schema.Union([Schema.Date, Schema.String])),
  previous_revision: Schema.OptionFromNullOr(Schema.Int),
});
type PurchaseLimitMutationRow = typeof PurchaseLimitMutationRowSchema.Type;

const readPurchaseLimitPoliciesRoutine = defineScopedRoutine({
  name: 'read_purchase_limit_policies',
  ownerModuleKey: MODULE_KEY,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'uuid' },
  ],
  // Core validates the native wire Type; nullable SQL values are normalized by this owner after invocation.
  resultSchema: Schema.toEncoded(PurchaseLimitPolicyRowSchema),
  routineKey: 'purchase-limit.read-current-policies',
  schema: 'commerce_customer_context',
});

const changePurchaseLimitPolicyRoutine = defineScopedRoutine({
  name: 'change_purchase_limit_policy',
  ownerModuleKey: MODULE_KEY,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'text' },
    { nullable: true, source: 'input', type: 'uuid' },
    { nullable: true, source: 'input', type: 'integer' },
    { source: 'input', type: 'text' },
    { nullable: true, source: 'input', type: 'text' },
    { nullable: true, source: 'input', type: 'numeric' },
    { nullable: true, source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
  ],
  // PostgreSQL returns scalars/null, never Effect Options. Decode into owner Options only after Core wire validation.
  resultSchema: Schema.toEncoded(PurchaseLimitMutationRowSchema),
  routineKey: 'purchase-limit.change-policy',
  schema: 'commerce_customer_context',
});

const PurchaseProposalCurrentnessRowSchema = Schema.Struct({ result: Schema.Json });
export const readCurrentPurchaseProposalRoutine = defineScopedRoutine({
  name: 'read_current_purchase_proposal_revision',
  ownerModuleKey: MODULE_KEY,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'jsonb' },
  ],
  resultSchema: PurchaseProposalCurrentnessRowSchema,
  routineKey: 'purchase-approval.read-current-proposal',
  schema: 'commerce_customer_context',
});

const dependencyUnavailable = (
  dependency: string,
  failure?: ScopedRoutineInvocationError,
): PurchaseLimitDependencyUnavailable =>
  PurchaseLimitDependencyUnavailableSchema.make({
    code: 'purchase_limit_dependency_unavailable',
    dependency,
    reason:
      failure === undefined
        ? `${dependency} is not configured for production Currentness validation`
        : `The scoped Purchase Limit routine failed (${failure.routineKey})`,
  });

const subjectScopeMismatch = (reason: string) =>
  PurchaseLimitSubjectScopeMismatchSchema.make({
    code: 'purchase_limit_subject_scope_mismatch',
    reason,
  });

const timestamp = (value: Date | string): string => (Schema.is(Schema.Date)(value) ? value.toISOString() : value);

/** PostgreSQL numeric preserves scale; the public exact-decimal value uses canonical text. */
const canonicalDecimal = (value: string): string => {
  if (!value.includes('.')) {
    return value;
  }
  let end = value.length;
  while (value[end - 1] === '0') {
    end -= 1;
  }
  if (value[end - 1] === '.') {
    end -= 1;
  }
  const canonical = value.slice(0, end);
  return canonical.length === 0 ? '0' : canonical;
};

const snapshotFromValues = (
  tenantId: string,
  subject: PurchaseLimitPolicySubject,
  values: Readonly<{
    amount: null | string;
    currencyCode: null | string;
    policyId: null | string;
    policyKind: 'MONETARY_LIMIT' | 'UNLIMITED' | null;
    recordedAt: Date | string | null;
    revision: null | number;
  }>,
): Effect.Effect<Option.Option<PurchaseLimitPolicySnapshot>, PurchaseLimitDependencyUnavailable> => {
  if (
    values.policyId === null ||
    values.policyKind === null ||
    values.recordedAt === null ||
    values.revision === null
  ) {
    return Effect.succeedNone;
  }
  let policy: Readonly<
    | { readonly _tag: 'UNLIMITED' }
    | {
        readonly _tag: 'MONETARY_LIMIT';
        readonly limit: Readonly<{
          readonly amount: string;
          readonly currency: string;
        }>;
      }
  > | null = null;
  if (values.policyKind === 'UNLIMITED') {
    policy = { _tag: 'UNLIMITED' };
  } else if (values.amount !== null && values.currencyCode !== null) {
    policy = {
      _tag: 'MONETARY_LIMIT',
      limit: {
        amount: canonicalDecimal(values.amount),
        currency: values.currencyCode,
      },
    };
  }
  if (policy === null) {
    return Effect.fail(dependencyUnavailable(POLICY_DEPENDENCY));
  }
  return Schema.decodeEffect(PurchaseLimitPolicySnapshotSchema)({
    changedAt: timestamp(values.recordedAt),
    policy,
    policyRef: {
      moduleId: MODULE_KEY,
      resourceId: values.policyId,
      resourceType: `${MODULE_KEY}.purchase-limit-policy`,
      tenantId,
    },
    revision: values.revision,
    subject,
  }).pipe(
    Effect.asSome,
    Effect.mapError((parseFailure) => {
      const failure = dependencyUnavailable(POLICY_DEPENDENCY);
      Object.defineProperty(failure, 'cause', {
        configurable: true,
        value: parseFailure,
      });
      return failure;
    }),
  );
};

const snapshotFromReadRow = (
  tenantId: string,
  counterpartyRef: ChangeCounterpartyPurchaseLimitInput['counterpartyRef'],
  principalId: string,
  row: PurchaseLimitPolicyRow,
) => {
  const subject: PurchaseLimitPolicySubject =
    Option.getOrNull(row.source) === 'PRINCIPAL_OVERRIDE'
      ? {
          _tag: 'PRINCIPAL_OVERRIDE',
          counterpartyRef,
          principalRef: { principalId, tenantId },
        }
      : { _tag: 'COUNTERPARTY_DEFAULT', counterpartyRef };
  return snapshotFromValues(tenantId, subject, {
    amount: Option.getOrNull(row.amount),
    currencyCode: Option.getOrNull(row.currency_code),
    policyId: Option.getOrNull(row.policy_id),
    policyKind: Option.match(row.policy_kind, {
      onNone: () => null,
      onSome: (kind) => (kind === 'CLEARED' ? null : kind),
    }),
    recordedAt: Option.getOrNull(row.recorded_at),
    revision: Option.getOrNull(row.revision),
  });
};

const mutationSnapshots = (
  tenantId: string,
  subject: PurchaseLimitPolicySubject,
  row: PurchaseLimitMutationRow,
): Effect.Effect<
  Readonly<{
    currentPolicy: null | PurchaseLimitPolicySnapshot;
    previousPolicy: null | PurchaseLimitPolicySnapshot;
  }>,
  PurchaseLimitDependencyUnavailable
> =>
  Effect.all(
    {
      currentPolicy: snapshotFromValues(tenantId, subject, {
        amount: Option.getOrNull(row.current_amount),
        currencyCode: Option.getOrNull(row.current_currency_code),
        policyId: Option.getOrNull(row.current_policy_id),
        policyKind: Option.getOrNull(row.current_policy_kind),
        recordedAt: Option.getOrNull(row.current_recorded_at),
        revision: Option.getOrNull(row.current_revision),
      }).pipe(Effect.map(Option.getOrNull)),
      previousPolicy: snapshotFromValues(tenantId, subject, {
        amount: Option.getOrNull(row.previous_amount),
        currencyCode: Option.getOrNull(row.previous_currency_code),
        policyId: Option.getOrNull(row.previous_policy_id),
        policyKind: Option.getOrNull(row.previous_policy_kind),
        recordedAt: Option.getOrNull(row.previous_recorded_at),
        revision: Option.getOrNull(row.previous_revision),
      }).pipe(Effect.map(Option.getOrNull)),
    },
    { concurrency: 2 },
  );

interface ReadCurrentPurchaseLimitPolicyInput {
  readonly counterpartyRef: ChangeCounterpartyPurchaseLimitInput['counterpartyRef'];
  readonly principalRef: Readonly<{
    readonly principalId: string;
    readonly tenantId: string;
  }>;
  readonly tenantId: string;
}

export interface CurrentPurchaseLimitPolicyState {
  readonly counterpartyPolicies: readonly PurchaseLimitPolicySnapshot[];
  readonly principalOverrides: readonly PurchaseLimitPolicySnapshot[];
  readonly result: EffectivePurchaseLimitPolicyResult;
  readonly sourceRevisions: PurchaseLimitSourceRevisionVector;
}

const policySourceRevision = (
  rows: readonly PurchaseLimitPolicyRow[],
  source: 'COUNTERPARTY_DEFAULT' | 'PRINCIPAL_OVERRIDE',
): Effect.Effect<PurchaseLimitSourceRevisionVector[number], PurchaseLimitDependencyUnavailable> => {
  const matching = rows.filter((row) => Option.getOrNull(row.source) === source);
  if (matching.length === 0) {
    const key = source === 'COUNTERPARTY_DEFAULT' ? COUNTERPARTY_POLICY_SOURCE : PRINCIPAL_OVERRIDE_SOURCE;
    return Effect.succeed({ revision: `${key}:absent`, source: key });
  }
  const [row] = matching;
  const revision = row === undefined ? null : Option.getOrNull(row.source_revision);
  if (matching.length !== 1 || revision === null) {
    return Effect.fail(dependencyUnavailable(POLICY_DEPENDENCY));
  }
  return Effect.succeed({
    revision,
    source: source === 'COUNTERPARTY_DEFAULT' ? COUNTERPARTY_POLICY_SOURCE : PRINCIPAL_OVERRIDE_SOURCE,
  });
};

export const readCurrentPurchaseLimitPolicyState = (
  transaction: ScopedTransactionExecutor,
  input: ReadCurrentPurchaseLimitPolicyInput,
): Effect.Effect<CurrentPurchaseLimitPolicyState, PurchaseLimitDependencyUnavailable> => {
  if (input.counterpartyRef.tenantId !== input.tenantId || input.principalRef.tenantId !== input.tenantId) {
    return Effect.fail(dependencyUnavailable('commerce.customer-context.purchase-limit-subject-scope'));
  }
  return transaction
    .invoke(readPurchaseLimitPoliciesRoutine, [input.counterpartyRef.resourceId, input.principalRef.principalId])
    .pipe(
      Effect.mapError((failure) => dependencyUnavailable(POLICY_DEPENDENCY, failure)),
      Effect.flatMap((rows) =>
        Schema.decodeEffect(Schema.Array(PurchaseLimitPolicyRowSchema))(rows).pipe(
          Effect.mapError((cause) => {
            const failure = dependencyUnavailable(POLICY_DEPENDENCY);
            Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
            return failure;
          }),
        ),
      ),
      Effect.flatMap((rows) =>
        rows.some(({ outcome }) => outcome === 'PROFILE_NOT_FOUND')
          ? Effect.fail(dependencyUnavailable('commerce.customer-context.counterparty-purchasing-profile'))
          : Effect.all(
              {
                counterpartyRevision: policySourceRevision(rows, 'COUNTERPARTY_DEFAULT'),
                overrideRevision: policySourceRevision(rows, 'PRINCIPAL_OVERRIDE'),
                snapshots: Effect.forEach(
                  rows,
                  (row) =>
                    snapshotFromReadRow(input.tenantId, input.counterpartyRef, input.principalRef.principalId, row),
                  { concurrency: 2 },
                ),
              },
              { concurrency: 3 },
            ),
      ),
      Effect.map(({ counterpartyRevision, overrideRevision, snapshots }) => {
        const present = snapshots.flatMap((snapshot) =>
          Option.match(snapshot, {
            onNone: () => [],
            onSome: (value) => [value],
          }),
        );
        const counterpartyPolicies = present.filter(({ subject }) =>
          Match.value(subject).pipe(
            Match.tag('COUNTERPARTY_DEFAULT', () => true),
            Match.tag('PRINCIPAL_OVERRIDE', () => false),
            Match.exhaustive,
          ),
        );
        const principalOverrides = present.filter(({ subject }) =>
          Match.value(subject).pipe(
            Match.tag('COUNTERPARTY_DEFAULT', () => false),
            Match.tag('PRINCIPAL_OVERRIDE', () => true),
            Match.exhaustive,
          ),
        );
        return {
          counterpartyPolicies,
          counterpartyRef: input.counterpartyRef,
          principalOverrides,
          result: resolveEffectivePurchaseLimitPolicy({
            counterpartyPolicies,
            counterpartyRef: input.counterpartyRef,
            principalId: input.principalRef.principalId,
            principalOverrides,
          }),
          sourceRevisions: [counterpartyRevision, overrideRevision],
        };
      }),
    );
};

export const readCurrentPurchaseLimitPolicy = (
  transaction: ScopedTransactionExecutor,
  input: ReadCurrentPurchaseLimitPolicyInput,
): Effect.Effect<EffectivePurchaseLimitPolicyResult, PurchaseLimitDependencyUnavailable> =>
  readCurrentPurchaseLimitPolicyState(transaction, input).pipe(Effect.map(({ result }) => result));

const mutationArguments = (input: ChangeCounterpartyPurchaseLimitInput) =>
  Match.value(input.change).pipe(
    Match.tag('CLEAR', () => ['CLEAR', null, null, null] as const),
    Match.tag('SET', ({ policy }) =>
      Match.value(policy).pipe(
        Match.tag('UNLIMITED', () => ['SET', 'UNLIMITED', null, null] as const),
        Match.tag('MONETARY_LIMIT', ({ limit }) => ['SET', 'MONETARY_LIMIT', limit.amount, limit.currency] as const),
        Match.exhaustive,
      ),
    ),
    Match.exhaustive,
  );

type PurchaseLimitPolicyPersistenceError =
  | PurchaseLimitDependencyUnavailable
  | PurchaseLimitPolicyConflict
  | PurchaseLimitSubjectScopeMismatch;

const changePurchaseLimitPolicy = (
  transaction: ScopedTransactionExecutor,
  input: ChangeCounterpartyPurchaseLimitInput,
  principalId: null | string,
): Effect.Effect<PurchaseLimitPolicyMutationResult, PurchaseLimitPolicyPersistenceError> => {
  if (input.counterpartyRef.tenantId === '') {
    return Effect.fail(subjectScopeMismatch('The Counterparty Tenant is missing'));
  }
  const [changeKind, policyKind, amount, currencyCode] = mutationArguments(input);
  const subject: PurchaseLimitPolicySubject =
    principalId === null
      ? { _tag: 'COUNTERPARTY_DEFAULT', counterpartyRef: input.counterpartyRef }
      : {
          _tag: 'PRINCIPAL_OVERRIDE',
          counterpartyRef: input.counterpartyRef,
          principalRef: {
            principalId,
            tenantId: input.counterpartyRef.tenantId,
          },
        };
  return transaction
    .invoke(changePurchaseLimitPolicyRoutine, [
      input.counterpartyRef.resourceId,
      principalId,
      input.expectedRevision,
      changeKind,
      policyKind,
      amount,
      currencyCode,
      input.reason,
      input.actorPrincipalId,
      input.actionInvocationId,
    ])
    .pipe(
      Effect.mapError((failure) => dependencyUnavailable(POLICY_DEPENDENCY, failure)),
      Effect.flatMap((rows) =>
        Schema.decodeEffect(Schema.Array(PurchaseLimitMutationRowSchema))(rows).pipe(
          Effect.mapError((cause) => {
            const failure = dependencyUnavailable(POLICY_DEPENDENCY);
            Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
            return failure;
          }),
        ),
      ),
      Effect.flatMap(([row]): Effect.Effect<PurchaseLimitPolicyMutationResult, PurchaseLimitPolicyPersistenceError> => {
        if (row === undefined) {
          return Effect.fail(dependencyUnavailable(POLICY_DEPENDENCY));
        }
        if (row.outcome === 'PROFILE_NOT_FOUND') {
          return Effect.fail(
            subjectScopeMismatch('The Counterparty Purchasing Profile is not available in the verified scope'),
          );
        }
        if (row.outcome === 'REVISION_CONFLICT') {
          return Effect.fail(
            PurchaseLimitPolicyConflictSchema.make({
              code: 'purchase_limit_policy_conflict',
              currentRevision: Option.getOrNull(row.current_revision),
              reason: 'The Purchase Limit policy changed concurrently',
            }),
          );
        }
        return mutationSnapshots(input.counterpartyRef.tenantId, subject, row).pipe(
          Effect.map(({ currentPolicy, previousPolicy }): PurchaseLimitPolicyMutationResult => ({
            currentPolicy,
            previousPolicy,
            status: row.outcome === 'APPLIED' ? 'CHANGED' : 'UNCHANGED',
          })),
        );
      }),
    );
};

export const changeCounterpartyPurchaseLimit = (
  transaction: ScopedTransactionExecutor,
  input: ChangeCounterpartyPurchaseLimitInput,
): Effect.Effect<PurchaseLimitPolicyMutationResult, PurchaseLimitPolicyPersistenceError> =>
  changePurchaseLimitPolicy(transaction, input, null);

export const changePrincipalPurchaseLimitOverride = (
  transaction: ScopedTransactionExecutor,
  input: ChangePrincipalPurchaseLimitOverrideInput,
): Effect.Effect<PurchaseLimitPolicyMutationResult, PurchaseLimitPolicyPersistenceError> => {
  if (input.principalRef.tenantId !== input.counterpartyRef.tenantId) {
    return Effect.fail(subjectScopeMismatch('The Principal and Counterparty must belong to the same Tenant'));
  }
  return changePurchaseLimitPolicy(transaction, input, input.principalRef.principalId);
};

const purchaseLimitPolicyServiceForTransaction = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope & { readonly legalEntityId: string },
): PurchaseLimitPolicyService => ({
  changeCounterpartyPolicy: (input) => {
    if (input.counterpartyRef.tenantId !== scope.tenantId || input.actorPrincipalId !== scope.principalId) {
      return Effect.fail(
        subjectScopeMismatch('The Counterparty and mutation Actor must match the verified operation scope'),
      );
    }
    return changeCounterpartyPurchaseLimit(transaction, input);
  },
  changePrincipalOverride: (input) => {
    if (
      input.counterpartyRef.tenantId !== scope.tenantId ||
      input.principalRef.tenantId !== scope.tenantId ||
      input.actorPrincipalId !== scope.principalId
    ) {
      return Effect.fail(subjectScopeMismatch('The Principal and Counterparty must belong to the verified Tenant'));
    }
    return changePrincipalPurchaseLimitOverride(transaction, input);
  },
  readCurrent: ({ counterpartyRef, principalRef }) =>
    readCurrentPurchaseLimitPolicy(transaction, {
      counterpartyRef,
      principalRef,
      tenantId: scope.tenantId,
    }),
});

const policyFactory: PurchaseLimitPolicyServiceFactoryContract = {
  make: <Transaction>(transaction: Transaction, scope: OperationalScope) => {
    if (scope.legalEntityId === undefined) {
      return Effect.fail(dependencyUnavailable('commerce.customer-context.purchase-limit-operational-scope'));
    }
    // eslint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: Core invokes owner factories only with its branded, scope-installed transaction; expires: 2027-03-31.
    const scopedTransaction = transaction as ScopedTransactionExecutor;
    return Effect.succeed(
      purchaseLimitPolicyServiceForTransaction(scopedTransaction, {
        ...scope,
        legalEntityId: scope.legalEntityId,
      }),
    );
  },
};

const purchaseLimitPolicyServiceFactoryLayer = Layer.succeed(PurchaseLimitPolicyServiceFactory, policyFactory);

const fxUnavailable = (reason: string, cause?: unknown): PurchaseLimitFxUnavailable => {
  const failure = PurchaseLimitFxUnavailableSchema.make({
    code: 'purchase_limit_fx_unavailable',
    reason,
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', {
      configurable: true,
      value: cause,
    });
  }
  return failure;
};

/** Launch supports exact same-currency Purchase Limit comparisons only. */
const purchaseLimitFxForLaunch = (decidedAt: string): PurchaseLimitFxPort => ({
  comparableValue: ({ purchaseValue, targetCurrency }) => {
    if (purchaseValue.monetaryAmount.currency !== targetCurrency) {
      return Effect.fail(
        fxUnavailable(
          `Cross-currency Purchase Limit comparison is not supported in the CZK Launch cutline (${purchaseValue.monetaryAmount.currency} to ${targetCurrency})`,
        ),
      );
    }

    return Schema.decodeEffect(PurchaseLimitComparableValueSchema)({
      decidedAt,
      decisionRef: purchaseValue.sourceRef,
      monetaryAmount: purchaseValue.monetaryAmount,
      purpose: 'PURCHASE_LIMIT_COMPARISON',
      roundingRuleRevision: purchaseValue.roundingRuleRevision,
      source: 'purchase-value',
      sourcePurchaseValueRevision: purchaseValue.sourceRevision,
      sourceRevision: purchaseValue.sourceRevision,
    }).pipe(Effect.mapError((cause) => fxUnavailable('The same-currency Purchase Value evidence is invalid', cause)));
  },
});

const EVALUATION_CURRENTNESS_DEPENDENCY = 'commerce.purchase-limit-evaluation-currentness';
const FX_DEPENDENCY = 'commerce.customer-context.purchase-limit-cross-currency';
const REQUIRED_EXTERNAL_REVISION_SOURCES = [
  'customer-commerce-policy',
  PURCHASE_PROPOSAL_SOURCE,
  PURCHASING_PROFILE_SOURCE,
  'storefront-context',
] as const;
const OWNER_REVISION_SOURCES = new Set([COUNTERPARTY_POLICY_SOURCE, PRINCIPAL_OVERRIDE_SOURCE]);

const dependencyUnavailableFromCause = (
  dependency: string,
  reason: string,
  cause?: unknown,
): PurchaseLimitDependencyUnavailable => {
  const failure = PurchaseLimitDependencyUnavailableSchema.make({
    code: 'purchase_limit_dependency_unavailable',
    dependency,
    reason,
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', {
      configurable: true,
      value: cause,
    });
  }
  return failure;
};

const approvalDependencyUnavailable = (
  dependency: 'CUSTOMER_PROFILE' | 'PURCHASE_LIMIT_EVALUATION',
  reason: string,
  cause?: unknown,
): PurchaseApprovalDependencyUnavailable => {
  const failure = PurchaseApprovalDependencyUnavailableSchema.make({
    code: 'purchase_approval_dependency_unavailable',
    dependency,
    reason,
    retryable: true,
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', {
      configurable: true,
      value: cause,
    });
  }
  return failure;
};

const authoritativeExternalFacts = (
  candidate: PurchaseLimitEvaluationCurrentFacts,
): Effect.Effect<typeof PurchaseLimitEvaluationCurrentFactsSchema.Type, PurchaseLimitDependencyUnavailable> =>
  Schema.decodeEffect(PurchaseLimitEvaluationCurrentFactsSchema)(candidate).pipe(
    Effect.mapError((cause) =>
      dependencyUnavailableFromCause(
        EVALUATION_CURRENTNESS_DEPENDENCY,
        'The external Currentness provider returned invalid Purchase Limit facts',
        cause,
      ),
    ),
    Effect.filterOrFail(
      ({ currentSourceRevisions }) =>
        REQUIRED_EXTERNAL_REVISION_SOURCES.every((source) =>
          currentSourceRevisions.some((candidateRevision) => candidateRevision.source === source),
        ) && currentSourceRevisions.every(({ source }) => !OWNER_REVISION_SOURCES.has(source)),
      () =>
        dependencyUnavailableFromCause(
          EVALUATION_CURRENTNESS_DEPENDENCY,
          'The external Currentness provider omitted required evidence or claimed owner-local sources',
        ),
    ),
  );

const combinedSourceRevisions = (
  external: PurchaseLimitSourceRevisionVector,
  policy: PurchaseLimitSourceRevisionVector,
  comparable: Option.Option<typeof PurchaseLimitComparableValueSchema.Type>,
): Effect.Effect<PurchaseLimitSourceRevisionVector, PurchaseLimitDependencyUnavailable> =>
  Schema.decodeEffect(PurchaseLimitSourceRevisionVectorSchema)([
    ...external,
    ...policy,
    ...Option.match(comparable, {
      onNone: () => [],
      onSome: (value) => [{ revision: value.sourceRevision, source: value.source }],
    }),
  ]).pipe(
    Effect.mapError((cause) =>
      dependencyUnavailableFromCause(
        EVALUATION_CURRENTNESS_DEPENDENCY,
        'Current Purchase Limit evidence contains duplicate or invalid source revisions',
        cause,
      ),
    ),
  );

const comparableForPolicy = (
  policyState: CurrentPurchaseLimitPolicyState,
  purchaseValue: PurchaseValue,
  fx: PurchaseLimitFxPort,
) =>
  Match.value(policyState.result).pipe(
    Match.tag('EFFECTIVE_POLICY', ({ effectivePolicy }) =>
      Match.value(effectivePolicy.policy).pipe(
        Match.tag('UNLIMITED', () => Effect.succeed(Option.none<typeof PurchaseLimitComparableValueSchema.Type>())),
        Match.tag('MONETARY_LIMIT', ({ limit }) =>
          limit.currency === purchaseValue.monetaryAmount.currency
            ? Effect.succeed(Option.none<typeof PurchaseLimitComparableValueSchema.Type>())
            : fx
                .comparableValue({
                  purchaseValue,
                  targetCurrency: limit.currency,
                })
                .pipe(
                  Effect.asSome,
                  Effect.mapError((cause) =>
                    dependencyUnavailableFromCause(
                      FX_DEPENDENCY,
                      'A Current purpose-specific comparable Purchase Value is unavailable',
                      cause,
                    ),
                  ),
                ),
        ),
        Match.exhaustive,
      ),
    ),
    Match.orElse(() => Effect.succeed(Option.none<typeof PurchaseLimitComparableValueSchema.Type>())),
  );

/** Pure owner snapshot plus released remote currentness/FX, with no database capability retained. */
export const finishPurchaseLimitEvaluationSnapshot = Effect.fn('PurchaseLimitEvaluation.finishSnapshot')(
  function* finishSnapshot(
    query: Parameters<PurchaseLimitEvaluationSourceService['loadCurrent']>[0]['query'],
    subject: {
      readonly legalEntityId: string;
      readonly principalId: string;
      readonly storefrontId: string;
      readonly tenantId: string;
    },
    policyState: Effect.Success<ReturnType<typeof readCurrentPurchaseLimitPolicyState>>,
    facts: typeof PurchaseLimitEvaluationCurrentFactsSchema.Type,
    decidedAt: DateTime.Utc,
  ) {
    const sellingLegalEntityId = yield* Schema.decodeEffect(PurchaseLimitSellingLegalEntityIdSchema)(
      subject.legalEntityId,
    ).pipe(
      Effect.mapError((cause) =>
        dependencyUnavailableFromCause(
          PURCHASE_LIMIT_EVALUATION_SCOPE,
          'The Selling Legal Entity scope is invalid',
          cause,
        ),
      ),
    );
    const storefrontId = yield* Schema.decodeEffect(PurchaseLimitStorefrontIdSchema)(subject.storefrontId).pipe(
      Effect.mapError((cause) =>
        dependencyUnavailableFromCause(PURCHASE_LIMIT_EVALUATION_SCOPE, 'The Storefront scope is invalid', cause),
      ),
    );
    if (
      facts.purchaseValue.sourceRef !== query.purchaseValue.sourceRef ||
      facts.currentSourceRevisions.find(({ source }) => source === PURCHASE_PROPOSAL_SOURCE)?.revision !==
        facts.purchaseValue.sourceRevision
    ) {
      return yield* Effect.fail(
        dependencyUnavailableFromCause(
          EVALUATION_CURRENTNESS_DEPENDENCY,
          'The Current Purchase Value is not bound to the claimed proposal reference and revision',
        ),
      );
    }

    const fx = decidedAt.pipe(DateTime.formatIso, purchaseLimitFxForLaunch);
    const comparableValue = yield* comparableForPolicy(policyState, facts.purchaseValue, fx);
    const currentSourceRevisions = yield* combinedSourceRevisions(
      facts.currentSourceRevisions,
      policyState.sourceRevisions,
      comparableValue,
    );

    const evaluationInput = {
      counterpartyPolicies: policyState.counterpartyPolicies,
      counterpartyRef: query.counterpartyRef,
      currentSourceRevisions,
      decidedAt,
      expectedSourceRevisions: query.expectedSourceRevisions,
      principalId: subject.principalId,
      principalOverrides: policyState.principalOverrides,
      purchaseValue: facts.purchaseValue,
      sellingLegalEntityId,
      storefrontId,
    } satisfies PurchaseLimitEvaluationInput;
    return Option.match(comparableValue, {
      onNone: () => evaluationInput,
      onSome: (value) => ({ ...evaluationInput, comparableValue: value }),
    });
  },
);

const purchaseLimitEvaluationSourceForBusinessSubject = (
  transaction: ScopedTransactionExecutor,
  subject: {
    readonly legalEntityId: string;
    readonly principalId: string;
    readonly storefrontId: string;
    readonly tenantId: string;
  },
  // eslint-disable-next-line effect-native/no-dependency-parameters -- This owner-local constructor is used only by the factory after yielding the Context service and by focused adapter tests; expires: 2027-09-09.
  currentness: PurchaseLimitEvaluationCurrentnessPortService,
): PurchaseLimitEvaluationSourceService => {
  const currentnessForTransaction =
    currentness.forTransaction?.(transaction, {
      legalEntityId: subject.legalEntityId,
      principalId: subject.principalId,
      storefrontId: subject.storefrontId,
      tenantId: subject.tenantId,
    }) ?? currentness;
  return {
    loadCurrent: ({ principalId, query }) => {
      if (
        principalId !== subject.principalId ||
        query.counterpartyRef.tenantId !== subject.tenantId ||
        query.storefrontId !== subject.storefrontId
      ) {
        return Effect.fail(
          dependencyUnavailableFromCause(
            PURCHASE_LIMIT_EVALUATION_SCOPE,
            'The Purchase Limit query does not match the trusted operation scope',
          ),
        );
      }

      return Effect.gen(function* loadCurrentPurchaseLimitEvaluation() {
        const decidedAt = yield* trustedNow.pipe(
          Effect.mapError((cause) =>
            dependencyUnavailableFromCause(
              PURCHASE_LIMIT_EVALUATION_SCOPE,
              'The Purchase Limit decision has no trusted time',
              cause,
            ),
          ),
        );
        const [facts, policyState] = yield* Effect.all(
          [
            currentnessForTransaction
              .resolveCurrent({
                claimedPurchaseValue: query.purchaseValue,
                counterpartyRef: query.counterpartyRef,
                expectedSourceRevisions: query.expectedSourceRevisions,
                observedAt: decidedAt,
                scope: {
                  legalEntityId: subject.legalEntityId,
                  principalId: subject.principalId,
                  storefrontId: subject.storefrontId,
                  tenantId: subject.tenantId,
                },
              })
              .pipe(Effect.flatMap(authoritativeExternalFacts)),
            readCurrentPurchaseLimitPolicyState(transaction, {
              counterpartyRef: query.counterpartyRef,
              principalRef: {
                principalId: subject.principalId,
                tenantId: subject.tenantId,
              },
              tenantId: subject.tenantId,
            }),
            Schema.decodeEffect(PurchaseLimitSellingLegalEntityIdSchema)(subject.legalEntityId),
            Schema.decodeEffect(PurchaseLimitStorefrontIdSchema)(subject.storefrontId),
          ],
          { concurrency: 4 },
        ).pipe(
          Effect.mapError((cause) =>
            Schema.is(PurchaseLimitDependencyUnavailableSchema)(cause)
              ? cause
              : dependencyUnavailableFromCause(
                  PURCHASE_LIMIT_EVALUATION_SCOPE,
                  'The trusted Purchase Limit operation scope is invalid',
                  cause,
                ),
          ),
        );

        return yield* finishPurchaseLimitEvaluationSnapshot(query, subject, policyState, facts, decidedAt);
      });
    },
  };
};

/** Existing buyer entrypoint: authenticated actor and evaluated buyer are the same identity. */
export const purchaseLimitEvaluationSourceForTransaction = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope & { readonly legalEntityId: string; readonly trustedStorefrontId: string },
  // eslint-disable-next-line effect-native/no-dependency-parameters -- The buyer entrypoint receives the Currentness Context service already yielded by the Action factory and only forwards it to the business-subject constructor; expires: 2027-09-10.
  currentness: PurchaseLimitEvaluationCurrentnessPortService,
): PurchaseLimitEvaluationSourceService =>
  purchaseLimitEvaluationSourceForBusinessSubject(
    transaction,
    {
      legalEntityId: scope.legalEntityId,
      principalId: scope.principalId,
      storefrontId: scope.trustedStorefrontId,
      tenantId: scope.tenantId,
    },
    currentness,
  );

/** Business subject is independently owner-verified; the authenticated service scope is never rewritten. */
export const purchaseLimitEvaluationSourceForVerifiedOrderSubject = (
  transaction: ScopedTransactionExecutor,
  // eslint-disable-next-line effect-native/no-dependency-parameters -- The verified-order entrypoint carries the already-yielded Currentness Context service inside its input and forwards it unchanged; expires: 2027-09-10.
  input: {
    readonly actualScope: OperationalScope;
    readonly businessSubject: { readonly buyerPrincipalId: string; readonly storefrontId: string };
    readonly currentness: PurchaseLimitEvaluationCurrentnessPortService;
  },
): Effect.Effect<PurchaseLimitEvaluationSourceService, PurchaseLimitDependencyUnavailable> =>
  Effect.suspend(() => {
    const { actualScope, businessSubject, currentness } = input;
    if (
      actualScope.legalEntityId === undefined ||
      transaction.scope.tenantId !== actualScope.tenantId ||
      transaction.scope.legalEntityId !== actualScope.legalEntityId
    ) {
      return Effect.fail(
        dependencyUnavailableFromCause(
          PURCHASE_LIMIT_EVALUATION_SCOPE,
          'The authenticated Order service scope is invalid',
        ),
      );
    }
    return Effect.succeed(
      purchaseLimitEvaluationSourceForBusinessSubject(
        transaction,
        {
          legalEntityId: actualScope.legalEntityId,
          principalId: businessSubject.buyerPrincipalId,
          storefrontId: businessSubject.storefrontId,
          tenantId: actualScope.tenantId,
        },
        currentness,
      ),
    );
  });

const sameCounterpartyRef = (
  left: PurchaseApprovalTriggerCurrentEvidence['profileEvidence']['counterpartyRef'],
  right: PurchaseApprovalTriggerCurrentEvidence['profileEvidence']['counterpartyRef'],
): boolean =>
  left.moduleId === right.moduleId &&
  left.resourceId === right.resourceId &&
  left.resourceType === right.resourceType &&
  left.tenantId === right.tenantId;

const sameProfileRef = (
  left: PurchaseApprovalTriggerCurrentEvidence['profileEvidence']['profileRef'],
  right: PurchaseApprovalTriggerCurrentEvidence['profileEvidence']['profileRef'],
): boolean =>
  left.kind === right.kind &&
  left.moduleId === right.moduleId &&
  left.resourceId === right.resourceId &&
  left.resourceType === right.resourceType &&
  left.tenantId === right.tenantId;

const approvalSourceRevisions = (facts: PurchaseLimitEvaluationCurrentFacts) => ({
  profile: facts.currentSourceRevisions.find(({ source }) => source === PURCHASING_PROFILE_SOURCE)?.revision,
  proposal: facts.currentSourceRevisions.find(({ source }) => source === PURCHASE_PROPOSAL_SOURCE)?.revision,
});

/**
 * Re-reads the owner-current profile gate and authoritative proposal facts inside the Action's
 * scoped transaction. No profile, Counterparty, proposal, Tenant, or Storefront identity is
 * promoted from an unverified payload.
 */
export const purchaseApprovalTriggerEvidenceSourceForTransaction = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope & {
    readonly legalEntityId: string;
    readonly trustedStorefrontId: string;
  },
  // eslint-disable-next-line effect-native/no-dependency-parameters -- The factory yields this explicit Currentness Context service before closing it into the scoped Action service; expires: 2027-09-09.
  currentness: PurchaseLimitEvaluationCurrentnessPortService,
  // The profile trading gate re-reads Party Registry role eligibility for Counterparty profiles.
  // Keep this dependency explicit so direct/unit callers cannot accidentally make production use
  // a local profile snapshot as an authorization substitute.
  profileDependencies: Pick<ProfilePersistenceDependencies, 'resolveCounterpartyRole'> = {},
): PurchaseApprovalTriggerEvidenceSource => {
  const currentnessForTransaction =
    currentness.forTransaction?.(transaction, {
      legalEntityId: scope.legalEntityId,
      principalId: scope.principalId,
      storefrontId: scope.trustedStorefrontId,
      tenantId: scope.tenantId,
    }) ?? currentness;
  type ApprovalEvidenceInput = Parameters<PurchaseApprovalTriggerEvidenceSource['loadCurrent']>[0];
  type CurrentnessInput = Parameters<PurchaseLimitEvaluationCurrentnessPortService['resolveCurrent']>[0];
  // oxlint-disable-next-line effect-native/no-literal-union-type-alias -- This factory-local branch label is compile-time-only and has no runtime boundary that would consume an owning Schema vocabulary.
  type ApprovalEvidenceKind = 'candidate' | 'current';

  const requestMatchesTrustedScope = (
    payload: ApprovalEvidenceInput['payload'],
    trustedContext: ApprovalEvidenceInput['trustedContext'],
  ): boolean =>
    payload.counterpartyRef.tenantId === scope.tenantId &&
    payload.profileRef.tenantId === scope.tenantId &&
    payload.storefrontId === scope.trustedStorefrontId &&
    trustedContext.principalId === scope.principalId &&
    trustedContext.sellingLegalEntityId === scope.legalEntityId &&
    trustedContext.storefrontId === scope.trustedStorefrontId &&
    sameCounterpartyRef(trustedContext.counterpartyRef, payload.counterpartyRef);

  const evidenceMessage = (
    evidenceKind: ApprovalEvidenceKind,
    candidateMessage: string,
    currentMessage: string,
  ): string => (evidenceKind === 'candidate' ? candidateMessage : currentMessage);

  const bindingFailure = (
    evidenceKind: ApprovalEvidenceKind,
    profileEvidenceIsBound: boolean,
    proposalEvidenceIsBound: boolean,
  ) => {
    if (!profileEvidenceIsBound || (evidenceKind === 'candidate' && !proposalEvidenceIsBound)) {
      return approvalDependencyUnavailable(
        evidenceKind === 'candidate' ? 'PURCHASE_LIMIT_EVALUATION' : 'CUSTOMER_PROFILE',
        evidenceMessage(
          evidenceKind,
          'Candidate owner facts are not bound to the requested proposal/profile revision',
          'Current Customer Profile evidence is not bound to the requested Counterparty and owner revision',
        ),
      );
    }
    if (evidenceKind === 'current' && !proposalEvidenceIsBound) {
      return approvalDependencyUnavailable(
        'PURCHASE_LIMIT_EVALUATION',
        'Current Purchase Proposal evidence is not bound to its immutable reference and revision',
      );
    }
    // oxlint-disable-next-line unicorn/no-useless-undefined -- Explicit undefined preserves the optional dependency-failure contract.
    return undefined;
  };

  const loadApprovalEvidence = Effect.fn('purchaseApprovalTriggerEvidenceSourceForTransaction.loadApprovalEvidence')(
    function* loadApprovalEvidenceEffect(
      payload: ApprovalEvidenceInput['payload'],
      trustedContext: ApprovalEvidenceInput['trustedContext'],
      resolveFacts: (
        observedAt: CurrentnessInput['observedAt'],
      ) => Effect.Effect<PurchaseLimitEvaluationCurrentFacts, PurchaseLimitDependencyUnavailable>,
      evidenceKind: ApprovalEvidenceKind,
    ) {
      const evaluatedAt = yield* trustedNow.pipe(
        Effect.mapError((cause) =>
          approvalDependencyUnavailable(
            'PURCHASE_LIMIT_EVALUATION',
            'The approval evidence has no trusted time',
            cause,
          ),
        ),
      );
      const profileServices = profilePersistenceServicesForTransaction(
        transaction,
        {
          legalEntityId: scope.legalEntityId,
          principalId: scope.principalId,
          tenantId: scope.tenantId,
        },
        profileDependencies,
      );
      const [facts, profile, policyState] = yield* Effect.all(
        [
          resolveFacts(evaluatedAt).pipe(
            Effect.flatMap(authoritativeExternalFacts),
            Effect.mapError((cause) =>
              approvalDependencyUnavailable(
                'PURCHASE_LIMIT_EVALUATION',
                evidenceMessage(
                  evidenceKind,
                  'Candidate Purchase Proposal evidence is temporarily unavailable',
                  'Current Purchase Proposal evidence is temporarily unavailable',
                ),
                cause,
              ),
            ),
          ),
          profileServices.customerProfileTradingGate
            .evaluateGate(
              {
                authorizationSubject: {
                  counterpartyRef: trustedContext.counterpartyRef,
                  kind: 'COUNTERPARTY',
                },
                profileRef: payload.profileRef,
              },
              scope.tenantId,
            )
            .pipe(
              Effect.mapError((cause) =>
                approvalDependencyUnavailable(
                  'CUSTOMER_PROFILE',
                  'Current Customer Profile trading evidence is temporarily unavailable',
                  cause,
                ),
              ),
            ),
          readCurrentPurchaseLimitPolicyState(transaction, {
            counterpartyRef: payload.counterpartyRef,
            principalRef: {
              principalId: scope.principalId,
              tenantId: scope.tenantId,
            },
            tenantId: scope.tenantId,
          }).pipe(
            Effect.mapError((cause) =>
              approvalDependencyUnavailable(
                'PURCHASE_LIMIT_EVALUATION',
                'Current Purchase Limit policy evidence is temporarily unavailable',
                cause,
              ),
            ),
          ),
        ],
        { concurrency: 3 },
      );
      const sourceRevisions = approvalSourceRevisions(facts);
      const profileEvidenceIsBound =
        profile.subject.kind === 'COUNTERPARTY' &&
        sameCounterpartyRef(profile.subject.counterpartyRef, payload.counterpartyRef) &&
        sameProfileRef(profile.profileRef, payload.profileRef) &&
        sourceRevisions.profile === String(profile.revision);
      const proposalEvidenceIsBound =
        facts.purchaseValue.sourceRef === payload.proposalRevisionRef &&
        sourceRevisions.proposal === facts.purchaseValue.sourceRevision;
      const invalidBinding = bindingFailure(evidenceKind, profileEvidenceIsBound, proposalEvidenceIsBound);
      if (invalidBinding !== undefined) {
        return yield* Effect.fail(invalidBinding);
      }
      const currentSourceRevisions = yield* combinedSourceRevisions(
        facts.currentSourceRevisions,
        policyState.sourceRevisions,
        Option.none(),
      ).pipe(
        Effect.mapError((cause) =>
          approvalDependencyUnavailable(
            'PURCHASE_LIMIT_EVALUATION',
            evidenceMessage(
              evidenceKind,
              'Candidate Purchase Approval evidence contains invalid or colliding revisions',
              'Current Purchase Approval evidence contains invalid or colliding revisions',
            ),
            cause,
          ),
        ),
      );
      const rawProfileEvaluatedAt: unknown = profile.evaluatedAt;
      const [profileEvidence, proposalEvidence] = yield* Effect.all(
        [
          Schema.decodeUnknownEffect(PurchaseApprovalProfileEvidenceSchema)({
            counterpartyRef: payload.counterpartyRef,
            evaluatedAt: DateTime.isDateTime(rawProfileEvaluatedAt)
              ? DateTime.formatIso(rawProfileEvaluatedAt)
              : rawProfileEvaluatedAt,
            evaluationContext: trustedContext,
            gate: profile.gate,
            profileRef: profile.profileRef,
            revision: profile.revision,
            sourceRevision: sourceRevisions.profile,
          }).pipe(
            Effect.mapError((cause) =>
              approvalDependencyUnavailable('CUSTOMER_PROFILE', 'Current Customer Profile evidence is invalid', cause),
            ),
          ),
          Schema.decodeEffect(PurchaseApprovalProposalEvidenceSchema)({
            evaluatedAt: DateTime.formatIso(evaluatedAt),
            evaluationContext: trustedContext,
            proposalRevisionRef: facts.purchaseValue.sourceRef,
            purchaseValue: facts.purchaseValue,
            revision: facts.purchaseValue.sourceRevision,
            state: 'CURRENT',
          }).pipe(
            Effect.mapError((cause) =>
              approvalDependencyUnavailable(
                'PURCHASE_LIMIT_EVALUATION',
                'Current Purchase Proposal evidence is invalid',
                cause,
              ),
            ),
          ),
        ],
        { concurrency: 2 },
      );
      return { currentSourceRevisions, profileEvidence, proposalEvidence };
    },
  );

  return {
    loadCandidateCurrent: ({ candidateProposal, payload, trustedContext }) => {
      const { resolveCandidate } = currentnessForTransaction;
      if (resolveCandidate === undefined) {
        return Effect.fail(
          approvalDependencyUnavailable(
            'PURCHASE_LIMIT_EVALUATION',
            'Candidate Purchase Proposal currentness is not configured; creation cannot reuse a persisted CURRENT row',
          ),
        );
      }
      if (!requestMatchesTrustedScope(payload, trustedContext)) {
        return Effect.fail(
          approvalDependencyUnavailable(
            'CUSTOMER_PROFILE',
            'The candidate Purchase Proposal evidence request does not match the trusted operation scope',
          ),
        );
      }
      return loadApprovalEvidence(
        payload,
        trustedContext,
        (evaluatedAt) => {
          const candidateInput = {
            claimedPurchaseValue: payload.purchaseValue,
            counterpartyRef: payload.counterpartyRef,
            expectedSourceRevisions: payload.expectedSourceRevisions,
            observedAt: evaluatedAt,
            scope: {
              legalEntityId: scope.legalEntityId,
              principalId: scope.principalId,
              storefrontId: scope.trustedStorefrontId,
              tenantId: scope.tenantId,
            },
          };
          return candidateProposal === undefined
            ? resolveCandidate(candidateInput)
            : resolveCandidate({ ...candidateInput, candidateProposal });
        },
        'candidate',
      );
    },
    loadCurrent: ({ payload, trustedContext }) => {
      if (!requestMatchesTrustedScope(payload, trustedContext)) {
        return Effect.fail(
          approvalDependencyUnavailable(
            'CUSTOMER_PROFILE',
            'The Purchase Approval evidence request does not match the trusted operation scope',
          ),
        );
      }
      return loadApprovalEvidence(
        payload,
        trustedContext,
        (evaluatedAt) =>
          currentnessForTransaction.resolveCurrent({
            claimedPurchaseValue: payload.purchaseValue,
            counterpartyRef: payload.counterpartyRef,
            expectedSourceRevisions: payload.expectedSourceRevisions,
            observedAt: evaluatedAt,
            scope: {
              legalEntityId: scope.legalEntityId,
              principalId: scope.principalId,
              storefrontId: scope.trustedStorefrontId,
              tenantId: scope.tenantId,
            },
          }),
        'current',
      );
    },
  };
};

const evaluationSourceFactoryForCurrentness = (
  // eslint-disable-next-line effect-native/no-dependency-parameters -- The layer yields this Context service before closing it into the transaction factory; expires: 2027-09-09.
  currentness: PurchaseLimitEvaluationCurrentnessPortService,
): PurchaseLimitEvaluationSourceFactoryContract => ({
  make: <Transaction>(transaction: Transaction, scope: OperationalScope) => {
    if (scope.legalEntityId === undefined || scope.trustedStorefrontId === undefined) {
      return Effect.fail(
        dependencyUnavailableFromCause(
          'commerce.customer-context.purchase-limit-operational-scope',
          'Purchase Limit evaluation requires trusted Selling Legal Entity and Storefront scope',
        ),
      );
    }
    // eslint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: Core invokes owner factories only with its branded, scope-installed transaction; expires: 2027-03-31.
    const scopedTransaction = transaction as ScopedTransactionExecutor;
    return Effect.succeed(
      purchaseLimitEvaluationSourceForTransaction(
        scopedTransaction,
        {
          ...scope,
          legalEntityId: scope.legalEntityId,
          trustedStorefrontId: scope.trustedStorefrontId,
        },
        currentness.forOperation?.(scopedTransaction, scope) ?? currentness,
      ),
    );
  },
});

const approvalEvidenceFactoryForCurrentness = (
  // eslint-disable-next-line effect-native/no-dependency-parameters -- The layer yields this Context service before closing it into the transaction factory; expires: 2027-09-09.
  currentness: PurchaseLimitEvaluationCurrentnessPortService,
  roleResolverFactory: typeof ProfileCounterpartyRoleEligibilityResolverFactory.Service,
): PurchaseApprovalTriggerEvidenceSourceFactoryContract => ({
  make: <Transaction>(transaction: Transaction, scope: OperationalScope) => {
    if (scope.legalEntityId === undefined || scope.trustedStorefrontId === undefined) {
      return Effect.fail(
        approvalDependencyUnavailable(
          'CUSTOMER_PROFILE',
          'Purchase Approval evidence requires trusted Selling Legal Entity and Storefront scope',
        ),
      );
    }
    // eslint-disable-next-line typescript/no-unsafe-type-assertion -- SAFETY: Core invokes owner factories only with its branded, scope-installed transaction; expires: 2027-03-31.
    const scopedTransaction = transaction as ScopedTransactionExecutor;
    const resolveCounterpartyRole = roleResolverFactory.make({
      legalEntityId: scope.legalEntityId,
      operationalScope: scope,
      requestCorrelation: scope.correlationId,
      tenantId: scope.tenantId,
    });
    return Effect.succeed(
      purchaseApprovalTriggerEvidenceSourceForTransaction(
        scopedTransaction,
        {
          ...scope,
          legalEntityId: scope.legalEntityId,
          trustedStorefrontId: scope.trustedStorefrontId,
        },
        currentness.forOperation?.(scopedTransaction, scope) ?? currentness,
        { resolveCounterpartyRole },
      ),
    );
  },
});

/** Real owner composition over scoped persistence, explicit Currentness, and published FX. */
const purchaseLimitEvaluationSourceFactoryLayer = Layer.effect(
  PurchaseLimitEvaluationSourceFactory,
  PurchaseLimitEvaluationCurrentnessPort.pipe(
    Effect.map((currentness) => evaluationSourceFactoryForCurrentness(currentness)),
  ),
);

const purchaseApprovalTriggerEvidenceSourceFactoryLayer = Layer.effect(
  PurchaseApprovalTriggerEvidenceSourceFactory,
  Effect.all([PurchaseLimitEvaluationCurrentnessPort, ProfileCounterpartyRoleEligibilityResolverFactory], {
    concurrency: 2,
  }).pipe(
    Effect.map(([currentness, roleResolverFactory]) =>
      approvalEvidenceFactoryForCurrentness(currentness, roleResolverFactory),
    ),
  ),
);

/**
 * Production exposes the real source factory while the absent owner integrations remain an
 * explicit typed fail-closed leaf. Deployments replace that leaf with their authoritative adapter.
 */
export const purchaseLimitPersistenceLayer = Layer.mergeAll(
  purchaseLimitPolicyServiceFactoryLayer,
  purchaseLimitEvaluationSourceFactoryLayer,
  purchaseApprovalTriggerEvidenceSourceFactoryLayer,
);

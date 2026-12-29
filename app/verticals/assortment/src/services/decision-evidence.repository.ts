import { defineScopedRoutine } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { Context, DateTime, Effect, Option, Result, Schema } from 'effect';
import { and, eq } from 'drizzle-orm';
import {
  AssortmentDecisionEvidenceSchema,
  AssortmentDecisionRequestSchema,
  AssortmentGovernedDecisionSchema,
  AssortmentDependencyFailureError,
  AssortmentOwnerModuleIdSchema,
  AssortmentOwnerResourceRefSchema,
  AssortmentPurchaseConstituentSchema,
  AssortmentPurchaseRequestSchema,
} from '../../shared/domain/decision-contracts.ts';
import type {
  AssortmentDecisionEvidence,
  AssortmentDecisionRequest,
  AssortmentGovernedDecision,
  AssortmentOwnerResourceRef,
} from '../../shared/domain/decision-contracts.ts';
import { AssortmentConsumerDecisionEvidenceReferenceSchema } from '../../shared/domain/consumer-evidence.ts';
import type {
  AssortmentDecisionEvidenceStore,
  AssortmentOwnedPurchaseConstituentDecision,
  AssortmentOwnedVisibilityDecision,
} from '../../shared/domain/ports/decision-evaluation.ts';
import { makeAssortmentDecisionEvaluation } from '../../shared/domain/ports/decision-evaluation.ts';
import {
  AssortmentOwnerEvidence,
  makeUnavailableAssortmentOwnerEvidencePort,
} from '../../shared/domain/ports/owner-evidence.ts';
import type { AssortmentOwnerEvidencePort, AssortmentOwnerFailure } from '../../shared/domain/ports/owner-evidence.ts';
import { readAssortmentDecisionSetV1 } from './decision-set-reader.ts';
import { AssortmentPurchaseDecisionSets, makeAssortmentPurchaseDecisionSource } from './purchase-decision-source.ts';
import type { AssortmentPurchaseSourceContext } from './purchase-decision-source.ts';
import { verifyPurchaseDecisionEvidence } from './purchase-evidence-verification.ts';
import { assortmentDecisionMatchesRequest } from '../../shared/domain/decision-evidence.ts';
import { assortmentMeaningFingerprint } from './policy-administration.service.ts';
import { decisionEvidence } from '../database/schema.ts';

const DecisionJsonCodec = Schema.toCodecJson(AssortmentGovernedDecisionSchema);
const RequestJsonCodec = Schema.toCodecJson(AssortmentDecisionRequestSchema);
const constituentEquivalence = Schema.toEquivalence(AssortmentPurchaseConstituentSchema);
const PurchaseInputIdentitySchema = Schema.Struct({
  constituent: AssortmentPurchaseConstituentSchema,
  request: AssortmentPurchaseRequestSchema,
});
const MODULE_ID = 'commerce.assortment' as const;
const EVIDENCE_RESOURCE_TYPE = 'commerce.assortment.decision-evidence' as const;

export type AssortmentPersistedDecisionEvidence = Readonly<{
  readonly evidence: AssortmentDecisionEvidence;
  readonly outcome: 'ELIGIBLE' | 'INELIGIBLE';
  readonly request: AssortmentDecisionRequest;
}>;

export type AssortmentDecisionEvidenceInsert = Readonly<{
  readonly decisionJson: Schema.Json;
  readonly legalEntityId: string;
  readonly outcome: 'ELIGIBLE' | 'INELIGIBLE';
  readonly requestFingerprint: string;
  readonly requestJson: Schema.Json;
  readonly tenantId: string;
}>;

export type AssortmentDecisionEvidenceRow = Readonly<{
  readonly decisionEvidenceId: string;
  readonly decisionJson: Schema.Json;
  readonly legalEntityId: string;
  readonly outcome: string;
  readonly requestFingerprint: string;
  readonly requestJson: Schema.Json;
  readonly tenantId: string;
}>;

/** Narrow transaction-scoped query seam for persistence behavior and owner-focused tests. */
export interface AssortmentDecisionEvidencePersistencePort {
  readonly find: (
    query: Readonly<{ readonly id: string; readonly legalEntityId: string; readonly tenantId: string }>,
  ) => Effect.Effect<readonly AssortmentDecisionEvidenceRow[], AssortmentOwnerFailure>;
  readonly insert: (
    record: AssortmentDecisionEvidenceInsert,
  ) => Effect.Effect<Option.Option<string>, AssortmentOwnerFailure>;
}

export class AssortmentDecisionEvidencePersistence extends Context.Service<
  AssortmentDecisionEvidencePersistence,
  AssortmentDecisionEvidencePersistencePort
>()('@app/assortment/services/decision-evidence.repository/AssortmentDecisionEvidencePersistence') {}

const ownerModuleId = Result.getOrThrow(Schema.decodeResult(AssortmentOwnerModuleIdSchema)(MODULE_ID));

const unavailable = (cause?: unknown): InstanceType<typeof AssortmentDependencyFailureError> => {
  const failure = new AssortmentDependencyFailureError({
    code: 'DEPENDENCY_FAILURE',
    ownerModuleId,
    retryable: true,
    safeReasonCode: 'DEPENDENCY_UNAVAILABLE',
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

export const assortmentDecisionRequestFingerprint = (request: AssortmentDecisionRequest): string => {
  const normalized = {
    ...request,
    trustedContext: {
      ...request.trustedContext,
      operationTime: DateTime.formatIso(request.trustedContext.operationTime),
    },
  };
  return assortmentMeaningFingerprint(normalized);
};

const isScopedRequest = (request: AssortmentDecisionRequest, scope: OperationalScope): boolean =>
  scope.legalEntityId !== undefined &&
  request.trustedContext.tenantId === scope.tenantId &&
  request.trustedContext.sellingLegalEntityRef.resourceId === scope.legalEntityId &&
  request.trustedContext.sellingLegalEntityRef.tenantId === scope.tenantId;

const decisionEvidenceReference = (tenantId: string, resourceId: string) => ({
  evidenceRef: {
    moduleId: MODULE_ID,
    resourceId,
    resourceType: EVIDENCE_RESOURCE_TYPE,
    tenantId,
  },
  ownerModuleId: 'commerce.assortment',
});

type PersistableDecision = AssortmentOwnedPurchaseConstituentDecision | AssortmentOwnedVisibilityDecision;

const requestOf = (input: PersistableDecision): AssortmentDecisionRequest => input.request;

const evidenceOf = (input: PersistableDecision): AssortmentGovernedDecision => input.decision;

const inputHasExactConstituent = (input: PersistableDecision): boolean =>
  input.request.decisionPurpose === 'VISIBILITY' ||
  (Schema.is(PurchaseInputIdentitySchema)(input) &&
    constituentEquivalence(input.constituent, input.request.constituent));

const encodeDecision = (decision: AssortmentGovernedDecision) =>
  Schema.encodeUnknownEffect(DecisionJsonCodec)(decision).pipe(Effect.mapError(unavailable));

const encodeRequest = (request: AssortmentDecisionRequest) =>
  Schema.encodeUnknownEffect(RequestJsonCodec)(request).pipe(Effect.mapError(unavailable));

const decodeDecision = (value: Schema.Json) =>
  Schema.decodeEffect(DecisionJsonCodec)(value).pipe(Effect.mapError(unavailable));

const decodeRequest = (value: Schema.Json) =>
  Schema.decodeEffect(RequestJsonCodec)(value).pipe(Effect.mapError(unavailable));

const storedEvidence = (
  decision: AssortmentGovernedDecision,
  request: AssortmentDecisionRequest,
  row: Readonly<{ readonly outcome: string; readonly requestFingerprint: string }>,
): Effect.Effect<AssortmentPersistedDecisionEvidence, AssortmentOwnerFailure> => {
  if (
    (decision.outcome !== 'ELIGIBLE' && decision.outcome !== 'INELIGIBLE') ||
    row.outcome !== decision.outcome ||
    row.requestFingerprint !== assortmentDecisionRequestFingerprint(request) ||
    decision.evidence === undefined ||
    !Schema.is(AssortmentDecisionEvidenceSchema)(decision.evidence) ||
    !assortmentDecisionMatchesRequest(request, decision)
  ) {
    return Effect.fail(unavailable());
  }
  return Effect.succeed({ evidence: decision.evidence, outcome: decision.outcome, request });
};

const persistencePortForTransaction = (
  transaction: ScopedTransactionExecutor,
): AssortmentDecisionEvidencePersistencePort => ({
  find: ({ id, legalEntityId, tenantId }) =>
    transaction
      .select({
        decisionEvidenceId: decisionEvidence.decisionEvidenceId,
        decisionJson: decisionEvidence.decisionJson,
        legalEntityId: decisionEvidence.legalEntityId,
        outcome: decisionEvidence.outcome,
        requestFingerprint: decisionEvidence.requestFingerprint,
        requestJson: decisionEvidence.requestJson,
        tenantId: decisionEvidence.tenantId,
      })
      .from(decisionEvidence)
      .where(
        and(
          eq(decisionEvidence.decisionEvidenceId, id),
          eq(decisionEvidence.tenantId, tenantId),
          eq(decisionEvidence.legalEntityId, legalEntityId),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(unavailable)),
  insert: (record) =>
    transaction
      .insert(decisionEvidence)
      .values(record)
      .returning({ decisionEvidenceId: decisionEvidence.decisionEvidenceId })
      .pipe(
        Effect.map((rows) => Option.fromUndefinedOr(rows[0]?.decisionEvidenceId)),
        Effect.mapError(unavailable),
      ),
});

const decisionRecord = Effect.fnUntraced(function* decisionRecord(
  input: PersistableDecision,
  scope: OperationalScope,
): Effect.fn.Return<AssortmentDecisionEvidenceInsert, AssortmentOwnerFailure> {
  const request = requestOf(input);
  const decision = evidenceOf(input);
  const { legalEntityId } = scope;
  if (
    legalEntityId === undefined ||
    !isScopedRequest(request, scope) ||
    decision.outcome === 'INDETERMINATE' ||
    decision.evidence === undefined ||
    !Schema.is(AssortmentDecisionRequestSchema)(request) ||
    !assortmentDecisionMatchesRequest(request, decision) ||
    !inputHasExactConstituent(input)
  ) {
    return yield* unavailable();
  }
  const [decisionJson, requestJson] = yield* Effect.all([encodeDecision(decision), encodeRequest(request)], {
    concurrency: 2,
  });
  return {
    decisionJson,
    legalEntityId,
    outcome: decision.outcome,
    requestFingerprint: assortmentDecisionRequestFingerprint(request),
    requestJson,
    tenantId: scope.tenantId,
  };
});

/** One append for a unique Product roster. RETURNING order is not a correlation guarantee. */
export const persistDisclosureDecisions = Effect.fn('Assortment.persistDisclosureDecisions')(function* persist(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  inputs: readonly AssortmentOwnedVisibilityDecision[],
) {
  if (inputs.length === 0) {
    return [];
  }
  const records = yield* Effect.forEach(inputs, (input) => decisionRecord(input, scope), { concurrency: 1 });
  const rows = yield* transaction
    .insert(decisionEvidence)
    .values(records)
    .returning({
      decisionEvidenceId: decisionEvidence.decisionEvidenceId,
      requestFingerprint: decisionEvidence.requestFingerprint,
    })
    .pipe(Effect.mapError(unavailable));
  const ids = new Map(rows.map((row) => [row.requestFingerprint, row.decisionEvidenceId]));
  if (rows.length !== records.length || ids.size !== records.length || new Set(ids.values()).size !== records.length) {
    return yield* unavailable();
  }
  return yield* Effect.forEach(
    records,
    ({ requestFingerprint }) => {
      const id = ids.get(requestFingerprint);
      if (id === undefined) {
        return Effect.fail(unavailable());
      }
      ids.delete(requestFingerprint);
      return Schema.decodeEffect(AssortmentConsumerDecisionEvidenceReferenceSchema)(
        decisionEvidenceReference(scope.tenantId, id),
      ).pipe(Effect.mapError(unavailable));
    },
    { concurrency: 1 },
  );
});

/** Checks and encodes one decision before any statement is sent for it; `append` then records it. */
const prepareDecisionEvidence = Effect.fn('assortmentDecisionEvidence.prepare')(function* prepare(
  input: PersistableDecision,
  insert: AssortmentDecisionEvidencePersistencePort['insert'],
  scope: OperationalScope,
) {
  const record = yield* decisionRecord(input, scope);
  const append = Effect.fn('assortmentDecisionEvidence.append')(function* append() {
    const insertedId = yield* insert(record);
    if (Option.isNone(insertedId)) {
      return yield* unavailable();
    }
    return yield* Schema.decodeEffect(AssortmentConsumerDecisionEvidenceReferenceSchema)(
      decisionEvidenceReference(scope.tenantId, insertedId.value),
    ).pipe(Effect.mapError(unavailable));
  });
  return { append };
});

/** The append side alone, for a writer whose database access cannot read evidence back. */
export const assortmentDecisionEvidenceStoreFromInsert = (
  insert: AssortmentDecisionEvidencePersistencePort['insert'],
  scope: OperationalScope,
): AssortmentDecisionEvidenceStore => ({
  persist: Effect.fn('assortmentDecisionEvidenceRepositoryForScope.persist')(function* persistDecisionEvidence(input) {
    const { append } = yield* prepareDecisionEvidence(input, insert, scope);
    return yield* append();
  }),
});

export const assortmentDecisionEvidenceRepositoryFromPort = (
  persistence: AssortmentDecisionEvidencePersistencePort,
  scope: OperationalScope,
): AssortmentDecisionEvidenceStore & {
  readonly resolve: (
    reference: AssortmentOwnerResourceRef,
  ) => Effect.Effect<AssortmentPersistedDecisionEvidence, AssortmentOwnerFailure>;
} => ({
  ...assortmentDecisionEvidenceStoreFromInsert(persistence.insert, scope),
  resolve: Effect.fn('assortmentDecisionEvidenceRepositoryForScope.resolve')(
    function* resolveDecisionEvidence(reference) {
      if (
        scope.legalEntityId === undefined ||
        reference.tenantId !== scope.tenantId ||
        reference.moduleId !== MODULE_ID ||
        reference.resourceType !== EVIDENCE_RESOURCE_TYPE
      ) {
        return yield* unavailable();
      }
      const [row] = yield* persistence.find({
        id: reference.resourceId,
        legalEntityId: scope.legalEntityId,
        tenantId: scope.tenantId,
      });
      if (row === undefined || row.tenantId !== scope.tenantId || row.legalEntityId !== scope.legalEntityId) {
        return yield* unavailable();
      }
      const request = yield* decodeRequest(row.requestJson);
      // Preserve decode order so malformed request data cannot be hidden by a valid decision payload.
      // oxlint-disable-next-line effect-native/no-sequential-independent-yields
      const decision = yield* decodeDecision(row.decisionJson);
      return yield* storedEvidence(decision, request, row);
    },
  ),
});

export const assortmentDecisionEvidenceRepositoryForScope = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
) =>
  assortmentDecisionEvidenceRepositoryFromPort(
    AssortmentDecisionEvidencePersistence.of(persistencePortForTransaction(transaction)),
    scope,
  );

const DecisionEvidenceIdSchema = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('AssortmentDecisionEvidenceId'),
);

const guestEvidenceRoutine = <Name extends string>(name: Name, routineKey: `${string}.${string}`) =>
  defineScopedRoutine({
    name,
    ownerModuleKey: MODULE_ID,
    parameters: [
      { source: 'tenantId', type: 'uuid' },
      { source: 'legalEntityId', type: 'uuid' },
      { source: 'input', type: 'jsonb' },
    ],
    resultSchema: Schema.Struct({ payload: Schema.Struct({ decisionEvidenceId: DecisionEvidenceIdSchema }) }),
    routineKey,
    schema: 'assortment',
  });

const recordGuestPurchaseDecisionEvidence = guestEvidenceRoutine(
  'record_guest_purchase_decision_evidence',
  'guest-purchase.record-decision-evidence',
);
const recordGuestVisibilityDecisionEvidence = guestEvidenceRoutine(
  'record_guest_visibility_decision_evidence',
  'guest-visibility.record-decision-evidence',
);

const withoutOperationTime = <Context extends { readonly operationTime: DateTime.Utc }>({
  operationTime: _operationTime,
  ...rest
}: Context) => rest;

/**
 * The identity of everything a decision rests on and states, apart from the instant it was asked at: request, outcome,
 * candidates and every fact and set proof. Any change among them is another identity.
 */
const decisionFactsFingerprint = (request: AssortmentDecisionRequest, decision: AssortmentGovernedDecision) => {
  const { evidence } = decision;
  return assortmentMeaningFingerprint({
    decision:
      evidence === undefined
        ? decision
        : {
            ...decision,
            evidence: {
              ...withoutOperationTime(evidence),
              trustedContext: withoutOperationTime(evidence.trustedContext),
            },
          },
    request: { ...request, trustedContext: withoutOperationTime(request.trustedContext) },
  });
};

/**
 * Records anonymous evidence through the owner routine of its purpose, inside the caller's own transaction. The ledger
 * holds one record per distinct decision facts: deciding the same facts again answers the existing record, which keeps
 * the operation time and `recorded_at` of the first such decision. Later repeats are not recorded.
 */
const guestEvidenceAppend =
  (routine: ReturnType<typeof guestEvidenceRoutine>, transaction: ScopedTransactionExecutor) =>
  (input: PersistableDecision): AssortmentDecisionEvidencePersistencePort['insert'] =>
    Effect.fn('assortmentGuestDecisionEvidence.append')(function* appendRecord(record) {
      const materialFingerprint = decisionFactsFingerprint(requestOf(input), evidenceOf(input));
      const rows = yield* transaction
        .invoke(routine, [{ ...record, materialFingerprint }])
        .pipe(Effect.mapError(unavailable));
      return Option.fromUndefinedOr(rows[0]?.payload.decisionEvidenceId);
    });

/**
 * Evidence of several purchase decisions published in one transaction. Each is prepared first, so a decision that
 * cannot be recorded fails alone and before a statement of its own could end the transaction of the others.
 */
export const assortmentGuestPurchaseEvidenceForScope = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
) => {
  const append = guestEvidenceAppend(recordGuestPurchaseDecisionEvidence, transaction);
  return {
    prepare: (input: AssortmentOwnedPurchaseConstituentDecision) =>
      prepareDecisionEvidence(input, append(input), scope),
  };
};

/** One purchase decision recorded as it is decided, for a caller that decides them one by one. */
export const assortmentGuestPurchaseEvidenceStoreForScope = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
): AssortmentDecisionEvidenceStore => {
  const append = guestEvidenceAppend(recordGuestPurchaseDecisionEvidence, transaction);
  return { persist: (input) => assortmentDecisionEvidenceStoreFromInsert(append(input), scope).persist(input) };
};

export const assortmentGuestVisibilityEvidenceStoreForScope = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
): AssortmentDecisionEvidenceStore => {
  const append = guestEvidenceAppend(recordGuestVisibilityDecisionEvidence, transaction);
  return { persist: (input) => assortmentDecisionEvidenceStoreFromInsert(append(input), scope).persist(input) };
};

/**
 * Assortment's own decision sets, read in the caller's transaction. A set the owner cannot prove now is a failed read,
 * never an empty one.
 */
const decisionSetsForTransaction = (transaction: ScopedTransactionExecutor) =>
  AssortmentPurchaseDecisionSets.of({
    boundaries: (query) =>
      readAssortmentDecisionSetV1(transaction, query).pipe(
        Effect.flatMap((set) =>
          set.kind === 'COMPLETE_BOUNDARY_SET' ? Effect.succeed(set) : Effect.fail(unavailable()),
        ),
        Effect.mapError(unavailable),
      ),
    candidates: (query) =>
      readAssortmentDecisionSetV1(transaction, query).pipe(
        Effect.flatMap((set) =>
          set.kind === 'COMPLETE_ORDINARY_CANDIDATE_SET' ? Effect.succeed(set) : Effect.fail(unavailable()),
        ),
        Effect.mapError(unavailable),
      ),
  });

/** The PURCHASE source's environment in one transaction: Assortment's own decision sets and the owner evidence given. */
export const assortmentPurchaseSourceContextForTransaction = (
  transaction: ScopedTransactionExecutor,
  ownerEvidence: AssortmentOwnerEvidencePort = makeUnavailableAssortmentOwnerEvidencePort(),
): AssortmentPurchaseSourceContext =>
  Context.make(AssortmentOwnerEvidence, ownerEvidence).pipe(
    Context.add(AssortmentPurchaseDecisionSets, decisionSetsForTransaction(transaction)),
  );

/**
 * The generic Assortment decision evaluation of one governed execution. PURCHASE is decided by the live source over
 * Assortment's own decision sets and the owner evidence given. Until every owner's evidence can be asked in this
 * execution the default is the fail-closed port: every PURCHASE is then INDETERMINATE, never ELIGIBLE.
 */
export const assortmentDecisionEvaluationForScope = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  ownerEvidence: AssortmentOwnerEvidencePort = makeUnavailableAssortmentOwnerEvidencePort(),
) =>
  makeAssortmentDecisionEvaluation({
    evidenceStore: assortmentDecisionEvidenceRepositoryForScope(transaction, scope),
    source: makeAssortmentPurchaseDecisionSource(
      assortmentPurchaseSourceContextForTransaction(transaction, ownerEvidence),
    ),
  });

/**
 * Assortment's own verification of one PURCHASE decision evidence it issued, in this execution's transaction: the stored
 * evidence of exactly this tenant and legal entity is read back and every proof it rests on is asked again. Assortment's
 * own proofs are re-read; the Selection, subject, membership and classification stay with their owners, so with the
 * fail-closed default port nothing is stated CURRENT. Not exposed as a public operation: that needs the owner's approval.
 */
export const assortmentPurchaseEvidenceAnswerForScope = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  ownerEvidence: AssortmentOwnerEvidencePort = makeUnavailableAssortmentOwnerEvidencePort(),
) =>
  Effect.fn('assortmentPurchaseEvidenceAnswerForScope')(function* answer(evidenceId: string) {
    const reference = yield* Schema.decodeUnknownEffect(AssortmentOwnerResourceRefSchema)({
      moduleId: MODULE_ID,
      resourceId: evidenceId,
      resourceType: EVIDENCE_RESOURCE_TYPE,
      tenantId: scope.tenantId,
    }).pipe(Effect.mapError(unavailable));
    const stored = yield* assortmentDecisionEvidenceRepositoryForScope(transaction, scope).resolve(reference);
    return yield* verifyPurchaseDecisionEvidence(evidenceId, stored).pipe(
      Effect.provideContext(assortmentPurchaseSourceContextForTransaction(transaction, ownerEvidence)),
    );
  });

export const assortmentDecisionEvidenceReferenceForScope = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
) => assortmentDecisionEvidenceRepositoryForScope(transaction, scope).resolve;

import { defineScopedRoutine, OperationContextUnavailable } from '@app/core-runtime';
import type { OperationalScope, ReadServiceFactory, ScopedRoutineInvoker } from '@app/core-runtime';
import { and, eq } from 'drizzle-orm';
import { Clock, Effect, Predicate, Ref, Schema, SchemaIssue } from 'effect';
import { FinanceConflict, FinancePersistenceUnavailable } from '../../shared/actions/apply-command.ts';
import { FinanceStateSchema } from '../../shared/apis/records.ts';
import type { FinanceState } from '../../shared/apis/records.ts';
import { financeDocumentContents, ledgerRevisions } from '../database/schema.ts';

import { recordChanges } from './record-changes.ts';
import type { RecordSelection } from './record-changes.ts';

type Transaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];
const revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const financeModuleKey = 'finance.billing';
const scopeParameters = [
  { source: 'tenantId', type: 'uuid' },
  { source: 'legalEntityId', type: 'uuid' },
] as const;
export const readRecordsRoutine = defineScopedRoutine({
  name: 'read_records',
  ownerModuleKey: financeModuleKey,
  parameters: [
    ...scopeParameters,
    { nullable: true, source: 'input', type: 'text[]' },
    { nullable: true, source: 'input', type: 'text' },
    { nullable: true, source: 'input', type: 'text' },
  ],
  resultSchema: Schema.Struct({ revision, state: Schema.Unknown }),
  routineKey: 'finance-billing.read-records',
  schema: 'finance_billing',
});
export const commitRecordsRoutine = defineScopedRoutine({
  name: 'commit_records',
  ownerModuleKey: financeModuleKey,
  parameters: [...scopeParameters, { source: 'input', type: 'integer' }, { source: 'input', type: 'jsonb' }],
  resultSchema: Schema.Struct({ revision }),
  routineKey: 'finance-billing.commit-records',
  schema: 'finance_billing',
});
export type RecordsSnapshot = typeof readRecordsRoutine.resultSchema.Type;
const conflict = (reason: string) => new FinanceConflict({ code: 'finance_conflict', reason });
const unavailable = (cause?: Error) =>
  Object.defineProperty(
    new FinancePersistenceUnavailable({
      code: 'finance_persistence_unavailable',
      reason: 'Finance persistence is temporarily unavailable',
    }),
    'cause',
    { value: cause },
  );

const STORED_DECODE_WARNING_INTERVAL_MS = 60_000;
/** When each company's ledger last warned, and how many failures it has not reported since. */
const storedDecodeWarnings = Ref.makeUnsafe(new Map<string, { readonly at: number; readonly unreported: number }>());
const pathSegment = (segment: PropertyKey | { readonly key: PropertyKey }) =>
  String(Predicate.hasProperty(segment, 'key') ? segment.key : segment);
const STORED_RULE_NOT_MET = 'rule not met';
const STORED_ISSUE_KIND = /^[A-Z][A-Za-z]+$/u;
/**
 * The field path and the KIND of each failure, never a value: the ledger holds amounts, e-mails and parties. Messages
 * come from the issue's kind and a fixed text; one the formatter composes itself becomes "invalid".
 */
const formatStoredIssues = SchemaIssue.makeFormatterStandardSchemaV1({
  checkHook: () => STORED_RULE_NOT_MET,
  leafHook: (issue) => issue._tag,
});
const storedReason = (message: string) =>
  message === STORED_RULE_NOT_MET || STORED_ISSUE_KIND.test(message) ? message : 'invalid';

/**
 * A company's stored ledger that does not decode on a read: the read stays unavailable (the decoder is never relaxed),
 * and one WARN names the module, tenant, company, document, field path and reason, at most once a minute per company,
 * with how many failures that line stands for. No value of the ledger is logged.
 */
const warnUndecodableState = Effect.fn('Finance.warnUndecodableState')(function* warnUndecodableState(
  scope: Pick<OperationalScope, 'legalEntityId' | 'tenantId'>,
  error: Schema.SchemaError,
) {
  const now = yield* Clock.currentTimeMillis;
  const key = `${scope.tenantId}|${scope.legalEntityId ?? ''}`;
  const failures = yield* Ref.modify(storedDecodeWarnings, (warnings) => {
    const last = warnings.get(key);
    const quiet = last !== undefined && now - last.at < STORED_DECODE_WARNING_INTERVAL_MS;
    const next = new Map([
      ...warnings,
      [key, quiet ? { at: last.at, unreported: last.unreported + 1 } : { at: now, unreported: 0 }] as const,
    ]);
    return [quiet ? 0 : 1 + (last?.unreported ?? 0), next] as const;
  });
  if (failures === 0) {
    return;
  }
  yield* Effect.logWarning("A company's stored finance ledger does not decode; the read answers unavailable").pipe(
    Effect.annotateLogs({
      company: scope.legalEntityId ?? null,
      document: 'finance_billing.read_records',
      failures,
      issues: formatStoredIssues(error.issue).issues.map((issue) => ({
        path: (issue.path ?? []).map(pathSegment).join('.'),
        reason: storedReason(issue.message),
      })),
      module: financeModuleKey,
      tenant: scope.tenantId,
    }),
  );
});

/**
 * Missing owner state is an empty company; only an Action save materializes the first revision. `scope` names the
 * company in the WARN a read writes when the stored ledger does not decode.
 */
export const decodeFinanceState = Effect.fn('Finance.decodeState')(function* decodeFinanceState(
  row: RecordsSnapshot | undefined,
  scope?: Pick<OperationalScope, 'legalEntityId' | 'tenantId'>,
) {
  if (row === undefined) {
    return {
      revision: 0,
      state: {
        financialPlanEntries: [],
        invoices: [],
      } satisfies FinanceState,
    };
  }
  const state = yield* Schema.decodeUnknownEffect(FinanceStateSchema)(row.state).pipe(
    Effect.tapError((error) => (scope === undefined ? Effect.void : warnUndecodableState(scope, error))),
    Effect.mapError(unavailable),
  );
  return { revision: row.revision, state };
});

export const readRecords = (transaction: ScopedRoutineInvoker, selection: RecordSelection = {}) =>
  transaction
    .invoke(readRecordsRoutine, [selection.sections ?? null, selection.invoiceId ?? null, selection.documentId ?? null])
    .pipe(
      Effect.mapError(unavailable),
      Effect.map(([row]) => row),
    );

export const commitRecords = Effect.fn('Finance.commitRecords')(function* commitRecords(
  transaction: ScopedRoutineInvoker,
  before: { readonly revision: number; readonly state: FinanceState },
  after: FinanceState,
) {
  const changes = yield* recordChanges(before.state, after).pipe(Effect.mapError(unavailable));
  const [saved] = yield* transaction
    .invoke(commitRecordsRoutine, [before.revision, changes])
    .pipe(Effect.mapError(unavailable));
  if (saved === undefined) {
    return yield* conflict('stale_revision');
  }
  return saved.revision;
});

export interface StoredDocument {
  readonly contentBase64: string;
  readonly documentId: string;
  readonly mimeType: string;
}

export const persistenceService = (transaction: Transaction, scope: OperationalScope) => {
  const { legalEntityId } = scope;
  if (
    legalEntityId === undefined ||
    transaction.scope.tenantId !== scope.tenantId ||
    transaction.scope.legalEntityId !== legalEntityId
  ) {
    return Effect.fail(
      new OperationContextUnavailable({
        code: 'operation_context_unavailable',
        reason: 'A scoped Legal Entity transaction is required',
      }),
    );
  }
  const documents = {
    loadDocument: (documentId: string) =>
      transaction
        .select()
        .from(financeDocumentContents)
        .where(
          and(
            eq(financeDocumentContents.tenantId, scope.tenantId),
            eq(financeDocumentContents.legalEntityId, legalEntityId),
            eq(financeDocumentContents.documentId, documentId),
          ),
        )
        .limit(1)
        .pipe(
          Effect.mapError(unavailable),
          Effect.map(([row]): StoredDocument | undefined => row),
        ),
    writeDocument: (document: StoredDocument) =>
      transaction
        .insert(financeDocumentContents)
        .values({ ...document, legalEntityId, tenantId: scope.tenantId })
        .onConflictDoNothing()
        .pipe(Effect.mapError(unavailable), Effect.asVoid),
  };
  return Effect.succeed({
    ...documents,
    currentRevision: () =>
      transaction
        .select({ revision: ledgerRevisions.revision })
        .from(ledgerRevisions)
        .where(and(eq(ledgerRevisions.tenantId, scope.tenantId), eq(ledgerRevisions.legalEntityId, legalEntityId)))
        .pipe(
          Effect.mapError(unavailable),
          Effect.map(([row]) => row?.revision ?? 0),
        ),
    load: (selection?: RecordSelection) =>
      readRecords(transaction, selection).pipe(Effect.flatMap((row) => decodeFinanceState(row, scope))),
    save: (state: FinanceState, before: { readonly revision: number; readonly state: FinanceState }) =>
      commitRecords(transaction, before, state),
    snapshot: (selection?: RecordSelection) => readRecords(transaction, selection),
  });
};

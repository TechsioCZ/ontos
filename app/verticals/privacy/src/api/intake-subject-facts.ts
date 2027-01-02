import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { ReadHandlerUnavailable } from '@app/core-runtime';
import type { SourceProcessingEligibilityRequest } from '@app/privacy-contracts/source-processing-eligibility';
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { Effect, Schema } from 'effect';

import { AntiResurrectionProtectionSchema } from '../../shared/domain/anti-resurrection.ts';
import type { AntiResurrectionProtection } from '../../shared/domain/anti-resurrection.ts';
import { PrivacySubjectRecordSchema, privacySourceSubjectIdentityKey } from '../../shared/domain/privacy-subject.ts';
import type { PrivacySubjectRecord } from '../../shared/domain/privacy-subject.ts';
import { antiResurrectionProtections, privacySubjects } from '../database/schema.ts';

type SourceTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

/** Structurally the subject part of SourceProcessingEligibilityServices, whose module imports this one. */
export interface IntakeSubjectFacts {
  readonly byId: (id: string) => PrivacySubjectRecord | undefined;
  readonly protections: (
    subjectRef: string,
    request: SourceProcessingEligibilityRequest,
  ) => Effect.Effect<
    { readonly items: readonly AntiResurrectionProtection[]; readonly sourceSubjectRefs: readonly string[] },
    ReadHandlerUnavailable
  >;
  readonly recordsFor: (sourceSubjectId: string) => readonly PrivacySubjectRecord[];
}

const unavailable = (cause?: unknown) => {
  const error = new ReadHandlerUnavailable({
    code: 'read_handler_unavailable',
    reason: 'Current source processing authority is unavailable',
  });
  if (cause !== undefined) {
    Object.defineProperty(error, 'cause', { configurable: true, value: cause });
  }
  return error;
};

const dataSubjectKind = 'DATA_SUBJECT';
const sourceAssertedKind = 'SOURCE_ASSERTED';
/** The exact expression of privacy_subjects_reconciled_source_idx. */
const linkedSourceId = sql<
  string | null
>`${privacySubjects.subjectRecord}->'subject'->'sourceAdmission'->'sourceSubjectRef'->>'resourceId'`;

/** The source of a targetless personal use of a CUSTOMER record, or of a record that describes one. */
const personalIntakeSource = (request: SourceProcessingEligibilityRequest) =>
  request.target === null &&
  request.partySourceReference === undefined &&
  request.organizationBusinessUse === undefined &&
  request.nativeOrganizationFacts === undefined &&
  (request.describedSubjectSource ?? request.source)?.recordType === 'CUSTOMER'
    ? request.source
    : null;

const readSubjectRows = (transaction: SourceTransaction, scope: OperationalScope, matches: Parameters<typeof or>) =>
  transaction
    .select({
      kind: privacySubjects.subjectKind,
      linkedSourceId,
      record: privacySubjects.subjectRecord,
      sourceKey: privacySubjects.sourceIdentityKey,
      subjectId: privacySubjects.privacySubjectId,
    })
    .from(privacySubjects)
    .where(
      and(
        eq(privacySubjects.tenantId, scope.tenantId),
        eq(privacySubjects.legalEntityId, scope.legalEntityId ?? ''),
        or(...matches),
      ),
    )
    .pipe(Effect.mapError(unavailable));
type SubjectRow = Effect.Success<ReturnType<typeof readSubjectRows>>[number];

const linkedTo = (sourceIds: readonly string[]) =>
  and(eq(privacySubjects.subjectKind, dataSubjectKind), inArray(linkedSourceId, [...sourceIds]));

/** At most two reads: the named subjects with their links and locators, then the sources only those rows reveal. */
const readSubjectClosure = Effect.fn('Privacy.readIntakeSubjectClosure')(function* readClosure(
  transaction: SourceTransaction,
  scope: OperationalScope,
  subjectIds: ReadonlySet<string>,
  sourceKeys: ReadonlySet<string>,
) {
  const named = yield* readSubjectRows(transaction, scope, [
    inArray(privacySubjects.privacySubjectId, [...subjectIds]),
    linkedTo([...subjectIds]),
    inArray(privacySubjects.sourceIdentityKey, [...sourceKeys]),
  ]);
  const revealed = new Set<string>();
  for (const row of named) {
    const sourceId = row.kind === dataSubjectKind ? row.linkedSourceId : row.subjectId;
    if (sourceId !== null && !subjectIds.has(sourceId)) {
      revealed.add(sourceId);
    }
  }
  const further =
    revealed.size === 0
      ? []
      : yield* readSubjectRows(transaction, scope, [
          inArray(privacySubjects.privacySubjectId, [...revealed]),
          linkedTo([...revealed]),
        ]);
  return new Map([...named, ...further].map((row) => [row.subjectId, row] as const));
});

const readProtectionRows = Effect.fn('Privacy.readIntakeProtectionRows')(function* readRows(
  transaction: SourceTransaction,
  scope: OperationalScope,
  subjectIds: readonly string[],
) {
  const bySubject = new Map<string, unknown[]>();
  if (subjectIds.length === 0) {
    return bySubject;
  }
  const rows = yield* transaction
    .select({
      record: antiResurrectionProtections.protectionRecord,
      subjectRef: antiResurrectionProtections.subjectRef,
    })
    .from(antiResurrectionProtections)
    .where(
      and(
        eq(antiResurrectionProtections.tenantId, scope.tenantId),
        eq(antiResurrectionProtections.legalEntityId, scope.legalEntityId ?? ''),
        inArray(antiResurrectionProtections.subjectRef, [...subjectIds]),
      ),
    )
    .pipe(Effect.mapError(unavailable));
  for (const { record, subjectRef } of rows) {
    const own = bySubject.get(subjectRef);
    if (own === undefined) {
      bySubject.set(subjectRef, [record]);
    } else {
      own.push(record);
    }
  }
  return bySubject;
});

const decodeSubject = Effect.fn('Privacy.decodeIntakeSubject')(function* decode(
  row: SubjectRow,
  scope: OperationalScope,
) {
  const record = yield* Schema.decodeUnknownEffect(PrivacySubjectRecordSchema)(row.record).pipe(
    Effect.mapError(unavailable),
  );
  return record.subjectRef.resourceId === row.subjectId && record.subjectRef.tenantId === scope.tenantId
    ? record
    : yield* unavailable();
});

/** A linked Data Subject counts only when its own record proves the link within this tenant. */
const provenLinkedSubjectId = Effect.fn('Privacy.provenIntakeLinkedSubjectId')(function* prove(
  row: SubjectRow,
  sourceId: string,
  scope: OperationalScope,
) {
  const { subject } = yield* decodeSubject(row, scope);
  if (
    subject.kind !== dataSubjectKind ||
    subject.sourceAdmission === undefined ||
    subject.sourceAdmission.sourceSubjectRef.tenantId !== scope.tenantId ||
    subject.sourceAdmission.sourceSubjectRef.resourceId !== sourceId
  ) {
    return yield* unavailable();
  }
  return row.subjectId;
});

/**
 * Loads the subject facts of a set of targetless personal customer uses in at most three reads, whatever the size of
 * the set. `subjectIds` are the source subjects their admissions resolved to. Facts are shared, decisions are not:
 * every lookup answers from the rows of its own subject and its own source locator. A use outside this shape, or a
 * subject or locator that was not loaded, is never answered from partial facts.
 */
export const loadIntakeSubjectFacts = Effect.fn('Privacy.loadIntakeSubjectFacts')(function* loadFacts(
  transaction: SourceTransaction,
  scope: OperationalScope,
  requests: readonly SourceProcessingEligibilityRequest[],
  subjectIds: readonly string[],
): Effect.fn.Return<IntakeSubjectFacts, ReadHandlerUnavailable> {
  const sourceKeys = new Set<string>();
  for (const request of requests) {
    const source = personalIntakeSource(request);
    if (source === null) {
      return yield* unavailable();
    }
    sourceKeys.add(privacySourceSubjectIdentityKey(source));
  }
  const named = new Set(subjectIds);
  // Without an admitted subject no use reaches its subject facts.
  const rows: ReadonlyMap<string, SubjectRow> =
    named.size === 0 ? new Map() : yield* readSubjectClosure(transaction, scope, named, sourceKeys);
  const protectionRows = yield* readProtectionRows(transaction, scope, [...rows.keys()]);

  const sourceByKey = new Map<string, string>();
  const linkedBySource = new Map<string, SubjectRow[]>();
  const records = new Map<string, PrivacySubjectRecord>();
  const recordsBySource = new Map<string, PrivacySubjectRecord[]>([...named].map((id) => [id, []]));
  yield* Effect.forEach(
    rows.values(),
    Effect.fnUntraced(function* collect(row) {
      if (row.kind === sourceAssertedKind && row.sourceKey !== null) {
        sourceByKey.set(row.sourceKey, row.subjectId);
      }
      const linkedId = row.kind === dataSubjectKind ? row.linkedSourceId : null;
      if (linkedId !== null) {
        linkedBySource.set(linkedId, [...(linkedBySource.get(linkedId) ?? []), row]);
      }
      const owners = new Set([row.subjectId, linkedId].filter((id) => id !== null && named.has(id)));
      if (owners.size > 0) {
        const record = yield* decodeSubject(row, scope);
        records.set(row.subjectId, record);
        for (const owner of owners) {
          if (owner !== null) {
            recordsBySource.get(owner)?.push(record);
          }
        }
      }
    }),
    { concurrency: 1, discard: true },
  );

  /** The original source and the incoming locator both anchor the lookup, so an alias never hides a protection. */
  const sourceAnchors = Effect.fn('Privacy.intakeSourceAnchors')(function* anchorsOf(
    { subject, subjectRef }: PrivacySubjectRecord,
    sourceKey: string,
  ) {
    const anchors = new Set<string>();
    if (subject.kind === sourceAssertedKind) {
      anchors.add(subjectRef.resourceId);
    }
    if (subject.kind === dataSubjectKind && subject.sourceAdmission !== undefined) {
      const original = subject.sourceAdmission.sourceSubjectRef;
      if (original.tenantId !== scope.tenantId || rows.get(original.resourceId)?.kind !== sourceAssertedKind) {
        return yield* unavailable();
      }
      anchors.add(original.resourceId);
    }
    const located = sourceByKey.get(sourceKey);
    if (located !== undefined) {
      anchors.add(located);
    }
    return [...anchors];
  });

  return {
    byId: (id) => records.get(id),
    protections: Effect.fn('Privacy.intakeSubjectProtections')(function* protectionsOf(subjectRef, request) {
      const bound = records.get(subjectRef);
      const source = personalIntakeSource(request);
      const sourceKey = source === null ? undefined : privacySourceSubjectIdentityKey(source);
      if (bound === undefined || sourceKey === undefined || !sourceKeys.has(sourceKey)) {
        return yield* unavailable();
      }
      const anchors = yield* sourceAnchors(bound, sourceKey);
      const linked = yield* Effect.forEach(
        anchors.flatMap((sourceId) => (linkedBySource.get(sourceId) ?? []).map((row) => ({ row, sourceId }))),
        ({ row, sourceId }) => provenLinkedSubjectId(row, sourceId, scope),
        { concurrency: 1 },
      );
      const sourceSubjectRefs = [...new Set([...anchors, ...linked])];
      const items = yield* Schema.decodeUnknownEffect(Schema.Array(AntiResurrectionProtectionSchema))(
        [...new Set([subjectRef, ...sourceSubjectRefs])].flatMap((id) => protectionRows.get(id) ?? []),
      ).pipe(Effect.mapError(unavailable));
      return { items, sourceSubjectRefs };
    }),
    recordsFor: (sourceSubjectId) => recordsBySource.get(sourceSubjectId) ?? [],
  };
});

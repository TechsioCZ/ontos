import { PrivacySourceRecordIdentitySchema } from '@app/privacy-contracts/domain/privacy-subject';
import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { OperationContextUnavailable } from '@app/core-runtime';
import {
  readVerifiedGatewayActor,
  readVerifiedGatewayRouteScope,
  readVerifiedOriginalAdmissionCustody,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import {
  readScopedPreparedSourceExecutionFence,
  readScopedSourceExecutionFence,
} from '@app/core-runtime/access/enforcement';
import { and, eq, inArray, isNull, lt } from 'drizzle-orm';
import { Array as EffectArray, DateTime, Effect, Option, Schema } from 'effect';

import {
  SourceProcessingAuthorizationSchema,
  sourceIsOnRoute,
  sourceProcessingIdentityKey,
} from '../../shared/domain/privacy-source-processing-authorization.ts';
import type { SourceProcessingAuthorization } from '../../shared/domain/privacy-source-processing-authorization.ts';
import { PrivacySubjectRecordSchema } from '../../shared/domain/privacy-subject.ts';
import { sourceChildBindingCommitment } from '../services/source-child-binding-commitment.ts';

import { privacySubjects, sourceProcessingAdmissions, sourceProcessingAuthorizations } from '../database/schema.ts';
import {
  PrivacyOperationPersistenceError,
  privacyOperationPersistenceFailureCode,
} from './privacy-operation-persistence-error.ts';
import {
  SourceProcessingAuthorizationRepository,
  SourceProcessingAdmissionRowSchema,
} from './source-processing-authorization-repository.ts';
import type {
  SourceProcessingAdmissionRole,
  SourceProcessingAdmissionRow,
  SourceProcessingAuthorizationRepositoryService,
} from './source-processing-authorization-repository.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

const failure = (code: PrivacyOperationPersistenceError['code'], reason: string, cause?: unknown) => {
  const error = new PrivacyOperationPersistenceError({ code, reason });
  return cause === undefined ? error : Object.defineProperty(error, 'cause', { configurable: true, value: cause });
};
const persistenceFailure = (reason: string) => (cause: unknown) =>
  failure(privacyOperationPersistenceFailureCode(cause), reason, cause);
const conflict = (reason: string) => failure('privacy_operation_conflict', reason);
const iso = (value: Date) => DateTime.formatIso(DateTime.fromDateUnsafe(value));
const date = (value: string) => DateTime.toDateUtc(DateTime.makeUnsafe(value));
const decodeAuthorization = Schema.decodeUnknownEffect(SourceProcessingAuthorizationSchema);
const authorizationDecodeFailure = persistenceFailure('Stored Source Processing Authorization could not be decoded');
interface AdmissionPeriod {
  readonly firstAdmittedAt: Date;
  readonly lastAdmittedAt: Date;
}
const admissionPeriod = (rows: readonly AdmissionPeriod[], initial: AdmissionPeriod) => {
  const period = { ...initial };
  for (const row of rows) {
    if (row.firstAdmittedAt < period.firstAdmittedAt) {
      period.firstAdmittedAt = row.firstAdmittedAt;
    }
    if (row.lastAdmittedAt > period.lastAdmittedAt) {
      period.lastAdmittedAt = row.lastAdmittedAt;
    }
  }
  return period;
};
const decodeAdmissionRow = (row: {
  readonly firstAdmittedAt: Date;
  readonly lastAdmittedAt: Date;
  readonly privacySubjectId: string;
  readonly role: string;
}) =>
  Schema.decodeUnknownEffect(SourceProcessingAdmissionRowSchema)({
    firstAdmittedAt: iso(row.firstAdmittedAt),
    lastAdmittedAt: iso(row.lastAdmittedAt),
    role: row.role,
    subjectId: row.privacySubjectId,
  }).pipe(Effect.mapError(persistenceFailure('Stored source admission is invalid')));
const encodeAuthorization = (authorization: SourceProcessingAuthorization) =>
  Schema.encodeEffect(SourceProcessingAuthorizationSchema)(authorization).pipe(
    Effect.mapError(persistenceFailure('Source Processing Authorization could not be encoded')),
  );

type AdmissionInput = Parameters<SourceProcessingAuthorizationRepositoryService['admit']>[0];
/** One item of an admission with the entry its answer is about: the subject's own source, or the one membership. */
const keyedAdmissionItem = Effect.fn('SourceProcessingAuthorizationRepository.keyedItem')(function* keyedItem({
  membershipRoot,
  sources,
  subjectId,
}: AdmissionInput['items'][number]) {
  const entries = sources.map(({ role, source }) => ({
    key: sourceProcessingIdentityKey(source),
    role,
    source,
    subjectId,
  }));
  const roots = entries.filter(({ role }) => role === 'SUBJECT');
  if (membershipRoot === undefined) {
    const [subject] = roots;
    return roots.length === 1 && subject !== undefined
      ? { entries, subject }
      : yield* conflict('An admission requires exactly one subject source');
  }
  const [membership] = entries;
  return entries.length === 1 &&
    membership?.role === 'CHILD' &&
    membership.source.recordType === 'CUSTOMER_GROUP_MEMBERSHIP'
    ? { entries, subject: membership }
    : yield* conflict('A membership must describe just one existing customer');
});

const makeRepository = (
  transaction: ScopedTransaction,
  scope: Readonly<{
    legalEntityId: string;
    preparationPrincipalId: string | undefined;
    principalId: string | undefined;
    tenantId: string;
  }>,
): SourceProcessingAuthorizationRepositoryService => {
  const inScope = [
    eq(sourceProcessingAuthorizations.tenantId, scope.tenantId),
    eq(sourceProcessingAuthorizations.legalEntityId, scope.legalEntityId),
  ];
  const admissionScope = [
    eq(sourceProcessingAdmissions.tenantId, scope.tenantId),
    eq(sourceProcessingAdmissions.legalEntityId, scope.legalEntityId),
  ];
  const belongsToScope = (authorization: SourceProcessingAuthorization) =>
    authorization.authorizationRef.tenantId === scope.tenantId && authorization.legalEntityId === scope.legalEntityId;
  const get: SourceProcessingAuthorizationRepositoryService['get'] = Effect.fn(
    'SourceProcessingAuthorizationRepository.get',
  )(function* get(authorizationId) {
    const [row] = yield* transaction
      .select({ record: sourceProcessingAuthorizations.authorizationRecord })
      .from(sourceProcessingAuthorizations)
      .where(and(...inScope, eq(sourceProcessingAuthorizations.authorizationId, authorizationId)))
      .limit(1)
      .pipe(Effect.mapError(persistenceFailure('Source Processing Authorization could not be loaded')));
    if (row === undefined) {
      return Option.none();
    }
    const authorization = yield* decodeAuthorization(row.record).pipe(Effect.mapError(authorizationDecodeFailure));
    return belongsToScope(authorization) ? Option.some(authorization) : yield* conflict('Authorization scope mismatch');
  });

  const forRoute = (activeOnly: boolean): SourceProcessingAuthorizationRepositoryService['activeForRoute'] =>
    Effect.fn('SourceProcessingAuthorizationRepository.forRoute')(function* findRoute(route, lock) {
      const query = transaction
        .select({ record: sourceProcessingAuthorizations.authorizationRecord })
        .from(sourceProcessingAuthorizations)
        .where(
          and(
            ...inScope,
            activeOnly ? eq(sourceProcessingAuthorizations.lifecycle, 'ACTIVE') : undefined,
            eq(sourceProcessingAuthorizations.sourceIssuer, route.issuer),
            eq(sourceProcessingAuthorizations.sourceNamespace, route.namespace),
            eq(sourceProcessingAuthorizations.sourceRouteRef, route.routeRef),
          ),
        );
      const rows = yield* (lock === 'admission' ? query.for('update') : query).pipe(
        Effect.mapError(persistenceFailure('Source Processing Authorizations could not be loaded')),
      );
      const authorizations = yield* Effect.forEach(
        rows,
        ({ record }) => decodeAuthorization(record).pipe(Effect.mapError(authorizationDecodeFailure)),
        { concurrency: 1 },
      );
      return authorizations.filter(belongsToScope);
    });

  const admissionRows = (keys: readonly string[]) =>
    transaction
      .select({
        authorizationId: sourceProcessingAdmissions.authorizationId,
        firstAdmittedAt: sourceProcessingAdmissions.firstAdmittedAt,
        invocation: sourceProcessingAdmissions.symmyInvocationId,
        key: sourceProcessingAdmissions.sourceIdentityKey,
        lastAdmittedAt: sourceProcessingAdmissions.lastAdmittedAt,
        preparation: sourceProcessingAdmissions.symmyPreparationId,
        principal: sourceProcessingAdmissions.symmyPrincipalId,
        privacyInvocationId: sourceProcessingAdmissions.lastActionInvocationId,
        privacySubjectId: sourceProcessingAdmissions.privacySubjectId,
        role: sourceProcessingAdmissions.role,
      })
      .from(sourceProcessingAdmissions)
      .where(and(...admissionScope, inArray(sourceProcessingAdmissions.sourceIdentityKey, keys)))
      .pipe(Effect.mapError(persistenceFailure('Source admissions could not be resolved')));
  type AdmissionRow = Effect.Success<ReturnType<typeof admissionRows>>[number];
  /** A child row counts only once the native admission it was prepared for has committed with its exact receipt. */
  const isEffective = (row: AdmissionRow) => {
    if (row.role === 'SUBJECT') {
      return Effect.succeed(row.invocation === null && row.preparation === null && row.principal === null);
    }
    if (row.role !== 'CHILD' || row.invocation === null || row.preparation === null || row.principal === null) {
      return Effect.fail(conflict('A child source cannot be resolved without its original receipt'));
    }
    const commitment = sourceChildBindingCommitment(
      row.authorizationId,
      row.privacyInvocationId,
      row.key,
      row.privacySubjectId,
    );
    return readScopedPreparedSourceExecutionFence(transaction, row.invocation, row.preparation, commitment).pipe(
      Effect.map(
        Option.exists(
          (fence) =>
            fence.actionKey === 'integration.symmy.admit-symmy-job' &&
            fence.originalPrincipalId === row.principal &&
            Option.getOrUndefined(fence.legalEntityId) === scope.legalEntityId,
        ),
      ),
      Effect.mapError(persistenceFailure('Committed source preparation could not be verified')),
    );
  };
  const effectiveOf = (rows: readonly AdmissionRow[]) => Effect.filter(rows, isEffective, { concurrency: 1 });
  const subjectIdsOf: SourceProcessingAuthorizationRepositoryService['sourceSubjectIds'] = Effect.fn(
    'SourceProcessingAuthorizationRepository.sourceSubjectIds',
  )(function* sourceSubjectIds(sources) {
    if (sources.length === 0) {
      return new Map();
    }
    const rows = yield* transaction
      .select({ id: privacySubjects.privacySubjectId, key: privacySubjects.sourceIdentityKey })
      .from(privacySubjects)
      .where(
        and(
          eq(privacySubjects.tenantId, scope.tenantId),
          eq(privacySubjects.legalEntityId, scope.legalEntityId),
          inArray(privacySubjects.sourceIdentityKey, sources.map(sourceProcessingIdentityKey)),
        ),
      )
      .pipe(Effect.mapError(persistenceFailure('Source subjects could not be resolved')));
    return new Map(rows.flatMap(({ id, key }) => (key === null ? [] : [[key, id] as const])));
  });
  const admissionsOf: SourceProcessingAuthorizationRepositoryService['admissions'] = Effect.fn(
    'SourceProcessingAuthorizationRepository.admissions',
  )(function* admissions(sources) {
    const effective = yield* effectiveOf(yield* admissionRows(sources.map(sourceProcessingIdentityKey)));
    const resolved = yield* Effect.forEach(
      Object.entries(EffectArray.groupBy(effective, ({ key }) => key)),
      ([key, rows]) => {
        const [first] = rows;
        return rows.some((row) => row.role !== first.role || row.privacySubjectId !== first.privacySubjectId)
          ? Effect.fail(conflict('Effective source admissions disagree'))
          : decodeAdmissionRow({ ...first, ...admissionPeriod(rows, first) }).pipe(
              Effect.map((admission) => [key, admission] as const),
            );
      },
      { concurrency: 1 },
    );
    return new Map(resolved);
  });
  const requirePreparing = Effect.fn('SourceProcessingAuthorizationRepository.requirePreparing')(
    function* requirePreparing(input: AdmissionInput) {
      if (
        input.items.some(
          ({ sources }) => sources.some(({ role }) => role === 'CHILD') !== (input.preparation !== undefined),
        )
      ) {
        return yield* conflict('Child admissions require a native preparation');
      }
      if (input.preparation !== undefined) {
        // A completed job cannot acquire another binding retroactively, even if its preparation id is known.
        const accepted = yield* readScopedSourceExecutionFence(transaction, input.preparation.invocationId).pipe(
          Effect.mapError(persistenceFailure('Source admission could not be verified')),
        );
        if (scope.principalId === undefined || Option.isSome(accepted)) {
          return yield* conflict('The source admission is no longer preparing');
        }
      }
      return yield* Effect.void;
    },
  );
  return SourceProcessingAuthorizationRepository.of({
    activeForRoute: forRoute(true),
    admission: (source) =>
      admissionsOf([source]).pipe(
        Effect.map((admissions) => Option.fromUndefinedOr(admissions.get(sourceProcessingIdentityKey(source)))),
      ),
    admissions: admissionsOf,
    admit: Effect.fn('SourceProcessingAuthorizationRepository.admit')(function* admit(input) {
      yield* requirePreparing(input);
      const items = yield* Effect.forEach(input.items, keyedAdmissionItem, { concurrency: 1 });
      const entries = items.flatMap(({ entries: keyed }) => keyed);
      const byKey = new Map(entries.map((entry) => [entry.key, entry]));
      const [first] = entries;
      if (first === undefined || byKey.size !== entries.length) {
        return yield* conflict('An admission names each source record once');
      }
      const roots = yield* subjectIdsOf(input.items.flatMap(({ membershipRoot }) => membershipRoot ?? []));
      if (
        input.items.some(
          ({ membershipRoot, subjectId }) =>
            membershipRoot !== undefined && roots.get(sourceProcessingIdentityKey(membershipRoot)) !== subjectId,
        )
      ) {
        return yield* conflict('Membership subject does not match its Profile');
      }
      const [current] = yield* forRoute(true)(first.source, 'admission');
      if (
        current?.authorizationRef.resourceId !== input.authorizationId ||
        entries.some(({ source }) => !sourceIsOnRoute(current.source, source))
      ) {
        return yield* conflict('The source authorization is no longer active for these sources');
      }
      const [rows, aliases] = yield* Effect.all(
        [
          admissionRows([...byKey.keys()]),
          subjectIdsOf(entries.flatMap(({ role, source }) => (role === 'CHILD' ? [source] : []))),
        ],
        { concurrency: 1 },
      );
      if (aliases.size > 0) {
        return yield* conflict('A child source record is already a Privacy subject of its own');
      }
      // Only a row of another subject or role can refuse the admission, so only such a child row needs its proof.
      const disagreeing = yield* effectiveOf(
        rows.filter((row) => {
          const entry = byKey.get(row.key);
          return entry?.subjectId !== row.privacySubjectId || entry.role !== row.role;
        }),
      );
      if (disagreeing.length > 0) {
        return yield* conflict('A source record is already admitted for a different subject or role');
      }
      const observed = date(input.admittedAt);
      const known = new Set(rows.flatMap(({ key, role }) => (role === 'SUBJECT' ? [key] : [])));
      if (known.size > 0) {
        yield* transaction
          .update(sourceProcessingAdmissions)
          .set({ lastActionInvocationId: input.actionInvocationId, lastAdmittedAt: observed })
          .where(
            and(
              ...admissionScope,
              isNull(sourceProcessingAdmissions.symmyInvocationId),
              lt(sourceProcessingAdmissions.lastAdmittedAt, observed),
              inArray(sourceProcessingAdmissions.sourceIdentityKey, [...known]),
            ),
          )
          .pipe(Effect.mapError(persistenceFailure('Source admissions could not be refreshed')));
      }
      const added = yield* Effect.forEach(
        entries.filter(({ key }) => !known.has(key)),
        (entry) =>
          Schema.encodeEffect(PrivacySourceRecordIdentitySchema)(entry.source).pipe(
            Effect.mapError(persistenceFailure('Source record could not be encoded')),
            Effect.map((sourceRecord) => ({
              authorizationId: input.authorizationId,
              firstAdmittedAt: observed,
              lastActionInvocationId: input.actionInvocationId,
              lastAdmittedAt: observed,
              legalEntityId: scope.legalEntityId,
              privacySubjectId: entry.subjectId,
              role: entry.role satisfies SourceProcessingAdmissionRole,
              sourceIdentityKey: entry.key,
              sourceRecord,
              symmyInvocationId: entry.role === 'CHILD' ? (input.preparation?.invocationId ?? null) : null,
              symmyPreparationId: entry.role === 'CHILD' ? (input.preparation?.preparationId ?? null) : null,
              symmyPrincipalId: entry.role === 'CHILD' ? (scope.principalId ?? null) : null,
              tenantId: scope.tenantId,
            })),
          ),
        { concurrency: 1 },
      );
      if (added.length > 0) {
        yield* transaction
          .insert(sourceProcessingAdmissions)
          .values(added)
          .pipe(Effect.mapError(persistenceFailure('Source admissions could not be recorded')));
      }
      // A subject's own rows are effective as they are; a membership's earlier rows count only with their proof.
      const answered = new Set(items.map(({ subject }) => subject.key));
      const prior = yield* effectiveOf(rows.filter(({ key }) => answered.has(key)));
      return items.map(({ subject }) => {
        const earlier = prior.filter(({ key }) => key === subject.key);
        const period = admissionPeriod(earlier, {
          firstAdmittedAt: earlier[0]?.firstAdmittedAt ?? observed,
          lastAdmittedAt: observed,
        });
        return {
          firstAdmittedAt: iso(period.firstAdmittedAt),
          lastAdmittedAt: iso(period.lastAdmittedAt),
          role: subject.role,
          subjectId: subject.subjectId,
        } satisfies SourceProcessingAdmissionRow;
      });
    }),
    create: Effect.fn('SourceProcessingAuthorizationRepository.create')(
      function* create(authorization, actionInvocationId) {
        if (!belongsToScope(authorization) || authorization.lifecycle !== 'ACTIVE' || authorization.revision !== 1) {
          return yield* conflict('A new Source Processing Authorization starts ACTIVE at revision 1 in its scope');
        }
        yield* transaction
          .insert(sourceProcessingAuthorizations)
          .values({
            authorizationId: authorization.authorizationRef.resourceId,
            authorizationRecord: yield* encodeAuthorization(authorization),
            createdAt: date(authorization.createdAt),
            createdByActionInvocationId: actionInvocationId,
            legalEntityId: scope.legalEntityId,
            lifecycle: authorization.lifecycle,
            revision: authorization.revision,
            sourceIssuer: authorization.source.issuer,
            sourceNamespace: authorization.source.namespace,
            sourceRouteRef: authorization.source.routeRef,
            tenantId: scope.tenantId,
          })
          .pipe(Effect.mapError(persistenceFailure('Source Processing Authorization could not be recorded')));
        return authorization;
      },
    ),
    createSourceSubjects: Effect.fn('SourceProcessingAuthorizationRepository.createSourceSubjects')(
      function* createSourceSubjects(subjects) {
        const values = yield* Effect.forEach(
          subjects,
          Effect.fnUntraced(function* subjectRow(record) {
            if (record.subject.kind !== 'SOURCE_ASSERTED' || record.subjectRef.tenantId !== scope.tenantId) {
              return yield* conflict('A source route admits only subjects its own source records assert');
            }
            return {
              createdAt: date(record.createdAt),
              legalEntityId: scope.legalEntityId,
              privacySubjectId: record.subjectRef.resourceId,
              sourceIdentityKey: sourceProcessingIdentityKey(record.subject.source),
              subjectKind: record.subject.kind,
              subjectRecord: yield* Schema.encodeEffect(PrivacySubjectRecordSchema)(record).pipe(
                Effect.mapError(persistenceFailure('Source subject could not be encoded')),
              ),
              tenantId: scope.tenantId,
              updatedAt: date(record.updatedAt),
            };
          }),
          { concurrency: 1 },
        );
        // The source identity is unique per company, so a record another writer bound first refuses the whole set.
        if (values.length > 0) {
          yield* transaction
            .insert(privacySubjects)
            .values(values)
            .pipe(Effect.mapError(persistenceFailure('Source subjects could not be created')));
        }
        return yield* Effect.void;
      },
    ),
    end: Effect.fn('SourceProcessingAuthorizationRepository.end')(
      function* end(ended, expectedRevision, actionInvocationId) {
        if (!belongsToScope(ended) || ended.lifecycle !== 'ENDED' || ended.endedAt === null) {
          return yield* conflict('An ended Source Processing Authorization records its end in its scope');
        }
        const updated = yield* transaction
          .update(sourceProcessingAuthorizations)
          .set({
            authorizationRecord: yield* encodeAuthorization(ended),
            endedAt: date(ended.endedAt),
            endedByActionInvocationId: actionInvocationId,
            lifecycle: ended.lifecycle,
            revision: ended.revision,
          })
          .where(
            and(
              ...inScope,
              eq(sourceProcessingAuthorizations.authorizationId, ended.authorizationRef.resourceId),
              eq(sourceProcessingAuthorizations.lifecycle, 'ACTIVE'),
              eq(sourceProcessingAuthorizations.revision, expectedRevision),
            ),
          )
          .returning({ authorizationId: sourceProcessingAuthorizations.authorizationId })
          .pipe(Effect.mapError(persistenceFailure('Source Processing Authorization could not be ended')));
        return updated.length === 1 ? ended : yield* conflict('The authorization changed or already ended');
      },
    ),
    get,
    historyForRoute: forRoute(false),
    preparedSubject: Effect.fn('SourceProcessingAuthorizationRepository.preparedSubject')(
      function* preparedSubject(source, preparation) {
        if (scope.preparationPrincipalId === undefined) {
          return Option.none();
        }
        const key = sourceProcessingIdentityKey(source);
        const [row] = yield* transaction
          .select({
            authorizationId: sourceProcessingAdmissions.authorizationId,
            id: sourceProcessingAdmissions.privacySubjectId,
            invocation: sourceProcessingAdmissions.lastActionInvocationId,
          })
          .from(sourceProcessingAdmissions)
          .innerJoin(
            sourceProcessingAuthorizations,
            and(
              ...inScope,
              eq(sourceProcessingAuthorizations.authorizationId, sourceProcessingAdmissions.authorizationId),
              eq(sourceProcessingAuthorizations.lifecycle, 'ACTIVE'),
            ),
          )
          .where(
            and(
              ...admissionScope,
              eq(sourceProcessingAdmissions.role, 'CHILD'),
              eq(sourceProcessingAdmissions.sourceIdentityKey, key),
              eq(sourceProcessingAdmissions.symmyInvocationId, preparation.invocationId),
              eq(sourceProcessingAdmissions.symmyPreparationId, preparation.preparationId),
              eq(sourceProcessingAdmissions.symmyPrincipalId, scope.preparationPrincipalId),
            ),
          )
          .limit(1)
          .pipe(Effect.mapError(persistenceFailure('The exact candidate could not be resolved')));
        return row !== undefined &&
          sourceChildBindingCommitment(row.authorizationId, row.invocation, key, row.id) ===
            preparation.bindingCommitment
          ? Option.some(row.id)
          : Option.none();
      },
    ),
    sourceSubjectId: (source) =>
      subjectIdsOf([source]).pipe(
        Effect.map((subjectIds) => Option.fromUndefinedOr(subjectIds.get(sourceProcessingIdentityKey(source)))),
      ),
    sourceSubjectIds: subjectIdsOf,
  });
};

// The admission Action stores the API principal. Its recheck runs as a native system receiver,
// not the API principal. Never change the transaction's principal or search under both identities.
const preparationPrincipal = (scope: OperationalScope) => {
  const native = readVerifiedGatewayRouteScope(scope)?.nativeReadReceiver;
  return readVerifiedGatewayActor(scope)?.appId === 'symmy-integration' &&
    readVerifiedOriginalAdmissionCustody(scope) === 'native_tenant' &&
    native?.originalWorkloadKey === 'integration.symmy-admit' &&
    native.workloadKey === 'privacy.core.source-processing-check'
    ? native.originalPrincipalId
    : undefined;
};

export const sourceProcessingAuthorizationRepositoryForScope = (
  transaction: ScopedTransaction,
  scope: OperationalScope,
): Effect.Effect<SourceProcessingAuthorizationRepositoryService, OperationContextUnavailable> =>
  scope.legalEntityId === undefined
    ? Effect.fail(
        new OperationContextUnavailable({
          code: 'operation_context_unavailable',
          reason: 'Source Processing Authorizations require a trusted Legal Entity scope',
        }),
      )
    : Effect.succeed(
        makeRepository(transaction, {
          legalEntityId: scope.legalEntityId,
          preparationPrincipalId: preparationPrincipal(scope),
          principalId: scope.principalId,
          tenantId: scope.tenantId,
        }),
      );

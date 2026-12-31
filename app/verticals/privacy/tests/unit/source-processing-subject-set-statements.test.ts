import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { bindActionTestCommitTransaction, installOperationalScope } from '@app/core-runtime/testing/actions';
import { Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { APP_DATABASE_IDENTITY_ENROLLMENT } from '../../../../database/identity-enrollment.ts';
import { createActionCollector } from '../../../../packages/core-runtime/src/actions/collector.ts';
import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';
import { sourceProcessingIdentityKey } from '../../shared/domain/privacy-source-processing-authorization.ts';
import {
  admitSourceProcessingSubjectsAction,
  handleAdmitSourceProcessingSubjects,
} from '../../src/actions/admit-source-processing-subjects.action.ts';
import { sourceProcessingAuthorizationRepositoryForScope } from '../../src/persistence/source-processing-authorization-postgres-repository.ts';
import { makeStandingSourceFixture } from '../support/standing-source-fixture.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const id = (suffix: number) => `30000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`;
const tenantId = id(1);
const legalEntityId = id(2);
const principalId = id(3);
const actionInvocationId = id(4);
const preparation = { invocationId: id(5), preparationId: id(6) };
const recordedAt = '2026-11-02T00:00:00.000Z';
const base = makeStandingSourceFixture({
  legalEntityId,
  principalId,
  recipientRefs: ['integration.symmy', 'party.registry'],
  tenantId,
});
const authorization = {
  ...base.authorization,
  grants: [
    ...base.authorization.grants,
    {
      allowTargetless: true,
      consumerModuleId: 'integration.symmy' as const,
      operation: 'CUSTOMER_SOURCE_INTAKE',
      targetKinds: [],
    },
  ],
};
const scope: OperationalScope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: id(7),
    authContextRef: 'api-key:subject-set-unit',
    authMethod: 'api_key',
    legalEntityId,
    principalId,
    tenantId,
  }),
  correlationId: 'subject-set-unit',
};
const record = (recordId: string) => ({ ...base.route, recordId });
const subjectOf = (index: number) => id(1000 + index);

/** The statements of one admission by what they read or write; anything unscripted is a defect. */
const statementKinds = [
  ['scope', "set_config('ontos.tenant_id'"],
  ['route-lock', 'from "privacy"."source_processing_authorizations"'],
  ['fence', 'read_source_execution_fence'],
  ['subject-insert', 'insert into "privacy"."privacy_subjects"'],
  ['subject-read', 'from "privacy"."privacy_subjects"'],
  ['admission-insert', 'insert into "privacy"."source_processing_admissions"'],
  ['admission-update', 'update "privacy"."source_processing_admissions"'],
  ['admission-read', 'from "privacy"."source_processing_admissions"'],
] as const;
type StatementKind = (typeof statementKinds)[number][0];

interface Stored {
  /** The customers the company already holds a subject and an admission for. */
  readonly customers: number;
  /** The subject every stored child row names; its job never committed, so the row binds nothing. */
  readonly foreignChild?: string;
}
const admit = Effect.fnUntraced(function* admit(count: number, children: number, stored: Stored) {
  const statements: { readonly kind: StatementKind; readonly params: readonly unknown[] }[] = [];
  const customers = Array.from({ length: count }, (_, index) => index);
  const known = customers.slice(0, stored.customers).map((index) => ({
    id: subjectOf(index),
    key: sourceProcessingIdentityKey(record(`client:${index}`)),
  }));
  const respond = (kind: StatementKind, params: readonly unknown[]): readonly object[] => {
    const answers = {
      'admission-insert': () => [],
      // The scripted client reads a row by position: the order of the select.
      'admission-read': () => [
        ...known.map((subject) => ({
          authorizationId: authorization.authorizationRef.resourceId,
          firstAdmittedAt: recordedAt,
          invocation: null,
          key: subject.key,
          lastAdmittedAt: recordedAt,
          preparation: null,
          principal: null,
          privacyInvocationId: id(8),
          privacySubjectId: subject.id,
          role: 'SUBJECT',
        })),
        ...(stored.foreignChild === undefined
          ? []
          : [
              {
                authorizationId: authorization.authorizationRef.resourceId,
                firstAdmittedAt: recordedAt,
                invocation: id(9),
                key: sourceProcessingIdentityKey(record('contact:0:0')),
                lastAdmittedAt: recordedAt,
                preparation: id(10),
                principal: principalId,
                privacyInvocationId: id(11),
                privacySubjectId: stored.foreignChild,
                role: 'CHILD',
              },
            ]),
      ],
      'admission-update': () => [],
      fence: () => [],
      'route-lock': () => [{ record: authorization }],
      scope: () => [{ legal_entity_id: legalEntityId, role: 'ontos_runtime', tenant_id: tenantId }],
      'subject-insert': () => [],
      'subject-read': () => {
        const asked = new Set(params);
        return known.filter(({ key }) => asked.has(key));
      },
    } satisfies Record<StatementKind, () => readonly object[]>;
    return answers[kind]();
  };
  const database = yield* makeTestDatabase((sql, params) => {
    if (/^(?:BEGIN|COMMIT|ROLLBACK)$/u.test(sql)) {
      return Effect.succeed([]);
    }
    const kind = statementKinds.find(([, fragment]) => sql.includes(fragment))?.[0];
    if (kind === undefined) {
      return Effect.die(`Unscripted statement: ${sql}`);
    }
    statements.push({ kind, params });
    return Effect.sync(() => respond(kind, params));
  });
  const { descriptor } = admitSourceProcessingSubjectsAction;
  const collector = createActionCollector(
    descriptor.domainEvents,
    'privacy.core',
    descriptor.accessEvidencePolicy,
    descriptor.auditEvidenceSchema,
  );
  const items = customers.map((index) => ({
    childSources: Array.from({ length: children }, (_, child) => record(`contact:${index}:${child}`)),
    source: record(`client:${index}`),
  }));
  let issued = 0;
  const services = {
    nextSubjectId: Effect.sync(() => {
      issued += 1;
      return id(2000 + issued);
    }),
    profileSource: () => Effect.succeed(Option.none()),
  };
  const run = Effect.fnUntraced(function* run(executor: ScopedTransactionExecutor) {
    const bound = bindActionTestCommitTransaction(executor, {
      actionInvocationId,
      registration: admitSourceProcessingSubjectsAction,
      scope,
    });
    const authorizations = yield* sourceProcessingAuthorizationRepositoryForScope(bound.transaction, scope);
    return yield* handleAdmitSourceProcessingSubjects(children === 0 ? { items } : { items, preparation }, {
      actionInvocationId,
      addDomainEvent: collector.addDomainEvent,
      addOutboxMessage: collector.addOutboxMessage,
      compositionRevision: 'test-composition',
      recordAuditEvidence: collector.recordAuditEvidence,
      recordDataAccess: collector.recordDataAccess,
      scope,
      services: { ...services, authorizations },
    }).pipe(Effect.ensuring(Effect.sync(bound.close)));
  });
  const result = yield* database.transaction((opened) =>
    installOperationalScope(opened, scope, APP_DATABASE_IDENTITY_ENROLLMENT).pipe(Effect.flatMap(run)),
  );
  return {
    kinds: statements.flatMap(({ kind }) => (kind === 'scope' ? [] : [kind])),
    params: (kind: StatementKind) => statements.filter((entry) => entry.kind === kind).flatMap(({ params }) => params),
    result,
  };
});

describe('database work of a subject set admission', () => {
  it.effect('admits 1 and 16 first-contact customers in the same statements', () =>
    Effect.gen(function* firstContact() {
      const one = yield* admit(1, 0, { customers: 0 });
      const sixteen = yield* admit(16, 0, { customers: 0 });
      expect(one.kinds).toEqual([
        'route-lock',
        'subject-read',
        'subject-insert',
        // The write rechecks the authorization whose row this transaction already holds.
        'route-lock',
        'admission-read',
        'admission-insert',
      ]);
      expect(sixteen.kinds).toEqual(one.kinds);
      expect(new Set(sixteen.result.items.map(({ subjectRef }) => subjectRef.resourceId)).size).toBe(16);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('creates only the subjects it does not know and refreshes the others in one statement', () =>
    Effect.gen(function* mixed() {
      const { kinds, params, result } = yield* admit(16, 0, { customers: 10 });
      expect(kinds.filter((kind) => kind === 'subject-insert')).toHaveLength(1);
      expect(kinds.filter((kind) => kind === 'admission-update')).toHaveLength(1);
      expect(kinds.filter((kind) => kind === 'admission-insert')).toHaveLength(1);
      expect(result.items.slice(0, 10).map(({ subjectRef }) => subjectRef.resourceId)).toEqual(
        Array.from({ length: 10 }, (_, index) => subjectOf(index)),
      );
      expect(result.items[0]?.firstAdmittedAt).toBe(recordedAt);
      expect(params('subject-insert')).not.toContain(subjectOf(0));
      expect(yield* admit(16, 0, { customers: 16 }).pipe(Effect.map((again) => again.kinds))).toEqual([
        'route-lock',
        'subject-read',
        'route-lock',
        'admission-read',
        'admission-update',
      ]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('prepares the children of 1 and of 16 customers in the same statements', () =>
    Effect.gen(function* children() {
      const one = yield* admit(1, 2, { customers: 1 });
      const sixteen = yield* admit(16, 2, { customers: 16 });
      expect(sixteen.kinds).toEqual(one.kinds);
      expect(sixteen.kinds.filter((kind) => kind === 'fence')).toHaveLength(1);
      expect(sixteen.result.items.map(({ bindingCommitments }) => bindingCommitments.length)).toEqual(
        Array.from({ length: 16 }, () => 2),
      );
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('asks for the proof of an earlier child row only when it names another subject', () =>
    Effect.gen(function* earlierChild() {
      const same = yield* admit(1, 1, { customers: 1, foreignChild: subjectOf(0) });
      expect(same.kinds.filter((kind) => kind === 'fence')).toHaveLength(1);
      // The other subject's job never committed, so its candidate binds nothing and refuses nothing.
      const other = yield* admit(1, 1, { customers: 1, foreignChild: subjectOf(500) });
      expect(other.kinds.filter((kind) => kind === 'fence')).toHaveLength(2);
      expect(other.kinds.at(-1)).toBe('admission-insert');
    }).pipe(withStandInDatabaseClock),
  );
});

describe('database work of resolving a source record', () => {
  const contact = record('contact:0:0');
  const candidate = (job: number, subject: number) => ({
    authorizationId: authorization.authorizationRef.resourceId,
    firstAdmittedAt: recordedAt,
    invocation: id(3000 + job),
    key: sourceProcessingIdentityKey(contact),
    lastAdmittedAt: recordedAt,
    preparation: id(4000 + job),
    principal: principalId,
    privacyInvocationId: id(5000 + job),
    privacySubjectId: subjectOf(subject),
    role: 'CHILD',
  });
  /** Rows come newest first; a job in `committed` has the receipt that makes its row count. */
  const resolve = Effect.fnUntraced(function* resolve(
    rows: readonly ReturnType<typeof candidate>[],
    committed: readonly number[],
  ) {
    const kinds: string[] = [];
    const receipts = committed.map((job) => id(3000 + job));
    const database = yield* makeTestDatabase((sql, params) => {
      if (/^(?:BEGIN|COMMIT|ROLLBACK)$/u.test(sql)) {
        return Effect.succeed([]);
      }
      if (sql.includes("set_config('ontos.tenant_id'")) {
        return Effect.succeed([{ legal_entity_id: legalEntityId, role: 'ontos_runtime', tenant_id: tenantId }]);
      }
      if (sql.includes('from "privacy"."source_processing_admissions"')) {
        kinds.push('admission-read');
        expect(sql).toContain('order by "privacy"."source_processing_admissions"."last_admitted_at" desc');
        return Effect.succeed(rows);
      }
      const job = receipts.find((invocation) => params.includes(invocation));
      if (sql.includes('read_source_execution_fence')) {
        kinds.push('fence');
        return Effect.succeed(
          job === undefined
            ? []
            : [
                {
                  action_key: 'integration.symmy.admit-symmy-job',
                  admission_invocation_id: job,
                  fence_state: 'open',
                  legal_entity_id: legalEntityId,
                  original_principal_id: principalId,
                },
              ],
        );
      }
      if (sql.includes('action_invocations')) {
        kinds.push('receipt');
        return Effect.succeed([{ id: job }]);
      }
      return Effect.die(`Unscripted statement: ${sql}`);
    });
    const result = yield* database
      .transaction((opened) =>
        installOperationalScope(opened, scope, APP_DATABASE_IDENTITY_ENROLLMENT).pipe(
          Effect.flatMap((executor) => {
            const bound = bindActionTestCommitTransaction(executor, {
              actionInvocationId,
              registration: admitSourceProcessingSubjectsAction,
              scope,
            });
            return sourceProcessingAuthorizationRepositoryForScope(bound.transaction, scope).pipe(
              Effect.flatMap((authorizations) => authorizations.admission(contact)),
              Effect.ensuring(Effect.sync(bound.close)),
            );
          }),
        ),
      )
      .pipe(Effect.result);
    return { kinds, result };
  });
  const jobs = Array.from({ length: 12 }, (_, job) => job);

  it.effect('proves one of twelve imports that bound the record to the same subject', () =>
    Effect.gen(function* repeated() {
      const { kinds, result } = yield* resolve(
        jobs.map((job) => candidate(job, 0)),
        jobs,
      );
      expect(kinds).toEqual(['admission-read', 'fence', 'receipt']);
      expect(result).toMatchObject({ success: Option.some({ role: 'CHILD', subjectId: subjectOf(0) }) });
    }),
  );

  it.effect('looks past a candidate whose job never committed', () =>
    Effect.gen(function* uncommitted() {
      const { kinds, result } = yield* resolve([candidate(0, 0), candidate(1, 0), candidate(2, 0)], [1, 2]);
      expect(kinds).toEqual(['admission-read', 'fence', 'fence', 'receipt']);
      expect(result).toMatchObject({ success: Option.some({ role: 'CHILD', subjectId: subjectOf(0) }) });
      expect((yield* resolve([candidate(0, 0)], [])).result).toMatchObject({ success: Option.none() });
    }),
  );

  it.effect('refuses a record that proven imports bound to different subjects, however old the other one is', () =>
    Effect.gen(function* disagreeing() {
      const rows = [...jobs.map((job) => candidate(job, 0)), candidate(12, 1)];
      expect((yield* resolve(rows, [...jobs, 12])).result).toMatchObject({
        failure: { code: 'privacy_operation_conflict' },
      });
      // The other subject's job never committed, so it binds nothing.
      expect((yield* resolve(rows, jobs)).result).toMatchObject({
        success: Option.some({ role: 'CHILD', subjectId: subjectOf(0) }),
      });
    }),
  );
});

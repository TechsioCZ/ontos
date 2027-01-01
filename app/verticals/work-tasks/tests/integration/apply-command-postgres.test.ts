import { NodeCrypto } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import {
  OperationContextUnavailable,
  TrustedPrincipalContextSchema,
  defineDatabaseIdentityEnrollment,
  loadDatabaseConnectionPair,
} from '@app/core-runtime';
import type { ActionServicePreparationContext, OperationalScope } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { unrecordedStaffContext } from '@app/core-runtime/testing/staff-writers';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Deferred, Effect, Fiber, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';
import {
  ApplyCommandPayloadSchema,
  WorkLifecycleConflict,
  WorkReferenceUnavailable,
  WorkRevisionConflict,
} from '../../shared/actions/apply-command.ts';
import { B2bRequestAlreadyPending } from '../../shared/errors/b2b-request-already-pending.ts';
import { SubmitStorefrontInquiryPayloadSchema } from '../../shared/actions/submit-storefront-inquiry.ts';
import { prepareApplyCommandServices } from '../../src/actions/apply-command.action.ts';
import { TaskRefSchema } from '../../shared/resources/task.ts';
import { and, eq, sql } from 'drizzle-orm';
import { PrincipalIdSchema, RecordKeySchema } from '@app/core-runtime/access/ids';
import { WorkStateSchema } from '../../shared/apis/records.ts';
import { workRelations, workStates } from '../../src/database/schema.ts';
import { referenceTransportNotUsed } from '../support/reference-transport.ts';
import { WorkReferenceVerifier, persistenceService } from '../../src/services/persistence.service.ts';
import type { WorkRecordsGrants } from '../../src/services/persistence.service.ts';

const nativeWorkCommands = Effect.scoped(
  Effect.gen(function* nativeWorkCommands() {
    const crypto = yield* SecureRandom.SecureRandom;
    const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
    const reactivity = yield* Reactivity.make;
    const client = yield* PgClient.make({ url: Redacted.make(connections.runtime.connectionString) }).pipe(
      Effect.provideService(Reactivity.Reactivity, reactivity),
    );
    const database = yield* makeWithDefaults({ relations: workRelations }).pipe(
      Effect.provideService(PgClient.PgClient, client),
    );
    const principal = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
      authBindingId: yield* crypto.uuidV4(),
      authContextRef: 'session:work-command-test',
      authMethod: 'session',
      legalEntityId: yield* crypto.uuidV4(),
      principalId: yield* crypto.uuidV4(),
      tenantId: yield* crypto.uuidV4(),
    });
    const scope: OperationalScope = { ...principal, correlationId: 'work-command-test' };
    const resourceId = yield* crypto.uuidV4();
    const taskRef = yield* Schema.decodeEffect(TaskRefSchema)({
      moduleId: 'work.tasks',
      resourceId,
      resourceType: 'work.tasks.task',
      tenantId: scope.tenantId,
    });
    const context: ActionServicePreparationContext = {
      actionInvocationId: yield* crypto.uuidV4(),
      compositionRevision: 'work-command-composition',
      scope,
      transaction: () => Effect.die('Command permission checks need no SQL snapshot'),
    };
    let insideTransaction = false;
    let referenceChecks = 0;
    const create = yield* Schema.decodeEffect(ApplyCommandPayloadSchema)({
      command: { _tag: 'CreateTask', title: 'Kontrola provozu' },
      expectedRevision: 0,
    });
    const update = yield* Schema.decodeEffect(ApplyCommandPayloadSchema)({
      command: {
        _tag: 'UpdateTask',
        contextRefs: [
          {
            moduleId: 'property.portfolio',
            resourceId: yield* crypto.uuidV4(),
            resourceType: 'property.portfolio.property',
            tenantId: scope.tenantId,
          },
        ],
        taskRef,
        title: 'Kontrola dokončena',
      },
      expectedRevision: 1,
    });
    const createFactory = yield* prepareApplyCommandServices(create, context);
    const updateFactory = yield* prepareApplyCommandServices(update, context).pipe(
      Effect.provideService(WorkReferenceVerifier, {
        verify: () =>
          Effect.sync(() => {
            expect(insideTransaction).toBe(false);
            referenceChecks += 1;
          }),
      }),
    );
    expect(referenceChecks).toBe(1);
    const result = yield* database
      .transaction(
        Effect.fn('WorkCommandsTest.transaction')(function* nativeTransaction(tx) {
          insideTransaction = true;
          const scoped = yield* installOperationalScope(tx, scope, defineDatabaseIdentityEnrollment([]));
          const creator = yield* createFactory(scoped, scope, context.compositionRevision);
          const created = yield* creator.apply(create.command, 0, resourceId);
          expect(created.revision).toBe(1);
          const updater = yield* updateFactory(scoped, scope, context.compositionRevision);
          const updated = yield* updater.apply(update.command, 1, resourceId);
          expect(updated).toMatchObject({ revision: 2, task: { title: 'Kontrola dokončena' } });
          const stale = yield* updater.apply(update.command, 1, resourceId).pipe(Effect.flip);
          expect(Schema.is(WorkRevisionConflict)(stale)).toBe(true);
          const changed = yield* updater.apply(create.command, 1, resourceId).pipe(Effect.flip);
          expect(Schema.is(WorkReferenceUnavailable)(changed)).toBe(true);
          const unprepared = yield* persistenceService(scoped, { scope });
          expect(
            Schema.is(WorkReferenceUnavailable)(
              yield* unprepared.apply(create.command, 0, resourceId).pipe(Effect.flip),
            ),
          ).toBe(true);
          for (const other of [
            { ...scope, principalId: scope.tenantId },
            { ...scope, tenantId: scope.principalId },
            { ...scope, legalEntityId: scope.principalId },
            { ...scope, correlationId: 'another-invocation' },
          ]) {
            expect(
              Schema.is(OperationContextUnavailable)(
                yield* updateFactory(scoped, other, context.compositionRevision).pipe(Effect.flip),
              ),
            ).toBe(true);
          }
          expect(
            Schema.is(OperationContextUnavailable)(
              yield* updateFactory(scoped, scope, 'another-composition').pipe(Effect.flip),
            ),
          ).toBe(true);
          expect(referenceChecks).toBe(1);
          // PostgreSQL must filter private JSONB rows itself, not return the full state for JS filtering.
          const [row] = yield* scoped
            .select()
            .from(workStates)
            .where(
              and(eq(workStates.tenantId, scope.tenantId), eq(workStates.legalEntityId, scope.legalEntityId ?? '')),
            )
            .limit(1);
          if (row === undefined) {
            return yield* Effect.die('Missing native Work snapshot');
          }
          const state = yield* Schema.decodeUnknownEffect(WorkStateSchema)(row.state);
          const [task] = state.tasks;
          if (task === undefined) {
            return yield* Effect.die('Missing native Task');
          }
          const otherRef = yield* Schema.decodeEffect(TaskRefSchema)({ ...task.ref, resourceId: 'other-task' });
          const foreignOwnerRef = yield* Schema.decodeEffect(TaskRefSchema)({
            ...task.ref,
            resourceId: 'foreign-owner-task',
          });
          const enriched = yield* Schema.decodeUnknownEffect(Schema.toType(WorkStateSchema))({
            ...state,
            tasks: [
              { ...task, ownerPrincipalRef: { principalId: scope.principalId, tenantId: scope.tenantId } },
              {
                ...task,
                ownerPrincipalRef: { principalId: scope.authBindingId, tenantId: scope.tenantId },
                ref: otherRef,
              },
              {
                ...task,
                ownerPrincipalRef: { principalId: scope.principalId, tenantId: scope.authBindingId },
                ref: foreignOwnerRef,
              },
            ],
          });
          yield* scoped
            .update(workStates)
            .set({ state: yield* Schema.encodeEffect(WorkStateSchema)(enriched) })
            .where(
              and(eq(workStates.tenantId, scope.tenantId), eq(workStates.legalEntityId, scope.legalEntityId ?? '')),
            );
          const grants: WorkRecordsGrants = {
            lookupAccess: {
              contracts: 'denied',
              customers: 'denied',
              opportunities: 'denied',
              properties: 'denied',
            } as const,
            predicate: {
              groups: [
                {
                  clauses: [
                    {
                      conditions: [
                        {
                          _tag: 'AssignedTo' as const,
                          holder: {
                            _tag: 'Principal' as const,
                            principalId: PrincipalIdSchema.make(scope.principalId),
                          },
                        },
                      ],
                    },
                  ],
                },
              ],
            },
            readAll: false,
            writeAll: false,
          };
          const own = yield* unprepared.loadRecords(grants);
          const ownState = yield* Schema.decodeUnknownEffect(WorkStateSchema)(own.state);
          expect(ownState.tasks.map(({ ref }) => ref.resourceId)).toEqual([task.ref.resourceId]);
          const target: WorkRecordsGrants = {
            ...grants,
            predicate: {
              groups: [
                ...grants.predicate.groups,
                {
                  clauses: [
                    {
                      conditions: [
                        {
                          _tag: 'RecordKeyIn' as const,
                          recordKeys: [RecordKeySchema.make(otherRef.resourceId)] as const,
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          };
          const empty = yield* unprepared.loadRecords(target);
          expect((yield* Schema.decodeUnknownEffect(WorkStateSchema)(empty.state)).tasks).toEqual([]);
          const all = yield* unprepared.loadRecords({ ...grants, predicate: { groups: [] }, readAll: true });
          expect((yield* Schema.decodeUnknownEffect(WorkStateSchema)(all.state)).tasks).toHaveLength(3);
          return yield* Effect.fail('fixture-rollback' as const);
        }),
      )
      .pipe(Effect.flip);
    expect(result).toBe('fixture-rollback');
  }),
).pipe(Effect.provideContext(unrecordedStaffContext));

const b2bRequestFixture = Effect.fn('B2bRequestTest.fixture')(function* b2bRequestFixture() {
  const crypto = yield* SecureRandom.SecureRandom;
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const reactivity = yield* Reactivity.make;
  const client = yield* PgClient.make({ url: Redacted.make(connections.runtime.connectionString) }).pipe(
    Effect.provideService(Reactivity.Reactivity, reactivity),
  );
  const database = yield* makeWithDefaults({ relations: workRelations }).pipe(
    Effect.provideService(PgClient.PgClient, client),
  );
  const principal = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
    authBindingId: yield* crypto.uuidV4(),
    authContextRef: 'api_key:b2b-request-test',
    authMethod: 'api_key',
    legalEntityId: yield* crypto.uuidV4(),
    principalId: yield* crypto.uuidV4(),
    tenantId: yield* crypto.uuidV4(),
  });
  const scope: OperationalScope = { ...principal, correlationId: 'b2b-request-test' };
  const requestOf = Effect.fn('B2bRequestTest.request')(function* requestOf(email: string, ico: string) {
    const message = `Firma: Testing\nIČO: ${ico}\nE-mail: ${email}`;
    const payload = yield* Schema.decodeEffect(SubmitStorefrontInquiryPayloadSchema)({
      description: message,
      storefrontInquiry: {
        email,
        kind: 'CONTACT',
        message,
        name: 'Jana Nováková',
        requestId: yield* crypto.uuidV4(),
        subject: 'B2B registrace: Testing',
      },
      title: 'Žádost o B2B účet: Testing',
    });
    return { _tag: 'CreateTask' as const, ...payload };
  });
  const ownRow = and(eq(workStates.tenantId, scope.tenantId), eq(workStates.legalEntityId, scope.legalEntityId ?? ''));
  return { crypto, database, ownRow, requestOf, scope };
});

/** One pending B2B request per e-mail and IČO; any other combination, or a resolved request, files a new one. */
const b2bRequests = Effect.scoped(
  Effect.gen(function* b2bRequests() {
    const { crypto, database, ownRow, requestOf, scope } = yield* b2bRequestFixture();
    const result = yield* database
      .transaction(
        Effect.fn('B2bRequestTest.transaction')(function* b2bTransaction(tx) {
          const scoped = yield* installOperationalScope(tx, scope, defineDatabaseIdentityEnrollment([]));
          const services = yield* persistenceService(scoped, { scope });
          const stored = Effect.fn('B2bRequestTest.stored')(function* stored() {
            const [row] = yield* scoped.select().from(workStates).where(ownRow).limit(1);
            return row;
          });
          const submit = Effect.fn('B2bRequestTest.submit')(function* submit(email: string, ico: string) {
            return yield* services.submitStorefrontInquiry(yield* requestOf(email, ico), yield* crypto.uuidV4());
          });
          const original = yield* submit('zakaznik@example.cz', '12345678');
          const before = yield* stored();
          const repeated = yield* submit('Zakaznik@Example.cz', '12345678').pipe(Effect.flip);
          expect(Schema.is(B2bRequestAlreadyPending)(repeated)).toBe(true);
          expect(repeated).toMatchObject({ taskRef: original.task.ref });
          expect(yield* stored()).toEqual(before);

          yield* submit('zakaznik@example.cz', '55888888');
          yield* submit('jiny@example.cz', '12345678');
          yield* submit('jiny@example.cz', '55888888');
          const state = yield* Schema.decodeUnknownEffect(WorkStateSchema)((yield* stored())?.state);
          expect(state.tasks).toHaveLength(4);
          expect(state.tasks[0]).toEqual(original.task);

          const resolved = yield* Schema.encodeEffect(WorkStateSchema)({
            ...state,
            tasks: state.tasks.map((task) => ({ ...task, state: 'CANCELLED' as const })),
          });
          yield* scoped.update(workStates).set({ state: resolved }).where(ownRow);
          expect((yield* submit('zakaznik@example.cz', '12345678')).task.state).toBe('NEW');
          return yield* Effect.fail('fixture-rollback' as const);
        }),
      )
      .pipe(Effect.flip);
    expect(result).toBe('fixture-rollback');
  }),
).pipe(Effect.provideContext(unrecordedStaffContext));

/** A company's first inquiry has no row to lock: the later of two at once waits on the insert of the earlier. */
const simultaneousFirstB2bRequests = Effect.scoped(
  Effect.gen(function* simultaneousFirstB2bRequests() {
    const { crypto, database, ownRow, requestOf, scope } = yield* b2bRequestFixture();
    const scopedTo = (tx: Parameters<typeof installOperationalScope>[0]) =>
      installOperationalScope(tx, scope, defineDatabaseIdentityEnrollment([]));
    const submit = Effect.fn('B2bRequestTest.submitFirst')(function* submit(
      tx: Parameters<typeof installOperationalScope>[0],
    ) {
      const services = yield* persistenceService(yield* scopedTo(tx), { scope });
      const command = yield* requestOf('zakaznik@example.cz', '12345678');
      return yield* services.submitStorefrontInquiry(command, yield* crypto.uuidV4());
    });
    yield* Effect.addFinalizer(() =>
      database
        .transaction((tx) => scopedTo(tx).pipe(Effect.flatMap((scoped) => scoped.delete(workStates).where(ownRow))))
        .pipe(Effect.orDie),
    );
    const inserted = yield* Deferred.make<boolean>();
    const later = yield* Deferred.await(inserted).pipe(
      Effect.andThen(database.transaction((tx) => submit(tx))),
      Effect.flip,
      Effect.forkChild,
    );
    const earlier = yield* database.transaction(
      Effect.fn('B2bRequestTest.earlier')(function* earlierSubmission(tx) {
        const filed = yield* submit(tx);
        yield* Deferred.succeed(inserted, true);
        // Commit only once the later submission has read no row and waits on this insert.
        let waiting = false;
        for (let probe = 0; probe < 1000 && !waiting; probe += 1) {
          const rows = yield* tx.execute(
            sql`select 1 from pg_sleep(0.01), pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))`,
            'objects',
          );
          waiting = rows.length > 0;
        }
        expect(waiting).toBe(true);
        return filed;
      }),
    );
    const refused = yield* Fiber.join(later);
    expect(Schema.is(B2bRequestAlreadyPending)(refused)).toBe(true);
    expect(refused).toMatchObject({ taskRef: earlier.task.ref });
    const tasks = yield* database.transaction((tx) =>
      scopedTo(tx).pipe(
        Effect.flatMap((scoped) => scoped.select().from(workStates).where(ownRow)),
        Effect.flatMap(([row]) => Schema.decodeUnknownEffect(WorkStateSchema)(row?.state)),
        Effect.map((state) => state.tasks),
      ),
    );
    expect(tasks).toEqual([earlier.task]);
  }),
).pipe(Effect.provideContext(unrecordedStaffContext));

/** A storefront inquiry writes on the current revision, replays its request id and refuses a reused one. */
const storefrontInquiries = Effect.scoped(
  Effect.gen(function* storefrontInquiries() {
    const crypto = yield* SecureRandom.SecureRandom;
    const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
    const reactivity = yield* Reactivity.make;
    const client = yield* PgClient.make({ url: Redacted.make(connections.runtime.connectionString) }).pipe(
      Effect.provideService(Reactivity.Reactivity, reactivity),
    );
    const database = yield* makeWithDefaults({ relations: workRelations }).pipe(
      Effect.provideService(PgClient.PgClient, client),
    );
    const principal = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
      authBindingId: yield* crypto.uuidV4(),
      authContextRef: 'api_key:storefront-inquiry-test',
      authMethod: 'api_key',
      legalEntityId: yield* crypto.uuidV4(),
      principalId: yield* crypto.uuidV4(),
      tenantId: yield* crypto.uuidV4(),
    });
    const scope: OperationalScope = { ...principal, correlationId: 'storefront-inquiry-test' };
    const inquiryOf = Effect.fn('StorefrontInquiryTest.inquiry')(function* inquiryOf(
      requestId: string,
      message: string,
    ) {
      const payload = yield* Schema.decodeEffect(SubmitStorefrontInquiryPayloadSchema)({
        description: 'Kontakt: Jana Nováková',
        storefrontInquiry: {
          email: 'zakaznik@example.cz',
          kind: 'CONTACT',
          message,
          name: 'Jana Nováková',
          requestId,
          subject: 'Dotaz',
        },
        title: 'Dotaz z e-shopu',
      });
      return { _tag: 'CreateTask' as const, ...payload };
    });
    const first = yield* inquiryOf(yield* crypto.uuidV4(), 'Máte otevřeno v sobotu?');
    const second = yield* inquiryOf(yield* crypto.uuidV4(), 'Posíláte i na Slovensko?');
    const reused = yield* inquiryOf(first.storefrontInquiry.requestId, 'Jiný text pod stejným id');
    const result = yield* database
      .transaction(
        Effect.fn('StorefrontInquiryTest.transaction')(function* inquiryTransaction(tx) {
          const scoped = yield* installOperationalScope(tx, scope, defineDatabaseIdentityEnrollment([]));
          const services = yield* persistenceService(scoped, { scope });
          const firstId = yield* crypto.uuidV4();
          const created = yield* services.submitStorefrontInquiry(first, firstId);
          expect(created.revision).toBe(1);
          expect(created.task).toMatchObject({ priority: 'NORMAL', ref: { resourceId: firstId }, state: 'NEW' });
          expect(created.task).not.toHaveProperty('ownerPrincipalRef');
          // A retried submission answers the task it already created and writes nothing.
          const replayed = yield* services.submitStorefrontInquiry(first, yield* crypto.uuidV4());
          expect(replayed).toMatchObject({ revision: 1, task: { ref: { resourceId: firstId } } });
          const conflict = yield* services.submitStorefrontInquiry(reused, yield* crypto.uuidV4()).pipe(Effect.flip);
          expect(Schema.is(WorkLifecycleConflict)(conflict)).toBe(true);
          // A second inquiry needs no revision from the caller: it lands on whatever the company holds now.
          const next = yield* services.submitStorefrontInquiry(second, yield* crypto.uuidV4());
          expect(next.revision).toBe(2);
          const [row] = yield* scoped
            .select()
            .from(workStates)
            .where(
              and(eq(workStates.tenantId, scope.tenantId), eq(workStates.legalEntityId, scope.legalEntityId ?? '')),
            )
            .limit(1);
          const state = yield* Schema.decodeUnknownEffect(WorkStateSchema)(row?.state);
          expect(state.tasks.map((task) => task.storefrontInquiry?.requestId)).toEqual([
            first.storefrontInquiry.requestId,
            second.storefrontInquiry.requestId,
          ]);
          return yield* Effect.fail('fixture-rollback' as const);
        }),
      )
      .pipe(Effect.flip);
    expect(result).toBe('fixture-rollback');
  }),
).pipe(Effect.provideContext(unrecordedStaffContext));

it.layer(NodeCrypto.layer, { excludeTestServices: true })('native task commands', (suite) => {
  suite.effect(
    'files storefront inquiries without a caller revision, replays a request id and refuses a reused one',
    () => storefrontInquiries,
  );
  suite.effect('keeps one pending B2B request per e-mail and IČO and files every other combination', () => b2bRequests);
  suite.effect(
    'answers the later of two simultaneous first B2B requests as already pending',
    () => simultaneousFirstB2bRequests,
  );
  suite.layer(referenceTransportNotUsed)((commands) => {
    commands.effect(
      'keeps references outside SQL, preserves CAS and preparation binding, and filters assigned JSONB rows in PostgreSQL',
      () => nativeWorkCommands,
    );
  });
});

import { TrustedPrincipalContextSchema, loadDatabaseConnectionPair } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import type { SymmyPartRefusal } from '@app/shared-contracts/symmy';
import { NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { and, eq, sql } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Effect, Option, Redacted, Result, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { SYMMY_ERP_MEMBERSHIP_CONTRACT } from '../../shared/domain/symmy-customer-group-batch.ts';
import { AdmitSymmyJobPayloadSchema } from '../../shared/domain/symmy-job-admission.ts';
import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import { symmyImportJobs, symmyIntegrationRelations, symmyJobEffects, symmyJobRoutes } from '../../src/db/schema.ts';
import { symmyJobExecutionStore } from '../../src/persistence/symmy-job-execution-store.ts';
import { SymmyRouteContextRequestSchema } from '../../shared/apis/symmy-route-context.ts';
import { symmyJobStoreFactory } from '../../src/persistence/symmy-job-store.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const openDatabase = (connectionString: string) =>
  PgClient.makeClient({ url: Redacted.make(connectionString) }).pipe(
    Effect.flatMap((client) =>
      makeWithDefaults({ relations: symmyIntegrationRelations }).pipe(Effect.provideService(PgClient.PgClient, client)),
    ),
  );
type JobStore = Effect.Success<ReturnType<typeof symmyJobStoreFactory>>;

const operation = {
  entrypointKey: 'integration.symmy.fixture-effect',
  moduleId: 'integration.symmy',
  schemaVersion: '1',
};
const fixturePlan = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
  items: ['customer-0', 'customer-1'].map((itemKey) => ({
    effects: [{ effectKey: 'write', operation }],
    itemKey,
    source: {
      entityKind: 'customer',
      issuerId: 'internal-issuer',
      sourceNamespace: 'internal-fixtures',
      sourceRecordId: itemKey,
    },
  })),
});
/** The rows of a refused part, as the Shell sends them: the caller's own rows and no owner fact. */
const customerRows = (part: number, rows: number, lastName = 'Nováková') =>
  Array.from({ length: rows }, (_, index) => ({
    addresses: [],
    contacts: [],
    customerId: `private-${part}-${index}`,
    firstName: 'Jana',
    kind: 'PERSON',
    lastName,
    officialIdentifiers: [],
  }));
const privacyRefused: SymmyPartRefusal = { reason: 'privacy_use_refused', status: 'denied' };
const decodePayload = Schema.decodeUnknownSync(AdmitSymmyJobPayloadSchema);

const partOf = (requestKey: string, index: number, of: number) => ({
  idempotencyKey: `u${index}-${of}-${requestKey}`,
  requestPart: { bodyDigest: 'b'.repeat(64), index, of, requestKey },
  routeKey: 'customersBatch' as const,
});

const askedAgain = (requestKey: string, intentDigests: readonly string[]) =>
  Schema.decodeUnknownEffect(SymmyRouteContextRequestSchema)({
    replayRequest: { bodyDigest: 'b'.repeat(64), intentDigests, requestKey },
    routeKey: 'customersBatch',
  });
const newScope = Effect.gen(function* newScope() {
  const scope: OperationalScope = {
    ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authBindingId: crypto.randomUUID(),
      authContextRef: 'better-auth-api-key:internal-refused-parts',
      authMethod: 'api_key',
      principalId: crypto.randomUUID(),
      tenantId: crypto.randomUUID(),
    })),
    audience: 'symmy-integration',
    correlationId: 'internal-refused-parts-test',
  };
  return scope;
});
const routeOf = ({ principalId, tenantId }: Pick<OperationalScope, 'principalId' | 'tenantId'>) => ({
  active: true,
  fixtureIds: ['internal-parts', 'INTERNAL_C14'],
  fixturePlan,
  mappingVersion: 'mapping-1',
  principalId,
  routeKey: 'customersBatch' as const,
  routeRevision: 'route-1',
  tenantId,
});

const makeFixture = Effect.fn('RefusedPartsFixture.make')(function* makeFixture() {
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const admin = yield* openDatabase(connections.admin.connectionString);
  const runtime = yield* openDatabase(connections.runtime.connectionString);
  const scope = yield* newScope;
  const { tenantId } = scope;
  yield* Effect.addFinalizer(() =>
    admin
      .delete(symmyJobEffects)
      .where(eq(symmyJobEffects.tenantId, tenantId))
      .pipe(
        Effect.andThen(admin.delete(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId))),
        Effect.andThen(admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.tenantId, tenantId))),
        Effect.orDie,
      ),
  );
  yield* admin.insert(symmyJobRoutes).values(routeOf(scope));
  const run = <A, E>(use: (store: JobStore) => Effect.Effect<A, E>, caller = scope) =>
    runtime.transaction((transaction) =>
      installOperationalScope(transaction, caller, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.flatMap((executor) => symmyJobStoreFactory(executor, caller)),
        Effect.flatMap(use),
      ),
    );
  return {
    admin,
    scope,
    /** Admits a part of two items. */
    admit: (requestKey: string, index: number, of: number) =>
      run((store) => store.admit({ ...partOf(requestKey, index, of), fixtureId: 'internal-parts' })),
    /** Admits a request that is one job, under the caller's own key. */
    admitWhole: (requestKey: string) =>
      run((store) =>
        store.admit({ fixtureId: 'internal-parts', idempotencyKey: requestKey, routeKey: 'customersBatch' }),
      ),
    /** Records a part as refused, through the payload the owner decodes. */
    poll: (jobId: string) => run((store) => store.poll(jobId)).pipe(Effect.map(Option.getOrThrow)),
    refuse: (
      requestKey: string,
      index: number,
      of: number,
      refusal = privacyRefused,
      customers = customerRows(index, 3),
    ) => run((store) => store.admit(decodePayload({ ...partOf(requestKey, index, of), customers, refusal }))),
    /** Sends the rows of a part for admission again, as a repeat of the request does. */
    resubmit: (requestKey: string, index: number, of: number, customers = customerRows(index, 3)) =>
      run((store) => store.admit(decodePayload({ ...partOf(requestKey, index, of), customers }))),
    rows: admin.select().from(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId)),
    run,
    settle: admin
      .update(symmyJobEffects)
      .set({
        outcome: sql`jsonb_build_object('effectId', effect_id, 'owner', 'integration.symmy', 'status', 'accepted_change')`,
        state: 'settled',
      })
      .where(eq(symmyJobEffects.tenantId, tenantId)),
    staffStatus: (jobId: string) =>
      runtime.transaction((transaction) =>
        installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(
          Effect.flatMap((executor) => symmyJobExecutionStore(executor).readStaffFacts(jobId)),
          Effect.map((facts) => Option.getOrThrow(facts).status),
        ),
      ),
  };
});

const refusedEffect = { owner: 'integration.symmy', reason: 'privacy_use_refused', status: 'denied' };

it.layer(NodeServices.layer)((suite) => {
  suite.effect('answers the rows of a refused part in their place, not accepted and with the refusal', () =>
    Effect.gen(function* mixedParts() {
      const { admin, admit, poll, refuse, rows, settle, staffStatus } = yield* makeFixture();
      const first = yield* admit('mixed', 0, 3);
      const refused = yield* refuse('mixed', 1, 3);
      expect(refused).toMatchObject({ executionReady: false, inserted: true });
      yield* admit('mixed', 2, 3);
      // The refused part has ended; the request is as far as its admitted parts are.
      expect((yield* poll(first.jobId)).phase).toBe('running');
      yield* settle;

      const whole = yield* poll(first.jobId);
      expect(whole.phase).toBe('completed_partial');
      expect(whole.items.map(({ effects }) => effects.map(({ status }) => status))).toEqual([
        ['accepted_change'],
        ['accepted_change'],
        ['denied'],
        ['denied'],
        ['denied'],
        ['accepted_change'],
        ['accepted_change'],
      ]);
      const refusedItems = whole.items.slice(2, 5);
      expect(refusedItems.map(({ effects }) => effects)).toEqual([[refusedEffect], [refusedEffect], [refusedEffect]]);
      expect(new Set(whole.items.map(({ itemId }) => itemId)).size).toBe(7);
      // The part polled alone answers the same rows, under the same item ids, and so does every later poll.
      expect(yield* poll(refused.jobId)).toEqual({
        items: refusedItems,
        jobId: refused.jobId,
        phase: 'completed_none',
      });
      expect(yield* poll(first.jobId)).toEqual(whole);
      expect(yield* staffStatus(refused.jobId)).toBe('completed_none');

      const stored = (yield* rows).find(({ jobId }) => jobId === refused.jobId);
      expect(stored).toMatchObject({ executionPlan: null, refusal: privacyRefused, refusedItems: 3 });
      const [{ text } = { text: '' }] = yield* admin
        .select({ text: sql<string>`to_jsonb(import_jobs)::text` })
        .from(symmyImportJobs)
        .where(eq(symmyImportJobs.jobId, refused.jobId));
      expect(text).toContain('privacy_use_refused');
      expect(text).not.toContain('private-1');
      expect(text).not.toContain('Nováková');
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make), withStandInDatabaseClock),
  );

  suite.effect('keeps a request whose first part is refused under one handle that answers for every part', () =>
    Effect.gen(function* refusedHandle() {
      const { admit, poll, refuse, settle } = yield* makeFixture();
      yield* admit('first-refused', 1, 2);
      const handle = yield* refuse('first-refused', 0, 2);
      expect(yield* poll(handle.jobId)).toMatchObject({ jobId: handle.jobId, phase: 'running' });
      yield* settle;
      const whole = yield* poll(handle.jobId);
      expect(whole).toMatchObject({ jobId: handle.jobId, phase: 'completed_partial' });
      expect(whole.items.map(({ effects }) => effects[0].status)).toEqual([
        'denied',
        'denied',
        'denied',
        'accepted_change',
        'accepted_change',
      ]);
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make), withStandInDatabaseClock),
  );

  suite.effect('finds a recorded refusal when the request is repeated, and records it once', () =>
    Effect.gen(function* repeatedRefusal() {
      const { admit, poll, refuse, resubmit, rows } = yield* makeFixture();
      const first = yield* admit('repeated', 0, 2);
      const refused = yield* refuse('repeated', 1, 2);
      const answered = yield* poll(refused.jobId);

      expect(yield* admit('repeated', 0, 2)).toMatchObject({ inserted: false, jobId: first.jobId });
      // The part is refused as before, whatever its owner would answer now, and its record is the one there is.
      expect(yield* resubmit('repeated', 1, 2).pipe(Effect.flip)).toMatchObject({
        code: 'route_denied',
        refusal: 'privacy_use_refused',
      });
      const other: SymmyPartRefusal = { reason: 'source_record_not_proven', status: 'denied' };
      expect(yield* refuse('repeated', 1, 2, other)).toMatchObject({ inserted: false, jobId: refused.jobId });
      expect(yield* poll(refused.jobId)).toEqual(answered);
      expect(yield* rows).toHaveLength(2);

      // Its key stays bound to its rows, so other rows under it are another request.
      const changed = customerRows(1, 3, 'Svobodová');
      for (const reused of [resubmit('repeated', 1, 2, changed), refuse('repeated', 1, 2, privacyRefused, changed)]) {
        expect(yield* reused.pipe(Effect.flip)).toMatchObject({ code: 'idempotency_conflict' });
      }
      // A part that was admitted cannot be recorded as refused.
      expect(yield* refuse('repeated', 0, 2).pipe(Effect.flip)).toMatchObject({ code: 'idempotency_conflict' });
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make), withStandInDatabaseClock),
  );

  suite.effect(
    'answers the enrolled group for the key of a refused membership part, so a repeat reaches its refusal',
    () =>
      Effect.gen(function* refusedMembership() {
        const { admin, run, scope } = yield* makeFixture();
        const { tenantId } = scope;
        const company = {
          ...scope,
          legalEntityId: yield* Schema.decodeUnknownEffect(LegalEntityIdSchema)(crypto.randomUUID()),
        };
        const [enrolled] = fixturePlan.items;
        const item = {
          ...enrolled,
          source: { ...enrolled.source, sourceNamespace: 'erp-membership-v1:refused-parts' },
        };
        const routeId = crypto.randomUUID();
        const target = {
          moduleId: 'commerce.customer-context',
          resourceId: crypto.randomUUID(),
          resourceType: 'commerce.customer-context.customer-group',
          tenantId,
        };
        const route = { integrationRouteId: routeId, tenantId };
        yield* admin.insert(symmyJobRoutes).values({
          active: true,
          fixtureIds: [SYMMY_ERP_MEMBERSHIP_CONTRACT],
          fixturePlan: yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
            items: [item],
            selector: { kind: 'CUSTOMER_GROUP', source: { ...item.source, route, sourceRecordId: 'group-1' }, target },
          }),
          legalEntityId: company.legalEntityId,
          mappingVersion: 'mapping-1',
          principalId: scope.principalId,
          routeCode: 'group-1',
          routeId,
          routeKey: 'customerGroupCustomersBatch',
          routeRevision: 'route-1',
          tenantId,
        });
        const members = {
          code: 'group-1',
          groupCustomers: [{ customerId: 'private-member' }],
          idempotencyKey: 'u1-2-members',
          refusal: privacyRefused,
          requestPart: { bodyDigest: 'b'.repeat(64), index: 1, of: 2, requestKey: 'members' },
          routeKey: 'customerGroupCustomersBatch',
        } as const;
        const recorded = yield* run((store) => store.admit(decodePayload(members)), company);
        const context = yield* run(
          (store) =>
            store.routeContext({
              code: 'group-1',
              replayIdempotencyKey: members.idempotencyKey,
              routeKey: 'customerGroupCustomersBatch',
            }),
          company,
        );
        expect(context).toMatchObject({ resolvedCode: 'group-1', routeId });
        expect(context.replayIdempotencyDigest).toBeUndefined();
        expect(yield* run((store) => store.admit(decodePayload(members)), company)).toMatchObject({
          inserted: false,
          jobId: recorded.jobId,
        });
        const { refusal: _refusal, ...repeated } = members;
        expect(yield* run((store) => store.admit(decodePayload(repeated)), company).pipe(Effect.flip)).toMatchObject({
          code: 'route_denied',
          refusal: 'privacy_use_refused',
        });
      }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make), withStandInDatabaseClock),
  );

  suite.effect('names the admitted parts of a repeated request in one read, and never a refused or another one', () =>
    Effect.gen(function* namesAdmittedParts() {
      const { admit, refuse, rows, run } = yield* makeFixture();
      const first = yield* admit('accepted', 0, 3);
      yield* refuse('accepted', 1, 3);
      const last = yield* admit('accepted', 2, 3);
      yield* admit('another', 0, 3);
      const intentDigests = (yield* rows)
        .filter(({ jobId, refusal }) => jobId === first.jobId || jobId === last.jobId || refusal !== null)
        .toSorted((left, right) => (left.requestPart ?? 0) - (right.requestPart ?? 0))
        .map(({ intentDigest }) => intentDigest);
      const ask = Effect.fnUntraced(function* ask(
        changed: Partial<typeof SymmyRouteContextRequestSchema.Encoded.replayRequest> = {},
      ) {
        const input = yield* Schema.decodeUnknownEffect(SymmyRouteContextRequestSchema)({
          replayRequest: { bodyDigest: 'b'.repeat(64), intentDigests, requestKey: 'accepted', ...changed },
          routeKey: 'customersBatch',
        });
        const context = yield* run((store) => store.routeContext({ ...input, routeKey: 'customersBatch' }));
        return { accepted: context.acceptedParts, savedParts: context.savedParts };
      });

      expect(yield* ask()).toEqual({
        accepted: [
          { index: 0, jobId: first.jobId },
          { index: 2, jobId: last.jobId },
        ],
        savedParts: 3,
      });
      // Another body, another cut and another key are other requests; another intent of one part is that part alone.
      // The cut the key is saved in is told whatever is asked, and nothing of it is accepted by that.
      expect(yield* ask({ bodyDigest: 'c'.repeat(64) })).toEqual({ accepted: [], savedParts: 3 });
      expect(yield* ask({ intentDigests: intentDigests.slice(0, 2) })).toEqual({ accepted: [], savedParts: 3 });
      expect(yield* ask({ requestKey: 'unknown' })).toEqual({ accepted: [] });
      expect(yield* ask({ intentDigests: [...intentDigests.slice(0, 2), 'd'.repeat(64)] })).toEqual({
        accepted: [{ index: 0, jobId: first.jobId }],
        savedParts: 3,
      });
      expect(yield* rows).toHaveLength(4);
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  );

  suite.effect('names the cut a key is saved in, to its own tenant, principal and route alone', () =>
    Effect.gen(function* namesSavedCut() {
      const { admin, admitWhole, refuse, rows, run, scope } = yield* makeFixture();
      yield* admitWhole('whole');
      yield* refuse('refused', 1, 2);
      const saved = yield* rows;
      // Asked by the very digest each was saved under, a request that was not cut and a refused part are not accepted.
      const digestOf = (refused: boolean) =>
        saved.find(({ refusal }) => (refusal !== null) === refused)?.intentDigest ?? '';
      const intentDigests = [digestOf(false), digestOf(true)];
      const ask = Effect.fnUntraced(function* ask(requestKey: string, caller = scope) {
        const input = yield* askedAgain(requestKey, intentDigests);
        const { acceptedParts, savedParts } = yield* run(
          (store) => store.routeContext({ ...input, routeKey: 'customersBatch' }),
          caller,
        );
        return { acceptedParts, savedParts };
      });
      expect(yield* ask('whole')).toEqual({ acceptedParts: [], savedParts: 1 });
      expect(yield* ask('refused')).toEqual({ acceptedParts: [], savedParts: 2 });
      const nothing = { acceptedParts: [] };
      expect(yield* ask('new')).toEqual(nothing);

      const strangers = [
        { ...scope, principalId: (yield* newScope).principalId },
        { ...scope, tenantId: (yield* newScope).tenantId },
      ];
      yield* Effect.addFinalizer(() =>
        admin
          .delete(symmyJobRoutes)
          .where(eq(symmyJobRoutes.tenantId, strangers[1]?.tenantId ?? scope.tenantId))
          .pipe(Effect.orDie),
      );
      for (const stranger of strangers) {
        yield* admin.insert(symmyJobRoutes).values(routeOf(stranger));
        expect(yield* ask('whole', stranger)).toEqual(nothing);
        expect(yield* ask('refused', stranger)).toEqual(nothing);
      }
      // Another route of the same principal, which took the place of this one.
      yield* admin
        .update(symmyJobRoutes)
        .set({ active: false })
        .where(and(eq(symmyJobRoutes.tenantId, scope.tenantId), eq(symmyJobRoutes.principalId, scope.principalId)));
      yield* admin.insert(symmyJobRoutes).values({ ...routeOf(scope), routeRevision: 'route-2' });
      expect(yield* ask('whole')).toEqual(nothing);
      expect(yield* ask('refused')).toEqual(nothing);
      expect(yield* rows).toHaveLength(2);
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make), withStandInDatabaseClock),
  );

  suite.effect('saves one cut of a key that two cuts race for, and names that one', () =>
    Effect.gen(function* racingCuts() {
      const { admit, admitWhole, rows, run } = yield* makeFixture();
      const asked = Effect.fnUntraced(function* asked(requestKey: string) {
        const input = yield* askedAgain(requestKey, ['c'.repeat(64), 'd'.repeat(64)]);
        const context = yield* run((store) => store.routeContext({ ...input, routeKey: 'customersBatch' }));
        return context.savedParts;
      });
      for (const requestKey of ['race-0', 'race-1', 'race-2', 'race-3']) {
        // Both callers were told that nothing is saved before either of them saved anything.
        expect(yield* asked(requestKey)).toBeUndefined();
        const attempts = yield* Effect.all(
          [
            Effect.result(admit(requestKey, 0, 8)),
            Effect.result(admit(requestKey, 1, 8)),
            Effect.result(admitWhole(requestKey)),
          ],
          { concurrency: 3 },
        );
        const won = attempts.map(Result.isSuccess);
        expect([
          [true, true, false],
          [false, false, true],
        ]).toContainEqual(won);
        for (const attempt of attempts) {
          if (Result.isFailure(attempt)) {
            expect(attempt.failure).toMatchObject({ code: 'idempotency_conflict' });
          }
        }
        expect(yield* asked(requestKey)).toBe(won[2] === true ? 1 : 8);
        const conflicting = won[2] === true ? admit(requestKey, 2, 8) : admitWhole(requestKey);
        expect(yield* conflicting.pipe(Effect.flip)).toMatchObject({ code: 'idempotency_conflict' });
      }
      const cuts = Map.groupBy(
        yield* rows,
        ({ idempotencyDigest, requestDigest }) => requestDigest ?? idempotencyDigest,
      );
      expect(cuts.size).toBe(4);
      for (const parts of cuts.values()) {
        expect(new Set(parts.map(({ requestParts }) => requestParts)).size).toBe(1);
      }
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make), withStandInDatabaseClock),
  );

  suite.effect('records one refusal when a part is refused twice at once', () =>
    Effect.gen(function* concurrentRefusals() {
      const { refuse, rows } = yield* makeFixture();
      const [left, right] = yield* Effect.all([refuse('twice', 1, 2), refuse('twice', 1, 2)], { concurrency: 2 });
      expect(left.jobId).toBe(right.jobId);
      expect([left.inserted, right.inserted].filter(Boolean)).toHaveLength(1);
      expect(yield* rows).toHaveLength(1);
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make), withStandInDatabaseClock),
  );

  suite.effect('keeps text, half a request part and a plan out of a refusal in the database itself', () =>
    Effect.gen(function* guardedRefusal() {
      const { admin, admit, refuse } = yield* makeFixture();
      const refused = yield* refuse('stored', 1, 2);
      const admitted = yield* admit('stored', 0, 2);
      const change = (jobId: string, set: ReturnType<typeof sql>) =>
        admin.execute(sql`update symmy_integration.import_jobs set ${set} where job_id = ${jobId}`).pipe(
          Effect.exit,
          Effect.map(({ _tag }) => _tag),
        );
      for (const set of [
        sql`refusal = '{"status":"denied"}'`,
        sql`refusal = '{"reason":"privacy_use_refused"}'`,
        sql`refusal = '{"reason":"Jana Nováková, Praha","status":"denied"}'`,
        sql`refusal = '{"detail":"x","reason":"privacy_use_refused","status":"denied"}'`,
        sql`refusal = '{"status":"accepted_change"}'`,
        sql`refused_items = null`,
        sql`refused_items = 0`,
        sql`request_digest = null`,
        sql`request_parts = null`,
      ]) {
        expect(yield* change(refused.jobId, set)).toBe('Failure');
      }
      expect(yield* change(refused.jobId, sql`refusal = '{"status":"invalid"}'`)).toBe('Success');
      expect(yield* change(admitted.jobId, sql`refusal = '{"status":"invalid"}', refused_items = 1`)).toBe('Failure');
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make), withStandInDatabaseClock),
  );
});

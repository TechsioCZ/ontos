import { randomUUID } from 'node:crypto';

import { findPostgresFailure } from '@app/core-runtime';
import { eq, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { DateTime, Deferred, Effect, Exit, Fiber, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import {
  CreateRulePayloadSchema,
  CreateRuleRevisionPayloadSchema,
  EndApplicabilityBindingPayloadSchema,
  RetireRulePayloadSchema,
} from '../../shared/actions/policy-administration.ts';
import { AssortmentConfigurationRequestSchema } from '../../shared/domain/governed-read-contracts.ts';
import {
  applicabilityBindingEndFacts,
  applicabilityBindings,
  assortmentRelations,
  ruleRetirementFacts,
  ruleRevisions,
  stableRules,
} from '../../src/database/schema.ts';
import { assortmentConfigurationReadSourceForScope } from '../../src/services/governed-configuration-read.service.ts';
import {
  assortmentMeaningFingerprint,
  assortmentPolicyPersistenceForScope,
  bindingRef,
  stableRuleRef,
} from '../../src/services/policy-administration.service.ts';
import { assortmentPolicyRecords } from '../../src/services/policy-records.repository.ts';
import { guestVisibilityFixture } from '../support/guest-visibility-fixture.ts';
import type { GuestVisibilityFixture } from '../support/guest-visibility-fixture.ts';

/*
 * The policy owner routines under the shared runtime role: what the database itself refuses, whichever caller asks.
 * The administrative connection only inspects the stored rows.
 */

const attribution = { provenanceRef: 'test:policy-routines', reason: 'Policy routine proof' };

const databases = Effect.gen(function* policyRoutineDatabases() {
  const { admin, runtime } = yield* testDatabaseClients;
  return {
    admin: yield* makeTestDatabaseFromClient(admin, assortmentRelations),
    runtime: yield* makeTestDatabaseFromClient(runtime, coreRelations),
  };
});

const attributedTo = (writer: GuestVisibilityFixture) => ({
  actionInvocationId: randomUUID(),
  actorPrincipalId: writer.scope.principalId,
  tenantId: writer.tenantId,
});

const rulePayload = (stableCode: string) =>
  Schema.decodeUnknownSync(CreateRulePayloadSchema)({
    ...attribution,
    effect: 'ALLOW',
    purpose: 'VISIBILITY',
    selector: { kind: 'ALL' },
    stableCode,
  });

const createRule = (writer: GuestVisibilityFixture, stableCode: string) =>
  writer.asRuntime((transaction) =>
    assortmentPolicyPersistenceForScope(transaction, writer.scope).createRule({
      ...rulePayload(stableCode),
      ...attributedTo(writer),
    }),
  );

const appendRevision = (writer: GuestVisibilityFixture, stableRuleId: string) =>
  writer.asRuntime((transaction) =>
    assortmentPolicyPersistenceForScope(transaction, writer.scope).createRuleRevision({
      ...Schema.decodeUnknownSync(CreateRuleRevisionPayloadSchema)({
        ...attribution,
        effect: 'DENY',
        expectedLatestRevision: 1,
        purpose: 'VISIBILITY',
        selector: { kind: 'ALL' },
        stableRuleRef: stableRuleRef(writer.tenantId, stableRuleId),
      }),
      ...attributedTo(writer),
    }),
  );

const storedBinding = Effect.fn('PolicyRoutinesTest.storedBinding')(function* storedBinding(bindingId: string) {
  const { admin } = yield* databases;
  const [row] = yield* admin
    .select()
    .from(applicabilityBindings)
    .where(eq(applicabilityBindings.applicabilityBindingId, bindingId));
  return row ?? (yield* Effect.die(new Error('Expected the stored Binding')));
});

const endBinding = Effect.fn('PolicyRoutinesTest.endBinding')(function* endBinding(
  writer: GuestVisibilityFixture,
  bindingId: string,
) {
  const row = yield* storedBinding(bindingId);
  const end = Schema.decodeUnknownSync(EndApplicabilityBindingPayloadSchema)({
    ...attribution,
    applicabilityBindingRef: bindingRef(writer.tenantId, bindingId),
    effectiveAt: '2020-02-01T00:00:00.000Z',
    expectedBasisFingerprint: assortmentMeaningFingerprint({
      bindingKind: row.bindingKind,
      channelResourceId: row.channelResourceId,
      customerGroupResourceId: row.customerGroupResourceId,
      effectiveFrom: DateTime.formatIso(DateTime.makeUnsafe(row.effectiveFrom)),
      marketResourceId: row.marketResourceId,
      ruleRevisionId: row.ruleRevisionId,
      storefrontResourceId: row.storefrontResourceId,
      subjectKind: row.subjectKind,
      subjectResourceId: row.subjectResourceId,
    }),
  });
  return yield* writer.asRuntime((transaction) =>
    assortmentPolicyPersistenceForScope(transaction, writer.scope).endBinding({
      ...end,
      ...attributedTo(writer),
      legalEntityId: writer.legalEntityId,
    }),
  );
});

/** The SQLSTATE one statement fails with under the runtime role, inside the stated session scope. */
const refusalOf = Effect.fn('PolicyRoutinesTest.refusalOf')(function* refusalOf(
  scope: Readonly<{ legalEntityId: string; tenantId: string }> | undefined,
  statement: SQL,
) {
  const { runtime } = yield* databases;
  const exit = yield* Effect.exit(
    runtime.transaction((transaction) =>
      Effect.gen(function* underSessionScope() {
        if (scope !== undefined) {
          yield* transaction.execute(
            sql`select set_config('ontos.tenant_id', ${scope.tenantId}, true), set_config('ontos.legal_entity_id', ${scope.legalEntityId}, true)`,
          );
        }
        yield* transaction.execute(statement);
      }),
    ),
  );
  return Exit.isFailure(exit)
    ? Option.getOrUndefined(findPostgresFailure(exit.cause))?.code
    : 'the statement succeeded';
});

const tenantRoutines = (tenantId: string) => [
  sql`select * from assortment.find_policy_stable_rule(${tenantId}::uuid, '{}'::jsonb)`,
  sql`select * from assortment.find_policy_rule_revision(${tenantId}::uuid, '{}'::jsonb)`,
  sql`select * from assortment.find_policy_rule_retirement(${tenantId}::uuid, '{}'::jsonb)`,
  sql`select * from assortment.append_policy_stable_rule(${tenantId}::uuid, '{}'::jsonb)`,
  sql`select * from assortment.append_policy_rule_revision(${tenantId}::uuid, '{}'::jsonb)`,
  sql`select * from assortment.append_policy_rule_retirement(${tenantId}::uuid, '{}'::jsonb)`,
];

const companyRoutines = (tenantId: string, legalEntityId: string) => [
  sql`select * from assortment.find_policy_binding(${tenantId}::uuid, ${legalEntityId}::uuid, '{}'::jsonb)`,
  sql`select * from assortment.find_policy_binding_end(${tenantId}::uuid, ${legalEntityId}::uuid, '{}'::jsonb)`,
  sql`select * from assortment.append_policy_binding(${tenantId}::uuid, ${legalEntityId}::uuid, '{}'::jsonb)`,
  sql`select * from assortment.append_policy_binding_end(${tenantId}::uuid, ${legalEntityId}::uuid, '{}'::jsonb)`,
];

it.live('refuses a policy routine outside its session scope and keeps every policy table closed', () =>
  Effect.gen(function* routineScopeAndTables() {
    const scope = { legalEntityId: randomUUID(), tenantId: randomUUID() };
    const foreign = randomUUID();
    const mismatched = [
      ...tenantRoutines(foreign).map((statement) => refusalOf(scope, statement)),
      ...companyRoutines(foreign, scope.legalEntityId).map((statement) => refusalOf(scope, statement)),
      ...companyRoutines(scope.tenantId, foreign).map((statement) => refusalOf(scope, statement)),
      ...tenantRoutines(scope.tenantId).map((statement) => refusalOf(undefined, statement)),
      ...companyRoutines(scope.tenantId, scope.legalEntityId).map((statement) => refusalOf(undefined, statement)),
    ];
    expect(yield* Effect.all(mismatched, { concurrency: 1 })).toEqual(mismatched.map(() => '42501'));

    const direct = [
      stableRules,
      ruleRevisions,
      ruleRetirementFacts,
      applicabilityBindings,
      applicabilityBindingEndFacts,
    ]
      .flatMap((table) => [sql`select 1 from ${table} limit 1`, sql`delete from ${table}`])
      .map((statement) => refusalOf(scope, statement));
    expect(yield* Effect.all(direct, { concurrency: 1 })).toEqual(direct.map(() => '42501'));
  }),
);

it.live('reaches only the policy of its own Tenant and company, and keeps ended and retired records final', () =>
  Effect.gen(function* isolationAndLifecycle() {
    const { runtime } = yield* databases;
    const owner = guestVisibilityFixture({ runtime });
    const otherCompany = guestVisibilityFixture({ runtime }, { tenantId: owner.tenantId });
    const otherTenant = guestVisibilityFixture({ runtime });
    const stableCode = `routines.${randomUUID()}`;
    const created = yield* createRule(owner, stableCode);
    if (!('stableRuleId' in created)) {
      return yield* Effect.die(new Error('Expected a new Rule'));
    }
    const { bindingId } = yield* owner.bind({ effect: 'ALLOW' });

    // Another company of the Tenant reaches neither the Binding nor a way to end it.
    expect(yield* endBinding(otherCompany, bindingId)).toEqual({ kind: 'not_found' });
    const { resource } = Schema.decodeUnknownSync(AssortmentConfigurationRequestSchema)({
      resource: bindingRef(owner.tenantId, bindingId),
    });
    const readBy = (reader: GuestVisibilityFixture) =>
      Effect.exit(
        reader.asRuntime((transaction) =>
          assortmentConfigurationReadSourceForScope(transaction, reader.scope).resolve(resource, reader.scope),
        ),
      );
    expect(Exit.isSuccess(yield* readBy(owner))).toBe(true);
    expect(Exit.isFailure(yield* readBy(otherCompany))).toBe(true);
    expect(Exit.isFailure(yield* readBy(otherTenant))).toBe(true);
    // Another Tenant finds no Rule under this identity.
    expect(yield* appendRevision(otherTenant, created.stableRuleId)).toEqual({ kind: 'not_found' });

    // The append routine takes no fixture scope version: a stated one is not stored.
    const stated = {
      actionInvocationId: randomUUID(),
      actorPrincipalId: owner.scope.principalId,
      bindingKind: 'SHARED',
      channelResourceId: 'B2C',
      customerGroupResourceId: null,
      effectiveFrom: DateTime.makeUnsafe('2020-01-01T00:00:00.000Z'),
      fixtureScopeVersion: 'C14_CANONICAL_V1',
      idempotencyKey: randomUUID(),
      marketResourceId: null,
      ...attribution,
      ruleRevisionId: created.initialRuleRevisionId,
      storefrontResourceId: null,
      subjectKind: null,
      subjectResourceId: null,
    };
    const appended = Option.getOrThrow(
      yield* owner.asRuntime((transaction) => assortmentPolicyRecords(transaction).appendBinding(stated)),
    );
    expect((yield* storedBinding(appended.applicabilityBindingId)).fixtureScopeVersion).toBeNull();

    // An ended Binding stays ended, and a retired Rule takes neither a Revision nor a Binding.
    expect(yield* endBinding(owner, bindingId)).toEqual({ ended: true });
    expect(yield* endBinding(owner, bindingId)).toEqual({ kind: 'lifecycle_conflict' });
    const retired = yield* owner.asRuntime((transaction) =>
      assortmentPolicyPersistenceForScope(transaction, owner.scope).retireRule({
        ...Schema.decodeUnknownSync(RetireRulePayloadSchema)({
          ...attribution,
          effectiveAt: '2020-03-01T00:00:00.000Z',
          expectedBasisFingerprint: assortmentMeaningFingerprint({
            latestRevisionId: created.initialRuleRevisionId,
            latestRevisionNumber: 1,
            retired: false,
            stableCode,
          }),
          stableRuleRef: stableRuleRef(owner.tenantId, created.stableRuleId),
        }),
        ...attributedTo(owner),
      }),
    );
    expect(retired).toEqual({ retired: true });
    expect(yield* appendRevision(owner, created.stableRuleId)).toEqual({ conflict: 'LIFECYCLE', kind: 'conflict' });
    return yield* Effect.void;
  }),
);

/** Whether some statement of this database is waiting on a lock inside the named routine. */
const waitingOn = Effect.fn('PolicyRoutinesTest.waitingOn')(function* waitingOn(routine: string) {
  const { admin } = yield* databases;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const [row] = yield* admin.execute<{ readonly waiting: boolean }>(
      sql`select exists(select 1 from pg_stat_activity as activity
            where activity.datname = current_database() and cardinality(pg_blocking_pids(activity.pid)) > 0
              and position(${routine} in activity.query) > 0) as waiting`,
      'objects',
    );
    if (row?.waiting === true) {
      return true;
    }
    yield* Effect.sleep('25 millis');
  }
  return false;
});

it.live('answers the unique constraint a routine append violates as its policy conflict', () =>
  Effect.scoped(
    Effect.gen(function* concurrentBusinessCode() {
      const { runtime } = yield* databases;
      const writer = guestVisibilityFixture({ runtime });
      const stableCode = `routines.${randomUUID()}`;
      const appended = yield* Deferred.make<boolean>();
      const release = yield* Deferred.make<boolean>();

      // The first writer holds its uncommitted code, so the second one passes the lookup and meets the constraint.
      const first = yield* writer
        .asRuntime((transaction) =>
          assortmentPolicyPersistenceForScope(transaction, writer.scope)
            .createRule({ ...rulePayload(stableCode), ...attributedTo(writer) })
            .pipe(
              Effect.tap(() => Deferred.succeed(appended, true)),
              Effect.tap(() => Deferred.await(release)),
            ),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(appended);
      // Its aborted transaction rolls back, as a failing Action does.
      const second = yield* writer
        .asRuntime((transaction) =>
          assortmentPolicyPersistenceForScope(transaction, writer.scope)
            .createRule({ ...rulePayload(stableCode), ...attributedTo(writer) })
            .pipe(Effect.flatMap((outcome) => Effect.fail(outcome))),
        )
        .pipe(Effect.flip, Effect.forkScoped);
      expect(yield* waitingOn('append_policy_stable_rule')).toBe(true);
      yield* Deferred.succeed(release, true);

      expect(yield* Fiber.join(first)).toMatchObject({ created: true });
      expect(yield* Fiber.join(second)).toEqual({ conflict: 'BUSINESS_CODE', kind: 'conflict' });
    }),
  ),
);

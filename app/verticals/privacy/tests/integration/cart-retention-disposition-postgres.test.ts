import { loadDatabaseConnectionPair } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { CART_RECORD_CONTENT_SCOPE_REF_BY_NAME } from '@app/privacy-contracts/domain/cart-record-content-scopes';
import { NodeCrypto } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { eq, sql } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { DateTime, Effect, Layer, Redacted } from 'effect';
import { expect, it } from 'effect-rstest';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';

import { APP_DATABASE_IDENTITY_ENROLLMENT } from '../../../../database/identity-enrollment.ts';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { RetentionDispositionAuthorityGovernedLive } from '../../src/actions/privacy-retention-disposition-authority.ts';
import {
  recordDispositionDecisionFromAuthoritativeEvaluation,
  recordDispositionDecisionServicesFor,
} from '../../src/actions/record-disposition-decision.action.ts';
import {
  dispositionDecisions,
  legalHolds,
  privacyRelations,
  retentionEvaluationWork,
  retentionRules,
} from '../../src/database/schema.ts';
import type { privacyOperationRepositoryForScope } from '../../src/persistence/privacy-operation-postgres-repository.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E29 #1978 / #1781 part B against a real PostgreSQL: the Cart's Record Content Scopes are decided from a governed
 * Retention Rule and the Legal Holds that cover them, through the real evaluation routine and repository.
 *
 * TEST-ONLY: the rules below are fabricated by this test for a local acceptance Tenant. No Retention Rule value exists in
 * the product; Privacy and legal supply them, and nothing here is reachable from production wiring.
 */

const tenantId = 'e8000000-0000-4000-8000-000000000001';
const legalEntityId = 'e8000000-0000-4000-8000-000000000002';
const principalId = 'e8000000-0000-4000-8000-000000000003';
const evaluatedAt = new Date('2026-09-14T12:00:00.000Z');
const asOf = '2026-09-14T13:00:00.000Z';
const itemsScope = CART_RECORD_CONTENT_SCOPE_REF_BY_NAME.ENCODED_CART;
const choicesScope = CART_RECORD_CONTENT_SCOPE_REF_BY_NAME.SELECTION_HISTORY;
const diagnosticsScope = CART_RECORD_CONTENT_SCOPE_REF_BY_NAME.DIAGNOSTICS;
const retainedScope = CART_RECORD_CONTENT_SCOPE_REF_BY_NAME.PRICE_CONFIRMATIONS;

const clientLive = Layer.unwrap(
  loadDatabaseConnectionPair().pipe(
    Effect.map((pair) => PgClient.layer({ maxConnections: 4, url: Redacted.make(pair.runtime.connectionString) })),
  ),
);
const runtimeClientLive = Layer.mergeAll(clientLive, NodeCrypto.layer).pipe(Layer.provide(Reactivity.layer));

const testRule = (ruleRef: string, contentScopeRef: string, dispositionOutcome: string) => ({
  applicability: 'PROSPECTIVE_ONLY',
  authorityRef: 'authority:test-only-cart-retention',
  businessStartAt: '2026-08-01T00:00:00Z',
  businessStartRef: 'business-event:test-only-cart-closed',
  contentScopeRef,
  controllerRef: 'controller:test-only',
  dispositionOutcome,
  effectiveFrom: '2026-01-01T00:00:00.000Z',
  effectiveTo: null,
  evidenceRefs: [`evidence:${ruleRef}:1`],
  policyRef: 'policy:test-only-cart-retention',
  policyVersion: 1,
  provenanceRef: `provenance:${ruleRef}:1`,
  retentionWindow: { durationDays: 30, kind: 'DURATION' },
  retroactiveApprovalRef: null,
  ruleRef,
  ruleVersion: 1,
  ruleVersionId: `rule-version:${ruleRef}:1`,
});

const testWork = (workRef: string, ruleRef: string, contentScopeRef: string, dispositionOutcome: string) => ({
  businessStartAt: '2026-08-01T00:00:00Z',
  businessStartRef: 'business-event:test-only-cart-closed',
  contentScopeRefs: [contentScopeRef],
  controllerRef: 'controller:test-only',
  dispositionOutcome,
  dueAt: '2026-08-31T00:00:00.000Z',
  evaluatedAt: null,
  evidenceRefs: [`evidence:${ruleRef}:1`],
  idempotencyRef: `idempotency:${workRef}`,
  policyRef: 'policy:test-only-cart-retention',
  policyVersion: 1,
  provenanceRef: `provenance:${ruleRef}:1`,
  ruleAuthorityRef: 'authority:test-only-cart-retention',
  ruleRef,
  ruleVersion: 1,
  ruleVersionId: `rule-version:${ruleRef}:1`,
  source: 'PERIODIC',
  status: 'PENDING',
  workRef,
});

const holdRecord = (holdRef: string, contentScopeRef: string) => ({
  actorPrincipalRef: 'principal:test-only',
  authorityKind: 'LEGAL_HOLD_AUTHORITY',
  authorityRef: 'authority:test-only-legal',
  contentScopeRefs: [contentScopeRef],
  controllerRef: 'controller:test-only',
  effectiveFrom: '2026-09-01T00:00:00.000Z',
  effectiveTo: '2026-10-01T00:00:00.000Z',
  evidenceRefs: [`evidence:${holdRef}`],
  holdRef,
  policyRef: 'policy:test-only-cart-retention',
  policyVersion: 1,
  provenanceRef: `provenance:${holdRef}`,
  reasonTypeRef: 'reason:legal-hold',
  reasonTypeVersion: 1,
  releaseConditionRef: null,
  releasedAt: null,
  releasedByPrincipalRef: null,
  releaseEvidenceRefs: [],
  releaseReasonRef: null,
  releaseRef: null,
  reviewDueAt: '2026-09-20T00:00:00.000Z',
  reviewedAt: null,
  reviewEvidenceRefs: [],
  reviewRef: `review:${holdRef}`,
});

const operational: OperationalScope = {
  authContextRef: 'cart-retention-test',
  authMethod: 'session',
  correlationId: 'cart-retention-test',
  legalEntityId,
  principalId,
  tenantId,
};

/**
 * The decision of one evaluation as the real Action takes it: its own services over the real repository, the authority
 * the production composition binds, its own clock fixed at the as-of time and the same validation before recording.
 */
const decideOn = Effect.fn('CartRetentionTest.decide')(function* decideOn(
  transaction: Parameters<typeof privacyOperationRepositoryForScope>[0],
  workRef: string,
  decisionRef: string,
  invocation: number,
) {
  const services = yield* recordDispositionDecisionServicesFor(transaction, operational);
  const actionInvocationId = `e8300000-0000-4000-8000-${invocation.toString().padStart(12, '0')}`;
  return yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(asOf))).pipe(
    Effect.andThen(
      recordDispositionDecisionFromAuthoritativeEvaluation(
        { request: { decisionRef, evaluationRef: workRef } },
        { actionInvocationId, scope: operational, services },
      ),
    ),
    withStandInDatabaseClock,
    Effect.provideContext(yield* Layer.build(TestClock.layer())),
  );
}, Effect.scoped);

const cartRetentionPostgresScenario = Effect.scoped(
  Effect.gen(function* cartRetentionPostgres() {
    const connections = yield* loadDatabaseConnectionPair();
    const adminPool = yield* makeTestPgClient(connections.admin.connectionString);
    const runtimePool = yield* makeTestPgClient(connections.runtime.connectionString);
    const admin = yield* makeTestDatabaseFromClient(adminPool, privacyRelations);
    const runtime = yield* makeTestDatabaseFromClient(runtimePool, privacyRelations);
    const database = yield* makeWithDefaults({ relations: privacyRelations });

    const cleanup = () =>
      admin.transaction((transaction) =>
        Effect.gen(function* cleanFixtures() {
          yield* transaction.execute(sql`set local session_replication_role = 'replica'`);
          yield* transaction.delete(dispositionDecisions).where(eq(dispositionDecisions.tenantId, tenantId));
          yield* transaction.delete(retentionEvaluationWork).where(eq(retentionEvaluationWork.tenantId, tenantId));
          yield* transaction.delete(legalHolds).where(eq(legalHolds.tenantId, tenantId));
          yield* transaction.delete(retentionRules).where(eq(retentionRules.tenantId, tenantId));
        }),
      );
    yield* cleanup();
    yield* Effect.addFinalizer(() => cleanup().pipe(Effect.orDie));

    const bind = (suffix: string, contentScopeRef: string, outcome: string, invocation: number) =>
      Effect.gen(function* bindRule() {
        const ruleRef = `retention:test-only-cart-${suffix}`;
        const workRef = `retention-work:test-only-cart-${suffix}`;
        yield* admin.insert(retentionRules).values({
          actionInvocationId: `e8200000-0000-4000-8000-${invocation.toString().padStart(12, '0')}`,
          contentScopeRef,
          effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
          legalEntityId,
          ruleRecord: testRule(ruleRef, contentScopeRef, outcome),
          ruleRef,
          ruleVersion: 1,
          tenantId,
        });
        yield* admin.insert(retentionEvaluationWork).values({
          dueAt: new Date('2026-08-31T00:00:00.000Z'),
          idempotencyRef: `idempotency:${workRef}`,
          legalEntityId,
          ruleRef,
          ruleVersion: 1,
          status: 'PENDING',
          tenantId,
          workRecord: testWork(workRef, ruleRef, contentScopeRef, outcome),
          workRef,
        });
        return workRef;
      });
    const process = (workRef: string, messageId: string) =>
      runtime.transaction((transaction) =>
        Effect.gen(function* evaluate() {
          yield* transaction.execute(
            sql`select set_config('ontos.tenant_id', ${tenantId}, true),
                         set_config('ontos.legal_entity_id', ${legalEntityId}, true)`,
            'objects',
          );
          return yield* transaction.execute<{ readonly status: string }>(
            sql`select * from privacy.process_retention_evaluation_work(
                ${tenantId}::uuid, ${legalEntityId}::uuid, ${workRef}::text, ${messageId}::uuid, ${evaluatedAt}::timestamptz
              )`,
            'objects',
          );
        }),
      );
    const decide = (workRef: string, decisionRef: string, invocation: number) =>
      database.transaction((transaction) =>
        installOperationalScope(transaction, operational, APP_DATABASE_IDENTITY_ENROLLMENT).pipe(
          Effect.flatMap((executor) => decideOn(executor, workRef, decisionRef, invocation)),
        ),
      );

    // the content scope is evaluated from its rule and decided DELETE; the decision is recorded, never an execution
    const itemsWork = yield* bind('items', itemsScope, 'DELETE', 1);
    yield* process(itemsWork, 'e8100000-0000-4000-8000-000000000001');
    const recorded = yield* decide(itemsWork, 'decision:test-only-cart-items', 1);
    expect(recorded).toMatchObject({ contentScopeRefs: [itemsScope], outcome: 'DELETE' });

    // a Legal Hold covers the diagnostics: the content above was decided, a destructive decision over it is a conflict
    const diagnosticsWork = yield* bind('diagnostics', diagnosticsScope, 'DELETE', 2);
    yield* admin.insert(legalHolds).values({
      actionInvocationId: 'e8200000-0000-4000-8000-000000000090',
      effectiveFrom: new Date('2026-09-01T00:00:00.000Z'),
      effectiveTo: new Date('2026-10-01T00:00:00.000Z'),
      holdRecord: holdRecord('hold:test-only-cart-diagnostics', diagnosticsScope),
      holdRef: 'hold:test-only-cart-diagnostics',
      legalEntityId,
      recordedAt: new Date('2026-09-10T00:00:00.000Z'),
      tenantId,
    });
    yield* process(diagnosticsWork, 'e8100000-0000-4000-8000-000000000002');
    const held = yield* Effect.flip(decide(diagnosticsWork, 'decision:test-only-cart-diagnostics', 2));
    expect(held).toMatchObject({
      code: 'privacy_operation_conflict',
      reason: 'Disposition Decision requires no current Retention Exception or Legal Hold',
    });

    // keeping what a hold protects is no decision of the rule either: the evaluation is refused until the hold ends
    const retainedWork = yield* bind('retained', retainedScope, 'RETAIN', 4);
    yield* admin.insert(legalHolds).values({
      actionInvocationId: 'e8200000-0000-4000-8000-000000000091',
      effectiveFrom: new Date('2026-09-01T00:00:00.000Z'),
      effectiveTo: new Date('2026-10-01T00:00:00.000Z'),
      holdRecord: holdRecord('hold:test-only-cart-retained', retainedScope),
      holdRef: 'hold:test-only-cart-retained',
      legalEntityId,
      recordedAt: new Date('2026-09-10T00:00:00.000Z'),
      tenantId,
    });
    yield* process(retainedWork, 'e8100000-0000-4000-8000-000000000003');
    const retained = yield* Effect.flip(decide(retainedWork, 'decision:test-only-cart-retained', 4));
    expect(retained).toMatchObject({
      code: 'privacy_operation_conflict',
      reason: 'Disposition Decision requires no current Retention Exception or Legal Hold',
    });

    // neither refusal recorded a decision
    const decisions = yield* admin
      .select({ ref: dispositionDecisions.decisionRef })
      .from(dispositionDecisions)
      .where(eq(dispositionDecisions.tenantId, tenantId));
    expect(decisions.map(({ ref }) => ref)).toEqual(['decision:test-only-cart-items']);

    // a Cart scope with no governed rule has no evaluation at all: nothing can be decided for it
    const unbound = yield* Effect.flip(decide(`retention-work:test-only-cart-${choicesScope}`, 'decision:unbound', 3));
    expect(unbound).toMatchObject({
      code: 'privacy_operation_not_found',
      reason: 'The requested Retention Evaluation was not found',
    });
    expect(unbound).toBeDefined();
  }),
);

it.layer(Layer.mergeAll(runtimeClientLive, RetentionDispositionAuthorityGovernedLive), { excludeTestServices: true })(
  (suite) => {
    suite.effect(
      'decides Cart content from the governed rule and holds, and nothing without a rule (#1978)',
      () => cartRetentionPostgresScenario,
    );
  },
);

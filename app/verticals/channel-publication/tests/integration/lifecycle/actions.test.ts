import { NodeCrypto } from '@effect/platform-node';
import { createActionCollector, getActionHandler, getActionServiceFactory } from '@app/core-runtime/testing/actions';
import { Layer, Effect, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { RevisionNotIssuable, RevisionUnknown, TargetUnknown } from '../../../shared/lifecycle-errors.ts';
import { mapIssueRevisionActionProblem } from '../../../api/issue-revision-action-problems.ts';
import { mapWithdrawTargetActionProblem } from '../../../api/withdraw-target-action-problems.ts';
import {
  IssueRevisionPayloadSchema,
  IssueRevisionResultSchema,
  WithdrawTargetPayloadSchema,
  WithdrawTargetResultSchema,
} from '../../../shared/action-contracts.ts';
import { issueRevisionAction } from '../../../src/actions/issue-revision.action.ts';
import { withdrawTargetAction } from '../../../src/actions/withdraw-target.action.ts';
import {
  artifactOf,
  builtOf,
  makeLifecycleWorld,
  scopeFor,
  startedAttempt,
  textBytes,
} from '../../support/lifecycle-world.fixture.ts';
import type { LifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import { uuid } from '../../support/schema-world.fixture.ts';
import type { SeededTarget } from '../../support/schema-world.fixture.ts';
import { standInDatabaseClock } from '../../support/trusted-clock.ts';

/*
 * The two lifecycle Actions executed as Core executes them: the registered handler and the registered service
 * factory, over a real Tenant transaction on PostgreSQL, with Core's own collector gathering the domain events and the
 * outbox messages the handler asks for. What is not run here is the HTTP transport, the authorization gate and Core's
 * idempotency store: those are Core's and are proven by its tests with scripted boundaries. The module's own part is
 * the handler's decisions, the result and error shapes and the messages it emits.
 */

const S = '"channel_publication"';
const MODULE_KEY = 'commerce.channel-publication';
/** The principal the lifecycle test world installs as the caller of every Action. */
const CALLER_PRINCIPAL = '00000000-0000-4000-8000-0000000000d6';
const WITHDRAWAL_TOPIC = 'commerce.channel-publication.withdrawal-requested.v1';

/** A failure other than the one a test expects is a test failure. */
const unexpected = (failure: { readonly _tag: string }) => `Unexpected failure: ${failure._tag}`;
const isRevisionNotIssuable = Schema.is(RevisionNotIssuable);
const isRevisionUnknown = Schema.is(RevisionUnknown);
const isTargetUnknown = Schema.is(TargetUnknown);
const decodeIssueResult = Schema.decodeUnknownEffect(IssueRevisionResultSchema);
const decodeWithdrawResult = Schema.decodeUnknownEffect(WithdrawTargetResultSchema);

/** The registered handler of an Action with the registered service factory, one Tenant transaction, one collector. */
const runIssue = (world: LifecycleWorld, tenantId: string, payload: typeof IssueRevisionPayloadSchema.Encoded) =>
  world.inTenant(tenantId, (transaction) =>
    Effect.gen(function* handleIssue() {
      const scope = yield* scopeFor(tenantId);
      const services = yield* getActionServiceFactory(issueRevisionAction)(transaction, scope, 'test');
      const collector = createActionCollector(
        issueRevisionAction.descriptor.domainEvents,
        MODULE_KEY,
        issueRevisionAction.descriptor.accessEvidencePolicy,
      );
      const decoded = yield* Schema.decodeUnknownEffect(IssueRevisionPayloadSchema)(payload).pipe(Effect.orDie);
      const result = yield* getActionHandler(issueRevisionAction)(decoded, {
        ...collector,
        actionInvocationId: yield* uuid,
        compositionRevision: 'test',
        scope,
        services,
      });
      return { events: collector.snapshot(), result };
    }),
  );

const runWithdraw = (world: LifecycleWorld, tenantId: string, payload: typeof WithdrawTargetPayloadSchema.Encoded) =>
  world.inTenant(tenantId, (transaction) =>
    Effect.gen(function* handleWithdraw() {
      const scope = yield* scopeFor(tenantId);
      const services = yield* getActionServiceFactory(withdrawTargetAction)(transaction, scope, 'test');
      const collector = createActionCollector(
        withdrawTargetAction.descriptor.domainEvents,
        MODULE_KEY,
        withdrawTargetAction.descriptor.accessEvidencePolicy,
      );
      const decoded = yield* Schema.decodeUnknownEffect(WithdrawTargetPayloadSchema)(payload).pipe(Effect.orDie);
      const result = yield* getActionHandler(withdrawTargetAction)(decoded, {
        ...collector,
        actionInvocationId: yield* uuid,
        compositionRevision: 'test',
        scope,
        services,
      });
      return { events: collector.snapshot(), result };
    }),
  );

const stageOne = Effect.fnUntraced(function* stageOne(world: LifecycleWorld, target: SeededTarget) {
  const attempt = yield* startedAttempt(world, target);
  const outcome = yield* builtOf([yield* artifactOf('sitemap.xml', 'SITEMAP_INDEX', textBytes('<sitemapindex/>'))]);
  const staged = yield* world.inTenant(target.tenantId, (transaction) =>
    world.services(transaction).staging.stage({
      attemptId: attempt.attemptId,
      contextVerified: true,
      fencingToken: attempt.fencingToken,
      outcome,
    }),
  );
  if (Predicate.isTagged(staged, 'NotStaged')) {
    return yield* Effect.die(`Expected a staged candidate, got ${staged.reason}`);
  }
  return staged.revisionId;
});

it.layer(Layer.merge(NodeCrypto.layer, standInDatabaseClock), { excludeTestServices: true })(
  'Channel Publication lifecycle: the two Actions',
  (suite) => {
    suite.effect(
      'issue-revision issues a staged revision, answers a repeat from the stored fact and maps its refusals',
      () =>
        Effect.scoped(
          Effect.gen(function* verifyIssueAction() {
            const world = yield* makeLifecycleWorld;
            const target = yield* world.seedTarget('SITEMAP');
            const first = yield* stageOne(world, target);
            const issued = yield* runIssue(world, target.tenantId, { revisionId: first });
            // The result is one the Action's result schema accepts, and issuing emits nothing: no worker is asked.
            const decoded = yield* decodeIssueResult(issued.result);
            expect(decoded).toMatchObject({ outcome: 'ISSUED', revisionId: first, stillPublished: true });
            expect(issued.events.outboxMessages).toEqual([]);
            // The repeat of the same call answers from the issuance that took effect and writes no second one.
            const repeat = yield* runIssue(world, target.tenantId, { revisionId: first });
            expect(yield* decodeIssueResult(repeat.result)).toMatchObject({
              issuanceId: decoded.issuanceId,
              outcome: 'ALREADY_ISSUED',
              stillPublished: true,
            });
            const issuances = yield* world.select(
              Schema.Struct({ n: Schema.Number }),
              `SELECT count(*)::int AS n FROM ${S}.issuance WHERE target_id = $1`,
              [target.targetId],
            );
            expect(issuances[0]?.n).toBe(1);
            // A refusal carries every reason and maps to one problem; an unknown revision maps to another.
            const second = yield* stageOne(world, target);
            const refused = yield* runIssue(world, target.tenantId, { revisionId: second }).pipe(
              Effect.flip,
              Effect.filterOrFail(isRevisionNotIssuable, unexpected),
              Effect.orDie,
            );
            expect(refused.reasons).toContain('PUBLISHED_REVISION_CHANGED');
            expect(mapIssueRevisionActionProblem(refused)).toMatchObject({ status: 409 });
            const unknown = yield* runIssue(world, target.tenantId, { revisionId: yield* uuid }).pipe(
              Effect.flip,
              Effect.filterOrFail(isRevisionUnknown, unexpected),
              Effect.orDie,
            );
            expect(mapIssueRevisionActionProblem(unknown)).toMatchObject({ status: 404 });
          }),
        ),
    );

    suite.effect(
      'withdraw-target withdraws once, announces the withdrawal through the outbox and repeats without a new message',
      () =>
        Effect.scoped(
          Effect.gen(function* verifyWithdrawAction() {
            const world = yield* makeLifecycleWorld;
            const target = yield* world.seedTarget('SITEMAP');
            const first = yield* runWithdraw(world, target.tenantId, { activationEpoch: 1, targetId: target.targetId });
            const decoded = yield* decodeWithdrawResult(first.result);
            expect(decoded).toMatchObject({ activationEpoch: 1, outcome: 'WITHDRAWN' });
            // One domain event and one outbox message, naming the withdrawal and its epoch for the confirming worker.
            expect(first.events.domainEvents).toHaveLength(1);
            expect(first.events.outboxMessages).toHaveLength(1);
            expect(first.events.outboxMessages[0]?.message).toMatchObject({
              payloadJson: {
                data: { activationEpoch: 1, targetId: target.targetId, withdrawalId: decoded.withdrawalId },
              },
              producerModuleKey: MODULE_KEY,
              topic: WITHDRAWAL_TOPIC,
            });
            // The principal that called is the one recorded as the actor of the withdrawal.
            const recorded = yield* world.select(
              Schema.Struct({ requested_by_principal_id: Schema.String }),
              `SELECT requested_by_principal_id::text FROM ${S}.withdrawal WHERE target_id = $1`,
              [target.targetId],
            );
            expect(recorded[0]?.requested_by_principal_id).toBe(CALLER_PRINCIPAL);
            const again = yield* runWithdraw(world, target.tenantId, { activationEpoch: 1, targetId: target.targetId });
            expect(yield* decodeWithdrawResult(again.result)).toMatchObject({
              outcome: 'ALREADY_WITHDRAWN',
              withdrawalId: decoded.withdrawalId,
            });
            expect(again.events.outboxMessages).toEqual([]);
            const stale = yield* runWithdraw(world, target.tenantId, { activationEpoch: 2, targetId: target.targetId });
            expect(yield* decodeWithdrawResult(stale.result)).toEqual({
              outcome: 'NOT_WITHDRAWN',
              reason: 'EPOCH_NOT_REACHED',
            });
            expect(stale.events.outboxMessages).toEqual([]);
            const missing = yield* runWithdraw(world, target.tenantId, {
              activationEpoch: 1,
              targetId: yield* uuid,
            }).pipe(Effect.flip, Effect.filterOrFail(isTargetUnknown, unexpected), Effect.orDie);
            expect(mapWithdrawTargetActionProblem(missing)).toMatchObject({ code: 'target_not_found', status: 404 });
          }),
        ),
    );
  },
);

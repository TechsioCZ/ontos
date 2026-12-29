import { loadModule, parseSync } from 'libpg-query';
import type { Node, TransactionStmtKind } from 'libpg-query';
import { Deferred, Effect, Fiber, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { attestOutboxWorkerHandlerContext } from '../../../../packages/core-runtime/src/outbox/definition.ts';
import {
  makeOutboxWorkerLegalEntityScopeFanout,
  makePostgresOutboxWorkerLegalEntityScopeBackend,
  OutboxWorkerLegalEntityScopeFanout,
} from '../../../../packages/core-runtime/src/outbox/legal-entity-scope-fanout.ts';
import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';
import { CommitmentProtectionEffectRequestSchema } from '../../shared/domain/commitment-protection.ts';
import { OutboxPayloadSchema } from '../../shared/outbox/commerce-inventory-commitment-protection-establishment-requested-v1.ts';
import { makeCommitmentProtectionEstablishmentExecutionService } from '../../src/services/commitment-protection.service.ts';
import {
  commitmentProtectionLedgerIntent,
  inventoryEffectLedgerId,
} from '../../src/services/inventory-effect-ledger.service.ts';
import {
  CommitmentProtectionEstablishmentExecution,
  handleExecuteCommitmentProtectionEstablishment,
} from '../../src/workers/execute-commitment-protection-establishment.worker.ts';
import { makeInMemoryInventoryEffectLedger } from '../support/inventory-effect-ledger.ts';
import { buildInventoryOwnerAcceptanceBindingCorrectionLineage } from '../support/inventory-owner-acceptance-binding-correction.ts';

const revision = 'a'.repeat(64);
const legalEntityId = '12111111-1111-4111-8111-111111111111';
const requestedAt = '2026-09-25T10:10:00.000Z';

const installsScope = (targets: readonly Node[]) =>
  targets.filter((target) => {
    const value = 'ResTarget' in target ? target.ResTarget.val : undefined;
    const name = value && 'FuncCall' in value ? value.FuncCall.funcname?.at(-1) : undefined;
    return name !== undefined && 'String' in name && name.String.sval === 'set_config';
  }).length === 2;

const hasSharedFence = (targets: readonly Node[]) => {
  for (const target of targets) {
    const value = 'ResTarget' in target ? target.ResTarget.val : undefined;
    if (!value || !('CaseExpr' in value)) {
      continue;
    }
    for (const branch of value.CaseExpr.args ?? []) {
      const call = 'CaseWhen' in branch ? branch.CaseWhen.result : undefined;
      const name = call && 'FuncCall' in call ? call.FuncCall.funcname?.at(-1) : undefined;
      if (name && 'String' in name && name.String.sval === 'pg_advisory_xact_lock_shared') {
        return true;
      }
    }
  }
  return false;
};

const protocolStatement = (statement: string) => {
  const stmt = parseSync(statement).stmts?.[0]?.stmt;
  const select = stmt && 'SelectStmt' in stmt ? stmt.SelectStmt : undefined;
  const source = select?.fromClause?.[0];
  return {
    relation: source && 'RangeVar' in source ? source.RangeVar : undefined,
    targets: select?.targetList ?? [],
    transaction: stmt && 'TransactionStmt' in stmt ? stmt.TransactionStmt.kind : undefined,
  };
};

const exerciseWorkerFence = (retirePreparedRelease: boolean) =>
  Effect.gen(function* exerciseNativeWorkerAdmission() {
    const lineage = yield* buildInventoryOwnerAcceptanceBindingCorrectionLineage;
    const request = yield* Schema.decodeUnknownEffect(CommitmentProtectionEffectRequestSchema)({
      confirmation: lineage.confirmation,
      effectId: 'commitment-protection:worker-release-fence',
      legalEntityId,
      mutationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      protectionRef: lineage.protection.ref,
      requestedAt,
      sourceActionInvocationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    });
    const { tenantId } = request.confirmation.ref;
    const ledger = makeInMemoryInventoryEffectLedger(requestedAt);
    yield* ledger.claim(tenantId, inventoryEffectLedgerId(request.effectId), commitmentProtectionLedgerIntent(request));
    const preparedCommitted = yield* Deferred.make<null>();
    const resumePreparedWorker = yield* Deferred.make<null>();
    yield* Effect.promise(() => loadModule());
    const events: (TransactionStmtKind | 'admission' | 'shared-fence')[] = [];
    let activeRevision = revision;
    let transactionOpen = false;
    let admissions = 0;
    let commits = 0;
    let authorityCalls = 0;
    const database = yield* makeTestDatabase((statement) =>
      Effect.gen(function* executeNativePostgresProtocol() {
        const { relation, targets, transaction } = protocolStatement(statement);
        if (transaction) {
          events.push(transaction);
        }
        if (transaction === 'TRANS_STMT_BEGIN' || transaction === 'TRANS_STMT_START') {
          transactionOpen = true;
        }
        if (transaction === 'TRANS_STMT_COMMIT' || transaction === 'TRANS_STMT_ROLLBACK') {
          transactionOpen = false;
        }
        if (transaction === 'TRANS_STMT_COMMIT') {
          commits += 1;
          if (commits === 1 && retirePreparedRelease) {
            yield* Deferred.succeed(preparedCommitted, null);
            yield* Deferred.await(resumePreparedWorker);
          }
        }
        if (hasSharedFence(targets)) {
          events.push('shared-fence');
          return [{ isolation: 'read committed' }];
        }
        if (relation?.schemaname === 'core' && relation.relname === 'application_composition_authority') {
          events.push('admission');
          admissions += 1;
          return [{ phase: 'draining', revision: activeRevision, subscriptionsJson: [], unexpired: true }];
        }
        if (installsScope(targets)) {
          return [{ legal_entity_id: legalEntityId, role: 'ontos_runtime', tenant_id: tenantId }];
        }
        if (relation?.schemaname === 'core' && relation.relname === 'legal_entities') {
          return [{ legalEntityId, status: 'active', tenantId }];
        }
        return [];
      }),
    );
    const execution = makeCommitmentProtectionEstablishmentExecutionService({
      authority: {
        establish: (authorityRequest) =>
          Effect.sync(() => {
            expect(transactionOpen).toBe(true);
            expect(admissions).toBe(2);
            expect(commits).toBe(1);
            expect(authorityRequest.effectId).toBe(request.effectId);
            authorityCalls += 1;
            return {
              effectAbsenceProven: false as const,
              effectId: authorityRequest.effectId,
              kind: 'UNAVAILABLE' as const,
              recovery: 'VERIFY_OR_RECOVER_ORIGINAL_EFFECT' as const,
            };
          }),
      },
      confirmations: () => ({
        createOrRead: () => Effect.die('Unexpected confirmation write'),
        findByRef: () => Effect.die('Unexpected confirmation read'),
        findByReservationAttempt: () => Effect.die('Unexpected confirmation read'),
        readHistory: () => Effect.die('Unexpected confirmation history read'),
        saveRevision: () => Effect.die('Unexpected confirmation write'),
      }),
      finalizer: () => Effect.die('An unavailable external result must remain recoverable'),
      ledger: () => ledger,
      recoveryAuthority: { recoverOriginal: () => Effect.die('This is the original authority attempt') },
    });
    const context = attestOutboxWorkerHandlerContext({
      attemptNumber: 1,
      claimId: 'claim-original',
      compositionRevision: revision,
      consumerModuleKey: 'commerce.inventory',
      deliveryId: 'delivery-original',
      domainEventId: 'event-original',
      legalEntityScope: 'required',
      messageId: 'message-original',
      producerModuleKey: 'commerce.inventory',
      tenantId,
      tenantSequenceNo: 1n,
      topic: 'commerce.inventory.commitment-protection-establishment-requested.v1',
      workerKey: 'commerce.inventory.execute-commitment-protection-establishment',
    });
    const worker = handleExecuteCommitmentProtectionEstablishment(
      yield* Schema.decodeUnknownEffect(OutboxPayloadSchema)({ request }),
      context,
    ).pipe(
      Effect.provideService(CommitmentProtectionEstablishmentExecution, execution),
      Effect.provideService(
        OutboxWorkerLegalEntityScopeFanout,
        makeOutboxWorkerLegalEntityScopeFanout(makePostgresOutboxWorkerLegalEntityScopeBackend({ executor: database })),
      ),
      Effect.flip,
    );
    const running = yield* Effect.forkChild(worker);
    if (retirePreparedRelease) {
      yield* Deferred.await(preparedCommitted);
      const prepared = yield* ledger.recover(
        tenantId,
        inventoryEffectLedgerId(request.effectId),
        commitmentProtectionLedgerIntent(request),
      );
      expect(prepared.record.currentState).toBe('INDETERMINATE');
      // A recovered delivery can finish while this original handler is paused after its durable prepare.
      activeRevision = 'b'.repeat(64);
      yield* Deferred.succeed(resumePreparedWorker, null);
    }
    const failure = yield* Fiber.join(running);
    expect(admissions).toBe(2);
    expect(commits).toBe(1);
    expect(events).toEqual([
      'TRANS_STMT_BEGIN',
      'shared-fence',
      'admission',
      'TRANS_STMT_COMMIT',
      'TRANS_STMT_BEGIN',
      'shared-fence',
      'admission',
      'TRANS_STMT_ROLLBACK',
    ]);
    expect(transactionOpen).toBe(false);
    expect(authorityCalls).toBe(retirePreparedRelease ? 0 : 1);
    expect(
      Predicate.isTagged(
        failure,
        retirePreparedRelease ? 'OutboxWorkerLegalEntityScopeError' : 'CommitmentProtectionUnavailable',
      ),
    ).toBe(true);
  });

it.effect('rejects a paused prepared Worker before its external attempt after the pinned release retires', () =>
  exerciseWorkerFence(true),
);

it.effect('holds native release admission around the original authority attempt while draining', () =>
  exerciseWorkerFence(false),
);

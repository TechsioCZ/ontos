import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { proposalSubcommandKey } from '../../api/agent-platform/proposal-store.ts';
import { ConnectionsUnavailable } from '../../api/oauth-connections-admin/connections-unavailable.ts';
import {
  archiveTemplate,
  disableTemplate,
  readTransport,
  replayCase,
  replayLayer,
  transport,
} from '../support/agent-entities-replay.ts';

it.layer(replayLayer, { excludeTestServices: true, timeout: '180 seconds' })(
  'agent cleanup replay on owned PostgreSQL and the real gate',
  (suite) => {
    suite.effect(
      'finishes interrupted revocations before withdrawing proposals or confirming the archive',
      () =>
        replayCase({}, (test) =>
          Effect.gen(function* interruptedRevocation() {
            const { agentId } = test;
            const external = test.cleanup;

            const archive = { ...archiveTemplate, principalId: agentId };
            external.failStep = 'connection-2';
            const failure = yield* test.run(archive).pipe(Effect.flip);
            expect(failure).toBeInstanceOf(ConnectionsUnavailable);
            expect(failure).toMatchObject({ cause: 'Interrupted connection-2' });
            expect(external.failStep).toBeNull();
            expect(external.events).toEqual([
              'administrator',
              'action',
              'projection',
              'connections',
              'connection-1',
              'connection-2',
            ]);
            expect((yield* test.snapshot).status).toBe('archived');
            expect((yield* test.snapshot).committed).toHaveLength(1);
            expect(external.connections).toEqual(['connection-2']);
            expect((yield* test.snapshot).proposals).toBe(1);
            external.events = [];
            yield* test.run(archive);
            expect(external.events).toEqual([
              'administrator',
              'action',
              'projection',
              'connections',
              'connection-2',
              'proposals',
              'withdraw-action',
              'confirm-archived',
            ]);
            expect((yield* test.snapshot).committed).toHaveLength(2);
          }),
        ),
      300_000,
    );

    for (const requestTemplate of [disableTemplate, archiveTemplate]) {
      suite.effect(
        `propagates native withdrawal Read failure and resumes ${requestTemplate.operation} cleanup on the same key`,
        () =>
          replayCase({}, (test) =>
            Effect.gen(function* withdrawalFailure() {
              const { agentId } = test;
              const external = test.cleanup;

              const request = { ...requestTemplate, principalId: agentId };
              external.failStep = 'proposals';
              const failure = yield* test.run(request).pipe(Effect.flip);
              expect(failure).toBeInstanceOf(ConnectionsUnavailable);
              expect(failure).toMatchObject({
                cause: { _tag: 'ReadHandlerUnavailable', reason: 'Injected withdrawal read failure' },
              });
              expect(external.failStep).toBeNull();
              expect((yield* test.snapshot).status).toBe(request.operation === 'delete' ? 'archived' : 'disabled');
              expect(external.connections).toEqual([]);
              expect((yield* test.snapshot).proposals).toBe(1);
              expect(external.events).not.toContain('confirm-archived');
              expect(test.proposalActions).toHaveLength(0);
              expect((yield* test.snapshot).committed).toHaveLength(1);
              external.events = [];
              yield* test.run(request);
              expect(external.events.slice(0, 6)).toEqual([
                'administrator',
                'action',
                'projection',
                'connections',
                'proposals',
                'withdraw-action',
              ]);
              expect((yield* test.snapshot).proposals).toBe(0);
              expect((yield* test.snapshot).committed).toHaveLength(2);
              if (request.operation === 'delete') {
                expect(external.events.at(-1)).toBe('confirm-archived');
              }
            }),
          ),
        300_000,
      );
    }

    suite.effect(
      'withdraws every native-discovered batch across pages without fabricating targets or changing ingress identity',
      () =>
        replayCase({ batchCount: 40 }, (test) =>
          Effect.gen(function* completeWithdrawal() {
            const { agentId, principal } = test;
            const external = test.cleanup;

            const archive = { ...archiveTemplate, principalId: agentId };
            const batchIds = (yield* test.snapshot).rows.map(({ batchId }) => batchId);
            yield* test.run(archive);
            const recoveryInputs = batchIds.map((batchId) => ({
              idempotencyKey: proposalSubcommandKey(transport.idempotencyKey, 'withdraw-pending-of-agent', batchId),
              mode: 'command-recovery',
              payload: {
                batchId,
                note: `Agent byl smazán: ${archive.reason}`,
                operation: 'withdraw-pending-of-agent',
              },
            }));
            expect(test.readInputs.map(({ input }) => input)).toEqual([
              { agentPrincipalId: agentId, mode: 'withdrawal-batches' },
              ...recoveryInputs.slice(0, 31),
              { afterBatchId: batchIds[30], agentPrincipalId: agentId, mode: 'withdrawal-batches' },
              ...recoveryInputs.slice(31),
            ]);
            for (const read of test.readInputs) {
              expect(read.principal).toBe(principal);
              expect(read.transport).toBe(readTransport);
            }
            expect(test.proposalActions.map(({ payload }) => payload)).toEqual(
              batchIds.map((batchId) => ({
                batchId,
                note: `Agent byl smazán: ${archive.reason}`,
                operation: 'withdraw-pending-of-agent',
              })),
            );
            for (const [index, action] of test.proposalActions.entries()) {
              expect(action.principal).toBe(principal);
              const batchId = batchIds[index];
              if (batchId === undefined) {
                throw new TypeError('Native discovery returned an unexpected batch');
              }
              expect(action.transport).toEqual({
                correlationId: transport.correlationId,
                idempotencyKey: proposalSubcommandKey(transport.idempotencyKey, 'withdraw-pending-of-agent', batchId),
              });
            }
            expect(
              (yield* test.snapshot).rows.every(
                (row) => row.status === 'rejected' && row.decidedByPrincipalId === principal.principalId,
              ),
            ).toBe(true);
            expect((yield* test.snapshot).committed).toHaveLength(41);
            expect((yield* test.snapshot).readEvidence).toBe(42);
            expect(external.events.at(-1)).toBe('confirm-archived');
          }),
        ),
      300_000,
    );
  },
);

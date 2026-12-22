import { ManageAgentEntityRequestSchema } from '@app/shared-contracts/agent-access';
import { AgentPrincipalIdSchema } from '@app/shared-contracts/agent-proposals';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { proposalSubcommandKey } from '../../api/agent-platform/proposal-store.ts';
import { ConnectionsUnavailable } from '../../api/oauth-connections-admin/connections-unavailable.ts';
import { ConnectionsGone } from '../../api/oauth-connections-admin/connections-gone.ts';
import {
  archiveTemplate,
  disableTemplate,
  firstBatchId,
  readTransport,
  replayCase,
  replayLayer,
  transport,
  wireAgentId,
} from '../support/agent-entities-replay.ts';

it.layer(replayLayer, { excludeTestServices: true, timeout: '180 seconds' })(
  'agent cleanup replay on owned PostgreSQL and the real gate',
  (suite) => {
    suite.effect(
      'resumes a committed status change after projection interruption despite the changed current status',
      () =>
        replayCase({}, (test) =>
          Effect.gen(function* committedStatusRetry() {
            const { agentId, principal } = test;
            const external = test.cleanup;
            const disable = { ...disableTemplate, principalId: agentId };

            external.failStep = 'projection';
            const failure = yield* test.run(disable).pipe(Effect.flip);
            expect(failure).toBeInstanceOf(ConnectionsUnavailable);
            expect(failure).toMatchObject({
              cause: { code: 'access_projection_write_unavailable', reason: 'Injected projection failure' },
            });
            expect(external.failStep).toBeNull();
            expect(external.events).toEqual(['administrator', 'action', 'projection']);
            expect((yield* test.snapshot).status).toBe('disabled');
            const committedStatus = (yield* test.snapshot).committed;
            expect(committedStatus).toHaveLength(1);
            expect(committedStatus[0]).toMatchObject({
              correlationId: transport.correlationId,
              idempotencyKey: transport.idempotencyKey,
              principalId: principal.principalId,
            });
            expect(committedStatus[0]?.requestHash).toMatch(/^[a-f0-9]{64}$/u);
            expect(external.connections).toHaveLength(2);
            external.events = [];
            const result = yield* test.run(disable);
            expect(result.status).toBe('disabled');
            expect(result.revokedConnections).toBe(2);
            expect(external.events).toEqual([
              'administrator',
              'action',
              'projection',
              'connections',
              'connection-1',
              'connection-2',
              'proposals',
              'withdraw-action',
            ]);
            expect((yield* test.snapshot).proposals).toBe(0);
            expect(test.actions[0]?.principal).toBe(principal);
            expect(test.actions[1]?.principal).toBe(principal);
            expect(test.actions[1]?.transport).toBe(transport);
            expect(test.actions[0]?.payload).toEqual(test.actions[1]?.payload);
            expect((yield* test.snapshot).committed.map(({ actionKey }) => actionKey)).toEqual([
              'core.identity.manage-agent-status',
              'core.identity.mutate-agent-proposals',
            ]);
            expect(
              (yield* test.snapshot).committed.filter(
                ({ actionKey }) => actionKey === 'core.identity.manage-agent-status',
              ),
            ).toEqual(committedStatus);
            expect((yield* test.snapshot).statusWrites).toBe(1);
            expect((yield* test.snapshot).committed).toHaveLength(2);
            for (const read of test.readInputs) {
              expect(read.principal).toBe(principal);
              expect(read.transport).toBe(readTransport);
            }
            expect(test.readInputs.map(({ input }) => input)).toEqual([
              { agentPrincipalId: agentId, mode: 'withdrawal-batches' },
              {
                idempotencyKey: proposalSubcommandKey(
                  transport.idempotencyKey,
                  'withdraw-pending-of-agent',
                  firstBatchId,
                ),
                mode: 'command-recovery',
                payload: {
                  batchId: firstBatchId,
                  note: `Agent byl deaktivován: ${disable.reason}`,
                  operation: 'withdraw-pending-of-agent',
                },
              },
            ]);
            expect(test.proposalActions[0]?.principal).toBe(principal);
            expect(test.proposalActions[0]?.payload).toEqual({
              batchId: firstBatchId,
              note: `Agent byl deaktivován: ${disable.reason}`,
              operation: 'withdraw-pending-of-agent',
            });
            expect(test.proposalActions[0]?.transport).toEqual({
              correlationId: transport.correlationId,
              idempotencyKey: proposalSubcommandKey(
                transport.idempotencyKey,
                'withdraw-pending-of-agent',
                firstBatchId,
              ),
            });
            expect((yield* test.snapshot).readEvidence).toBe(2);
          }),
        ),
      300_000,
    );

    suite.effect(
      'resumes archive cleanup after the target disappears without reading hidden archived profiles',
      () =>
        replayCase({}, (test) =>
          Effect.gen(function* committedArchiveRetry() {
            const { agentId } = test;
            const external = test.cleanup;

            const archive = { ...archiveTemplate, principalId: agentId };
            external.failStep = 'confirm-archived';
            const failure = yield* test.run(archive).pipe(Effect.flip);
            expect(failure).toBeInstanceOf(ConnectionsUnavailable);
            expect(failure).toMatchObject({ cause: 'Interrupted confirm-archived' });
            expect(external.failStep).toBeNull();
            expect((yield* test.snapshot).status).toBe('archived');
            expect(external.events).toEqual([
              'administrator',
              'action',
              'projection',
              'connections',
              'connection-1',
              'connection-2',
              'proposals',
              'withdraw-action',
              'confirm-archived',
            ]);
            external.events = [];
            const result = yield* test.run(archive);
            expect(result.status).toBe('archived');
            expect(result.revokedConnections).toBe(0);
            expect(result.grantsRevoked).toBe(0);
            expect(external.events).toEqual([
              'administrator',
              'action',
              'projection',
              'connections',
              'proposals',
              'confirm-archived',
            ]);
            expect(test.actions[0]?.payload).toEqual(test.actions[1]?.payload);
            expect((yield* test.snapshot).committed).toHaveLength(2);
            expect(test.proposalActions).toHaveLength(1);
          }),
        ),
      300_000,
    );

    suite.effect(
      'keeps native optimistic status conflict enforcement for a fresh request',
      () =>
        replayCase({}, (test) =>
          Effect.gen(function* optimisticConflict() {
            const { agentId } = test;
            const external = test.cleanup;
            const disable = { ...disableTemplate, principalId: agentId };

            yield* test.setStatus('disabled');
            expect(yield* test.run(disable).pipe(Effect.flip)).toBeInstanceOf(ConnectionsGone);
            expect(external.events).toEqual(['administrator', 'action']);
            expect((yield* test.snapshot).status).toBe('disabled');
            expect((yield* test.snapshot).committed).toEqual([]);
            expect((yield* test.snapshot).statusWrites).toBe(0);
          }),
        ),
      300_000,
    );
  },
);

it('requires an explicit non-archived expected status in the actual delete wire contract', () => {
  const valid = Schema.is(ManageAgentEntityRequestSchema);
  expect(valid(archiveTemplate)).toBe(true);
  expect(valid({ ...archiveTemplate, expectedStatus: 'disabled' })).toBe(true);
  expect(valid({ operation: 'delete', principalId: AgentPrincipalIdSchema.make(wireAgentId), reason: 'Důvod' })).toBe(
    false,
  );
  expect(valid({ ...archiveTemplate, expectedStatus: 'archived' })).toBe(false);
  expect(valid({ ...archiveTemplate, expectedStatus: null })).toBe(false);
  expect(valid({ ...archiveTemplate, expectedStatus: 'inactive' })).toBe(false);
});

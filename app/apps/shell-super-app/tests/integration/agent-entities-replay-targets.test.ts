import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { ConnectionsInvalid } from '../../api/oauth-connections-admin/connections-invalid.ts';
import { archiveTemplate, disableTemplate, replayCase, replayLayer } from '../support/agent-entities-replay.ts';

it.layer(replayLayer, { excludeTestServices: true, timeout: '180 seconds' })(
  'agent cleanup replay on owned PostgreSQL and the real gate',
  (suite) => {
    for (const options of [{ member: false }, { exists: false }]) {
      suite.effect(
        `leaves foreign/missing target validation to the real native handler (${Object.keys(options)[0]})`,
        () =>
          replayCase(options, (test) =>
            Effect.gen(function* invalidTarget() {
              const { agentId } = test;
              const external = test.cleanup;

              const archive = { ...archiveTemplate, principalId: agentId };
              expect(yield* test.run(archive).pipe(Effect.flip)).toBeInstanceOf(ConnectionsInvalid);
              expect(external.events).toEqual(['administrator', 'action']);
              expect(external.events).not.toContain('snapshot');
              expect(external.events).not.toContain('projection');
              expect(external.events).not.toContain('connections');
              expect((yield* test.snapshot).status).toBe('active');
              expect((yield* test.snapshot).committed).toHaveLength(0);
              expect((yield* test.snapshot).statusWrites).toBe(0);
              expect(external.connections).toEqual(['connection-1', 'connection-2']);
              expect((yield* test.snapshot).proposals).toBe(1);
            }),
          ),
        300_000,
      );
    }

    suite.effect(
      'keeps a native claimed sibling intact while withdrawing unclaimed proposals in its complete batch',
      () =>
        replayCase({ claimedSibling: true }, (test) =>
          Effect.gen(function* claimedSibling() {
            const { agentId } = test;

            const disable = { ...disableTemplate, principalId: agentId };

            const claimed = (yield* test.snapshot).rows.find((row) => row.decidedAt !== null);
            expect(claimed).toMatchObject({
              decidedByPrincipalId: test.principal.principalId,
              position: 1,
              proposalId: '60000000-0000-4000-8000-999999999999',
              status: 'pending',
            });
            yield* test.run(disable);
            expect((yield* test.snapshot).rows.filter((row) => row.status === 'rejected')).toHaveLength(1);
            expect((yield* test.snapshot).rows.find((row) => row.proposalId === claimed?.proposalId)).toEqual(claimed);
            expect(test.proposalActions).toHaveLength(1);
            expect((yield* test.snapshot).committed).toHaveLength(2);
          }),
        ),
      300_000,
    );
  },
);

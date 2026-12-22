import type { ManageAgentEntityRequest } from '@app/shared-contracts/agent-access';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { ConnectionsUnavailable } from '../../api/oauth-connections-admin/connections-unavailable.ts';
import { ConnectionsForbidden } from '../../api/oauth-connections-admin/connections-forbidden.ts';
import { ConnectionsGone } from '../../api/oauth-connections-admin/connections-gone.ts';
import {
  archiveTemplate,
  disableTemplate,
  replayCase,
  replayLayer,
  transport,
} from '../support/agent-entities-replay.ts';

it.layer(replayLayer, { excludeTestServices: true, timeout: '180 seconds' })(
  'agent cleanup replay on owned PostgreSQL and the real gate',
  (suite) => {
    for (const requestTemplate of [disableTemplate, archiveTemplate]) {
      suite.effect(
        `rejects a changed ${requestTemplate.operation} payload under the committed original key before cleanup`,
        () =>
          replayCase({}, (test) =>
            Effect.gen(function* changedPayload() {
              const { agentId } = test;
              const external = test.cleanup;

              const request = { ...requestTemplate, principalId: agentId };
              external.failStep = 'projection';
              const failure = yield* test.run(request).pipe(Effect.flip);
              expect(failure).toBeInstanceOf(ConnectionsUnavailable);
              expect(failure).toMatchObject({
                cause: { code: 'access_projection_write_unavailable', reason: 'Injected projection failure' },
              });
              expect(external.failStep).toBeNull();
              const { committed } = yield* test.snapshot;
              expect(committed).toHaveLength(1);
              expect((yield* test.snapshot).status).toBe(request.operation === 'delete' ? 'archived' : 'disabled');
              external.events = [];
              const changed: ManageAgentEntityRequest =
                request.operation === 'change-status'
                  ? { ...request, expectedStatus: 'disabled', newStatus: 'active' }
                  : { ...request, expectedStatus: 'disabled' };
              expect(yield* test.run(changed).pipe(Effect.flip)).toBeInstanceOf(ConnectionsGone);
              expect(yield* test.run({ ...request, reason: 'Jiný důvod' }).pipe(Effect.flip)).toBeInstanceOf(
                ConnectionsGone,
              );
              expect(external.events).toEqual(['administrator', 'action', 'administrator', 'action']);
              expect((yield* test.snapshot).committed).toEqual(committed);
              expect((yield* test.snapshot).statusWrites).toBe(1);
              expect((yield* test.snapshot).proposals).toBe(1);
              expect(external.connections).toEqual(['connection-1', 'connection-2']);
            }),
          ),
        300_000,
      );
    }

    suite.effect(
      'rechecks company administration before replaying a committed archive',
      () =>
        replayCase({}, (test) =>
          Effect.gen(function* deniedRetry() {
            const { agentId } = test;
            const external = test.cleanup;

            const archive = { ...archiveTemplate, principalId: agentId };
            external.failStep = 'projection';
            const failure = yield* test.run(archive).pipe(Effect.flip);
            expect(failure).toBeInstanceOf(ConnectionsUnavailable);
            expect(failure).toMatchObject({
              cause: { code: 'access_projection_write_unavailable', reason: 'Injected projection failure' },
            });
            expect(external.failStep).toBeNull();
            const { committed } = yield* test.snapshot;
            expect(committed).toHaveLength(1);
            expect((yield* test.snapshot).status).toBe('archived');
            yield* test.denyAdministration;
            external.events = [];
            expect(yield* test.run(archive).pipe(Effect.flip)).toBeInstanceOf(ConnectionsForbidden);
            expect(external.events).toEqual(['administrator', 'denied-audit']);
            expect(test.actions).toHaveLength(1);
            expect((yield* test.snapshot).committed).toEqual(committed);
            expect((yield* test.snapshot).statusWrites).toBe(1);
            expect((yield* test.snapshot).deniedAudits).toEqual([
              {
                correlationId: transport.correlationId,
                operation: 'delete-agent',
                principalId: test.principal.principalId,
                targetPrincipalId: agentId,
              },
            ]);
            expect(external.connections).toEqual(['connection-1', 'connection-2']);
            expect((yield* test.snapshot).proposals).toBe(1);
            expect(test.proposalActions).toHaveLength(0);
          }),
        ),
      300_000,
    );

    suite.effect(
      'fails closed when denied-attempt auditing fails and performs no Action or cleanup',
      () =>
        replayCase({}, (test) =>
          Effect.gen(function* deniedAuditFailure() {
            const { agentId } = test;
            const external = test.cleanup;

            const archive = { ...archiveTemplate, principalId: agentId };
            yield* test.denyAdministration;
            external.failStep = 'denied-audit';
            const failure = yield* test.run(archive).pipe(Effect.flip);
            expect(failure).toBeInstanceOf(ConnectionsUnavailable);
            expect(external.failStep).toBeNull();
            expect(external.events).toEqual(['administrator', 'denied-audit']);
            expect(test.actions).toHaveLength(0);
            expect((yield* test.snapshot).committed).toHaveLength(0);
            expect((yield* test.snapshot).deniedAudits).toEqual([]);
            expect(external.connections).toEqual(['connection-1', 'connection-2']);
            expect((yield* test.snapshot).proposals).toBe(1);
            expect((yield* test.snapshot).status).toBe('active');
          }),
        ),
      300_000,
    );

    suite.effect(
      'does not turn native permission denial into successful cleanup',
      () =>
        replayCase({ actionPermission: 'denied' }, (test) =>
          Effect.gen(function* nativeDenial() {
            const { agentId } = test;
            const external = test.cleanup;

            const archive = { ...archiveTemplate, principalId: agentId };
            expect(yield* test.run(archive).pipe(Effect.flip)).toBeInstanceOf(ConnectionsForbidden);
            expect(external.events).toEqual(['administrator', 'action']);
            expect((yield* test.snapshot).committed).toHaveLength(0);
            expect((yield* test.snapshot).status).toBe('active');
            expect((yield* test.snapshot).statusWrites).toBe(0);
            expect(external.connections).toEqual(['connection-1', 'connection-2']);
            expect((yield* test.snapshot).proposals).toBe(1);
            expect(test.readInputs).toEqual([]);
            expect(test.proposalActions).toEqual([]);
          }),
        ),
      300_000,
    );
  },
);

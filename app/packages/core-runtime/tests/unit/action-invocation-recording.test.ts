/** How the Action repository records an invocation or answers the one a same-key request already recorded. */
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import type { ActionTransportMetadata } from '../../src/actions/context.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { makeActionRepository } from '../../src/actions/repository.ts';
import { captureRequestEvidence, CurrentRequestEvidence } from '../../src/http/request-evidence.ts';
import { makeTestDatabase } from '../support/database.ts';

const tenantId = '00000000-0000-4000-8000-000000000001';
const legalEntityId = '00000000-0000-4000-8000-000000000002';
const principalId = '00000000-0000-4000-8000-000000000003';
const authBindingId = '40000000-0000-4000-8000-000000000001';
const actionInvocationId = '70000000-0000-4000-8000-000000000001';
const requestHash = 'a'.repeat(64);
const actionKey = 'commerce.pricing.define-prices-bulk';
const idempotencyKey = 'import-part-1';
const completedAt = '2026-12-31 09:00:00+00';

const principal = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authBindingId,
  authContextRef: 'better-auth-api-key:import',
  authMethod: 'api_key',
  legalEntityId,
  principalId,
  tenantId,
});

/** The scripted driver answers by position, so the columns keep the order the repository selects them in. */
const invocationRow = (status: string, completed: string | null = null) => ({
  action_invocation_id: actionInvocationId,
  completed_at: completed,
  request_hash: requestHash,
  status,
  target_module_key: null,
  target_resource_id: null,
  target_resource_type: null,
});

const keyedTransport: ActionTransportMetadata = {
  correlationId: 'import',
  idempotencyKey,
  targetModuleKey: 'commerce.pricing',
};

interface Statement {
  readonly params: readonly unknown[];
  readonly sql: string;
}

/** Runs one recording against scripted answers, one per statement that names the invocation table. */
const record = Effect.fn(function* recordInvocation(
  answers: readonly (readonly object[])[],
  transport: ActionTransportMetadata = keyedTransport,
) {
  const statements: Statement[] = [];
  const executor = yield* makeTestDatabase((sql, params) => {
    if (!sql.includes('"core"."action_invocations"')) {
      return Effect.succeed([]);
    }
    statements.push({ params, sql });
    return Effect.succeed(answers[statements.length - 1] ?? []);
  });
  const repository = makeActionRepository(yield* SecureRandom.SecureRandom);
  const outcome = yield* Effect.result(
    repository.createOrResolveInvocation(executor, {
      actionKey,
      idempotencyKey: transport.idempotencyKey,
      principal,
      requestHash,
      transport,
    }),
  );
  return { outcome, statements };
});

it.layer(NodeCrypto.layer)('Recording an Action invocation', (suite) => {
  suite.effect('looks the idempotency identity up and records a new invocation in one statement', () =>
    Effect.gen(function* freshInvocation() {
      const { outcome, statements } = yield* record([[invocationRow('received')]]);
      expect(outcome).toMatchObject({ success: { actionInvocationId, completedAt: null, status: 'received' } });
      expect(statements).toHaveLength(1);
      const [statement] = statements;
      // The lookup binds the tenant, Action, principal and key.
      expect(statement?.params.slice(0, 4)).toEqual([tenantId, actionKey, principalId, idempotencyKey]);
      // PostgreSQL refuses an inserting CTE anywhere but at the top of the statement.
      expect(statement?.sql).toMatch(/^with "existing" as \(select .*\), "created" as \(insert into /u);
      // Without this guard a retry would wait for the transaction that is running the original.
      expect(statement?.sql).toContain('where not exists (select 1 from "existing") on conflict do nothing');
    }),
  );

  suite.effect('writes every recorded fact under its own column', () =>
    Effect.gen(function* recordedFacts() {
      const requestEvidence = yield* captureRequestEvidence({
        cookies: {},
        headers: { 'user-agent': 'import-client/1.0', 'x-real-ip': '203.0.113.7' },
        method: 'POST',
        peerAddress: Option.some('192.0.2.2'),
        url: '/api/pricing/import',
      });
      const { statements } = yield* record([[invocationRow('received')]]).pipe(
        Effect.provideService(CurrentRequestEvidence, requestEvidence),
      );
      const { params, sql } = statements[0] ?? { params: [], sql: '' };
      const { columns = '', values = '' } =
        /insert into "core"\."action_invocations" \((?<columns>[^)]*)\) select (?<values>.*?) from \(select 1\)/u.exec(
          sql,
        )?.groups ?? {};
      const bound = values.split(', ').map((value) => {
        const { column, position, type } =
          /^\$(?<position>\d+)::(?<type>jsonb|text|uuid) as (?<column>"\w+")$/u.exec(value)?.groups ?? {};
        return { column, type, value: params[Number(position) - 1] };
      });
      expect(bound.map(({ column }) => column)).toEqual(columns.split(', '));
      expect(Object.fromEntries(bound.map(({ column, type, value }) => [column, { type, value }]))).toEqual({
        '"action_key"': { type: 'text', value: actionKey },
        '"auth_binding_id"': { type: 'uuid', value: authBindingId },
        '"auth_context_ref"': { type: 'text', value: 'better-auth-api-key:import' },
        '"auth_method"': { type: 'text', value: 'api_key' },
        '"correlation_id"': { type: 'text', value: 'import' },
        '"idempotency_key"': { type: 'text', value: idempotencyKey },
        '"impersonated_by_principal_id"': { type: 'uuid', value: null },
        '"legal_entity_id"': { type: 'uuid', value: legalEntityId },
        '"principal_id"': { type: 'uuid', value: principalId },
        '"request_evidence"': {
          type: 'jsonb',
          value: yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
            ...requestEvidence,
            apiKeyId: 'import',
            authMethod: 'api_key',
            clientKind: 'api',
            clientReason: 'verified_api_key',
          }),
        },
        '"request_hash"': { type: 'text', value: requestHash },
        '"status"': { type: 'text', value: 'received' },
        '"target_module_key"': { type: 'text', value: 'commerce.pricing' },
        '"target_resource_id"': { type: 'text', value: null },
        '"target_resource_type"': { type: 'text', value: null },
        '"tenant_id"': { type: 'uuid', value: tenantId },
        '"trace_id"': { type: 'text', value: null },
      });
    }),
  );

  suite.effect('answers a retry with the recorded invocation, decoded, in the same one statement', () =>
    Effect.gen(function* replayedInvocation() {
      const { outcome, statements } = yield* record([[invocationRow('succeeded', completedAt)]]);
      expect(outcome).toMatchObject({
        success: {
          actionInvocationId,
          completedAt: DateTime.toDateUtc(DateTime.makeUnsafe('2026-12-31T09:00:00.000Z')),
          requestHash,
          status: 'succeeded',
        },
      });
      expect(statements).toHaveLength(1);
    }),
  );

  suite.effect('reads the invocation a concurrent same-key request committed after the statement began', () =>
    Effect.gen(function* concurrentInvocation() {
      const { outcome, statements } = yield* record([[], [invocationRow('received')]]);
      expect(outcome).toMatchObject({ success: { actionInvocationId, status: 'received' } });
      expect(statements).toHaveLength(2);
      expect(statements[1]?.sql).not.toContain('insert into');
      expect(statements[1]?.params.slice(0, 4)).toEqual([tenantId, actionKey, principalId, idempotencyKey]);
    }),
  );

  suite.effect('fails when the conflicting invocation cannot be read', () =>
    Effect.gen(function* unreadableConflict() {
      const { outcome, statements } = yield* record([[], []]);
      expect(outcome).toMatchObject({ failure: { _tag: 'ActionInvocationPersistenceError' } });
      expect(statements).toHaveLength(2);
    }),
  );

  suite.effect('matches no recorded invocation for a request without a key', () =>
    Effect.gen(function* keylessInvocation() {
      const { outcome, statements } = yield* record([[]], { correlationId: 'import' });
      expect(outcome).toMatchObject({ failure: { _tag: 'ActionInvocationPersistenceError' } });
      // One statement whose lookup is false; a conflict it reports is never answered with another row.
      expect(statements).toHaveLength(1);
      expect(statements[0]?.sql).toMatch(/"principal_id" = \$3\) and \(?false\)/u);
    }),
  );
});

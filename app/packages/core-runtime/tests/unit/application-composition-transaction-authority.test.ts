import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  ApplicationCompositionAuthorityError,
  lockApplicationCompositionAuthority,
  lockApplicationCompositionReadScope,
  lockApplicationCompositionPublication,
  sealApplicationCompositionAuthority,
} from '../../src/modules/application-composition-authority.ts';
import { makeTestDatabase } from '../support/database.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';
import { CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS } from '../../src/outbox/core-system-subscriptions.ts';

const scope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '00000000-0000-4000-8000-000000000005',
    authContextRef: 'better-auth-session:read-scope',
    authMethod: 'session',
    legalEntityId: '00000000-0000-4000-8000-000000000004',
    principalId: '00000000-0000-4000-8000-000000000003',
    tenantId: '00000000-0000-4000-8000-000000000001',
  }),
  correlationId: 'read-scope',
};
const operationAt = DateTime.toDateUtc(DateTime.makeUnsafe(0));

const revision = 'a'.repeat(64);
const admittedRow = {
  phase: 'active',
  revision,
  subscriptionsJson: [],
  unexpired: true,
} as const;

const scriptedRows = (statement: string, authorityRows: readonly object[]) => {
  if (statement.includes('transaction_isolation')) {
    return Effect.succeed([{ isolation: 'read committed' }]);
  }
  return Effect.succeed(statement.includes('from "core"."application_composition_authority"') ? authorityRows : []);
};

it.effect('reads install RLS and acquire the fence in one exchange, then admit from a later snapshot', () =>
  Effect.gen(function* admittedReadScope() {
    const statements: string[] = [];
    const database = yield* makeTestDatabase((statement, values) => {
      statements.push(statement);
      return statement.includes('set_config')
        ? Effect.succeed([
            {
              isolation: 'read committed',
              legal_entity_id: values[1],
              operation_at: operationAt,
              role: 'ontos_runtime',
              tenant_id: values[0],
            },
          ])
        : scriptedRows(statement, [admittedRow]);
    });
    const installed = yield* database.transaction((transaction) =>
      lockApplicationCompositionReadScope(transaction, revision, scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT),
    );
    expect(installed.scoped.scope).toEqual({ legalEntityId: scope.legalEntityId, tenantId: scope.tenantId });
    expect(DateTime.toEpochMillis(installed.operationAt)).toBe(0);
    expect(statements).toHaveLength(4);
    expect(statements[1]).toContain('set_config');
    expect(statements[1]).toContain('pg_advisory_xact_lock_shared');
    expect(statements[1]).not.toContain('application_composition_authority');
    expect(statements[2]).toContain('from "core"."application_composition_authority"');
    expect(statements.at(-1)).toMatch(/commit/iu);
  }),
);

it.effect('combined read scope rejects unsupported isolation, bad settings and superseded authority', () =>
  Effect.gen(function* rejectUnadmittedReadScope() {
    for (const scenario of ['isolation', 'scope', 'revision', 'expired', 'draining'] as const) {
      const statements: string[] = [];
      const database = yield* makeTestDatabase((statement, values) => {
        statements.push(statement);
        return statement.includes('set_config')
          ? Effect.succeed([
              {
                isolation: scenario === 'isolation' ? 'repeatable read' : 'read committed',
                legal_entity_id: values[1],
                operation_at: operationAt,
                role: 'ontos_runtime',
                tenant_id: scenario === 'scope' ? 'different-tenant' : values[0],
              },
            ])
          : scriptedRows(statement, [
              {
                ...admittedRow,
                phase: scenario === 'draining' ? 'draining' : 'active',
                revision: scenario === 'revision' ? 'b'.repeat(64) : revision,
                unexpired: scenario !== 'expired',
              },
            ]);
      });
      const failure = yield* database
        .transaction((transaction) =>
          lockApplicationCompositionReadScope(transaction, revision, scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT),
        )
        .pipe(Effect.flip);
      expect(Schema.is(ApplicationCompositionAuthorityError)(failure)).toBe(true);
      expect(statements.at(-1)).toMatch(/rollback/iu);
      if (scenario === 'isolation' || scenario === 'scope') {
        expect(failure).toMatchObject({
          cause: { _tag: 'OperationContextUnavailable', code: 'operation_context_unavailable' },
          reason: 'Application Composition read scope could not be installed',
        });
        expect(
          statements.some((statement) => statement.includes('from "core"."application_composition_authority"')),
        ).toBe(false);
      } else {
        expect(statements).toHaveLength(4);
        expect(statements[2]).toContain('from "core"."application_composition_authority"');
        expect(failure).toMatchObject({
          reason:
            scenario === 'draining'
              ? 'Application Composition promotion is draining outstanding work'
              : 'The requested Application Composition is missing, expired, or no longer active',
        });
      }
    }
  }),
);

it.effect('owner writes hold native shared publication lock until their transaction commits', () =>
  Effect.gen(function* admittedOwnerTransaction() {
    const statements: string[] = [];
    const database = yield* makeTestDatabase((statement) => {
      statements.push(statement);
      return scriptedRows(statement, [admittedRow]);
    });
    expect(
      yield* database.transaction((transaction) => lockApplicationCompositionAuthority(transaction, revision, 'write')),
    ).toEqual([]);
    expect(statements[0]).toMatch(/begin/iu);
    expect(statements[1]).toContain('transaction_isolation');
    expect(statements[1]).toContain('pg_advisory_xact_lock_shared');
    expect(statements[1]).toContain("case when current_setting('transaction_isolation') = $1");
    expect(statements[2]).toContain('clock_timestamp()');
    expect(statements).toHaveLength(4);
    expect(statements.at(-1)).toMatch(/commit/iu);
  }),
);

it.effect('missing, expired, or superseded authority rejects the owner transaction', () =>
  Effect.gen(function* invalidAuthorityTransactions() {
    for (const rows of [[], [{ ...admittedRow, unexpired: false }], [{ ...admittedRow, revision: 'b'.repeat(64) }]]) {
      const statements: string[] = [];
      const database = yield* makeTestDatabase((statement) => {
        statements.push(statement);
        return scriptedRows(statement, rows);
      });
      const failure = yield* database
        .transaction((transaction) => lockApplicationCompositionAuthority(transaction, revision, 'write'))
        .pipe(Effect.flip);
      expect(Schema.is(ApplicationCompositionAuthorityError)(failure)).toBe(true);
      expect(statements.at(-1)).toMatch(/rollback/iu);
    }
  }),
);

it.effect('draining stops producers but keeps old-release matching and worker writes live', () =>
  Effect.gen(function* drainingAuthorityTransactions() {
    const database = yield* makeTestDatabase((statement) =>
      scriptedRows(statement, [{ ...admittedRow, phase: 'draining' }]),
    );
    const producerFailure = yield* database
      .transaction((transaction) => lockApplicationCompositionAuthority(transaction, revision, 'write'))
      .pipe(Effect.flip);
    expect(Schema.is(ApplicationCompositionAuthorityError)(producerFailure)).toBe(true);
    for (const operation of ['match', 'worker'] as const) {
      expect(
        yield* database.transaction((transaction) =>
          lockApplicationCompositionAuthority(transaction, revision, operation),
        ),
      ).toEqual([]);
    }
  }),
);

it.effect('unsupported transaction snapshots cannot bypass either side of the publication fence', () =>
  Effect.gen(function* unsupportedIsolationTransactions() {
    for (const isolation of ['repeatable read', 'serializable']) {
      const statements: string[] = [];
      const database = yield* makeTestDatabase((statement) => {
        statements.push(statement);
        return Effect.succeed(statement.includes('transaction_isolation') ? [{ isolation }] : []);
      });
      for (const lock of [
        (transaction: Parameters<typeof lockApplicationCompositionAuthority>[0]) =>
          lockApplicationCompositionAuthority(transaction, revision, 'write').pipe(Effect.asVoid),
        (transaction: Parameters<typeof lockApplicationCompositionPublication>[0]) =>
          lockApplicationCompositionPublication(transaction).pipe(Effect.asVoid),
      ]) {
        const failure = yield* database.transaction(lock).pipe(Effect.flip);
        expect(Schema.is(ApplicationCompositionAuthorityError)(failure)).toBe(true);
      }
      expect(statements.filter((statement) => statement.includes('pg_advisory_xact_lock'))).toHaveLength(2);
      expect(
        statements.every((statement) => !statement.includes('from "core"."application_composition_authority"')),
      ).toBe(true);
      expect(statements.filter((statement) => /rollback/iu.test(statement))).toHaveLength(2);
    }
  }),
);

it.effect('sealed and migrated authority reject every old-release operation and draining rejects new reads', () =>
  Effect.gen(function* retiredAuthorityOperations() {
    for (const phase of ['sealed', 'migrated']) {
      const retired = yield* makeTestDatabase((statement) => scriptedRows(statement, [{ ...admittedRow, phase }]));
      for (const operation of ['read', 'write', 'match', 'worker'] as const) {
        const failure = yield* retired
          .transaction((transaction) => lockApplicationCompositionAuthority(transaction, revision, operation))
          .pipe(Effect.flip);
        expect(Schema.is(ApplicationCompositionAuthorityError)(failure)).toBe(true);
        expect(failure).toMatchObject({ reason: expect.stringMatching(/sealed/u) });
      }
    }
    const draining = yield* makeTestDatabase((statement) =>
      scriptedRows(statement, [{ ...admittedRow, phase: 'draining' }]),
    );
    const failedRead = yield* draining
      .transaction((transaction) => lockApplicationCompositionAuthority(transaction, revision, 'read'))
      .pipe(Effect.flip);
    expect(Schema.is(ApplicationCompositionAuthorityError)(failedRead)).toBe(true);
  }),
);

it.effect('sealing waits only for Outbox deliveries that are due, running, or dead, not for future wakes', () =>
  Effect.gen(function* sealDrainPredicate() {
    const statements: string[] = [];
    const database = yield* makeTestDatabase((statement) => {
      statements.push(statement);
      if (statement.includes('transaction_isolation')) {
        return Effect.succeed([{ isolation: 'read committed' }]);
      }
      if (statement.includes(' as blocked')) {
        return Effect.succeed([{ blocked: false }]);
      }
      return Effect.succeed(statement.startsWith('update') ? [{ revision }] : []);
    });
    yield* database.transaction((transaction) =>
      sealApplicationCompositionAuthority(transaction, revision, CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS),
    );
    const outboxDrain = statements.find((statement) => statement.includes('"outbox_deliveries"'));
    expect(outboxDrain).toContain(`"status" in ('processing', 'dead')`);
    expect(outboxDrain).toContain(
      `"status" = 'pending' and "core"."outbox_deliveries"."available_at" <= clock_timestamp()`,
    );
    expect(outboxDrain).toContain('"matched_at" is null');
  }),
);

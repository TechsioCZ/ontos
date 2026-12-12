import { randomUUID } from 'node:crypto';

import type { OperationalScope } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';

const ENROLLMENT = defineDatabaseIdentityEnrollment([]);

/*
 * The Assortment owner visibility functions on real PostgreSQL, asked as the shared runtime role in a session scope as
 * Core's staff page statement asks them: they name exactly the Bindings and Boundaries of the session's Tenant and
 * company, scheduled, current or ended alike, never another company's, and nothing without a selected company.
 */

const tenantId = randomUUID();
const legalEntityId = randomUUID();
const otherLegalEntityId = randomUUID();
const principalId = randomUUID();
const ruleId = randomUUID();
const revisionId = randomUUID();
const ids = {
  bindingEnded: randomUUID(),
  bindingEndsLater: randomUUID(),
  bindingFuture: randomUUID(),
  bindingOther: randomUUID(),
  bindingStarted: randomUUID(),
  boundaryEnded: randomUUID(),
  boundaryFuture: randomUUID(),
  boundaryOther: randomUUID(),
  boundaryStarted: randomUUID(),
};
const past = '2020-01-01T00:00:00.000Z';
const future = '2999-01-01T00:00:00.000Z';
const fingerprint = 'a'.repeat(64);

/** The attribution columns every Assortment fact carries, keyed by `key`. */
const attribution = (key: string) =>
  sql`${randomUUID()}::uuid, ${principalId}::uuid, ${key}, 'staff-search-visibility', 'Prove staff search visibility'`;
const attributionColumns = sql.raw('action_invocation_id, actor_principal_id, idempotency_key, provenance_ref, reason');

/** The idempotency key of the end fact of record `id`. */
const endKey = (id: string): string => `end:${id}`;

const binding = (id: string, company: string, effectiveFrom: string) =>
  sql`insert into assortment.assortment_applicability_bindings
    (applicability_binding_id, tenant_id, legal_entity_id, rule_revision_id, binding_kind, channel_resource_id, effective_from, ${attributionColumns})
    values (${id}::uuid, ${tenantId}::uuid, ${company}::uuid, ${revisionId}::uuid, 'SHARED', 'B2B', ${effectiveFrom}::timestamptz, ${attribution(id)})`;
const bindingEnd = (id: string, effectiveAt: string) =>
  sql`insert into assortment.assortment_applicability_binding_end_facts
    (applicability_binding_end_fact_id, tenant_id, legal_entity_id, applicability_binding_id, effective_at, ${attributionColumns})
    values (${randomUUID()}::uuid, ${tenantId}::uuid, ${legalEntityId}::uuid, ${id}::uuid, ${effectiveAt}::timestamptz, ${attribution(endKey(id))})`;
const boundary = (id: string, company: string, effectiveFrom: string) =>
  sql`insert into assortment.assortment_closed_boundaries
    (closed_boundary_id, tenant_id, legal_entity_id, subject_kind, subject_resource_id, purpose, channel_resource_id, effective_from, semantic_fingerprint, ${attributionColumns})
    values (${id}::uuid, ${tenantId}::uuid, ${company}::uuid, 'COUNTERPARTY', 'counterparty-1', 'PURCHASE', 'B2B', ${effectiveFrom}::timestamptz, ${fingerprint}, ${attribution(id)})`;
const boundaryEnd = (id: string, effectiveAt: string) =>
  sql`insert into assortment.assortment_closed_boundary_end_facts
    (closed_boundary_end_fact_id, tenant_id, legal_entity_id, closed_boundary_id, effective_at, basis_fingerprint, ${attributionColumns})
    values (${randomUUID()}::uuid, ${tenantId}::uuid, ${legalEntityId}::uuid, ${id}::uuid, ${effectiveAt}::timestamptz, ${fingerprint}, ${attribution(endKey(id))})`;

/** The statement that removes the fixture's rows of `table`. */
const deleteFixtureRows = (table: string) =>
  sql`delete from ${sql.identifier('assortment')}.${sql.identifier(table)} where tenant_id = ${tenantId}::uuid`;

const idsOf = (rows: readonly { readonly id: string }[]): readonly string[] => rows.map(({ id }) => id);

const sorted = (values: readonly string[]) => values.toSorted((left, right) => left.localeCompare(right));

const tables = [
  'assortment_closed_boundary_end_facts',
  'assortment_closed_boundaries',
  'assortment_applicability_binding_end_facts',
  'assortment_applicability_bindings',
  'assortment_rule_revisions',
  'assortment_stable_rules',
];

const scope = (company: string | null): OperationalScope => {
  const tenantScope: OperationalScope = {
    authContextRef: `better-auth-session:${randomUUID()}`,
    authMethod: 'session',
    correlationId: randomUUID(),
    principalId,
    tenantId,
  };
  return company === null ? tenantScope : { ...tenantScope, legalEntityId: company };
};

it.live('names every Binding and Boundary of the session company, whatever its dates, and no other company', () =>
  Effect.scoped(
    Effect.gen(function* staffSearchVisibility() {
      const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
      const admin = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
      const cleanup = admin.transaction((transaction) =>
        Effect.forEach(
          [sql`set local session_replication_role = 'replica'`, ...tables.map(deleteFixtureRows)],
          (statement) => transaction.execute(statement, 'objects'),
          { concurrency: 1, discard: true },
        ),
      );
      yield* Effect.addFinalizer(() => cleanup.pipe(Effect.orDie));
      yield* admin.transaction((transaction) =>
        Effect.forEach(
          [
            sql`set local session_replication_role = 'replica'`,
            sql`insert into assortment.assortment_stable_rules (stable_rule_id, tenant_id, stable_code, ${attributionColumns})
              values (${ruleId}::uuid, ${tenantId}::uuid, 'sezonni-vyprodej', ${attribution(ruleId)})`,
            sql`insert into assortment.assortment_rule_revisions
              (rule_revision_id, tenant_id, stable_rule_id, revision_number, purpose, effect, selector_kind, semantic_fingerprint, ${attributionColumns})
              values (${revisionId}::uuid, ${tenantId}::uuid, ${ruleId}::uuid, 1, 'PURCHASE', 'ALLOW', 'ALL', ${fingerprint}, ${attribution(revisionId)})`,
            binding(ids.bindingStarted, legalEntityId, past),
            binding(ids.bindingFuture, legalEntityId, future),
            binding(ids.bindingEnded, legalEntityId, past),
            binding(ids.bindingEndsLater, legalEntityId, past),
            binding(ids.bindingOther, otherLegalEntityId, past),
            bindingEnd(ids.bindingEnded, past),
            bindingEnd(ids.bindingEndsLater, future),
            boundary(ids.boundaryStarted, legalEntityId, past),
            boundary(ids.boundaryFuture, legalEntityId, future),
            boundary(ids.boundaryEnded, legalEntityId, past),
            boundary(ids.boundaryOther, otherLegalEntityId, past),
            boundaryEnd(ids.boundaryEnded, past),
          ],
          (statement) => transaction.execute(statement, 'objects'),
          { concurrency: 1, discard: true },
        ),
      );

      /** What a function names for the principal in `company`'s session, as the shared runtime role. */
      const visible = (fn: string, company: string | null) =>
        runtime.transaction((transaction) =>
          installOperationalScope(transaction, scope(company), ENROLLMENT).pipe(
            Effect.andThen(
              transaction.execute<{ readonly id: string }>(
                sql`select f.id from ${sql.identifier('assortment')}.${sql.identifier(fn)}(${principalId}::uuid) as f(id) order by f.id`,
                'objects',
              ),
            ),
            Effect.map(idsOf),
          ),
        );

      // Scheduled, current and ended records alike: dates are shown, never a visibility rule.
      expect(yield* visible('staff_search_visible_applicability_bindings', legalEntityId)).toEqual(
        sorted([ids.bindingStarted, ids.bindingEndsLater, ids.bindingFuture, ids.bindingEnded]),
      );
      expect(yield* visible('staff_search_visible_closed_boundaries', legalEntityId)).toEqual(
        sorted([ids.boundaryStarted, ids.boundaryFuture, ids.boundaryEnded]),
      );
      expect(yield* visible('staff_search_visible_applicability_bindings', otherLegalEntityId)).toEqual([
        ids.bindingOther,
      ]);
      expect(yield* visible('staff_search_visible_applicability_bindings', null)).toEqual([]);
      expect(yield* visible('staff_search_visible_closed_boundaries', null)).toEqual([]);
    }),
  ),
);

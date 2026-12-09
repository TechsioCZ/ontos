import { Effect, Exit, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { installOperationalScope } from '../../src/db/scoped-transaction.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { makeCoreSearchScopedGenerationReader } from '../../src/search/persistence.ts';
import type { CoreSearchProjectionRegistration } from '../../src/search/projection.ts';
import { makeTestDatabase } from '../support/database.ts';

/*
 * The generation read of an owner transaction Core already scoped (the final release check of a
 * Commerce read): it observes the rebuild row inside that very transaction and opens, isolates and
 * scopes nothing of its own; a unit of another tenant or an unregistered one is refused unread.
 */

const tenantId = '10000000-0000-4000-8000-000000000001';
const otherTenantId = '10000000-0000-4000-8000-000000000002';
const projection = { projectionKey: 'test.items', sliceKey: 'store-one/cs', writerModuleKey: 'test.discovery' };
const unit = { moduleId: 'test.catalog', projection, resourceType: 'test.catalog.item', tenantId };
const scope: OperationalScope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000009',
    authContextRef: 'better-auth-session:core-search-scoped-generation-test',
    authMethod: 'session',
    principalId: '40000000-0000-4000-8000-000000000008',
    tenantId,
  }),
  correlationId: 'core-search-scoped-generation-test',
};
const registration: CoreSearchProjectionRegistration = {
  ...projection,
  sources: [{ moduleId: unit.moduleId, resourceType: unit.resourceType }],
  validateCoverage: () => Effect.void,
  workers: [],
};
const read = makeCoreSearchScopedGenerationReader([registration]);
const REBUILDS = 'search_projection_rebuilds';

const harness = Effect.gen(function* makeHarness() {
  const statements: string[] = [];
  const database = yield* makeTestDatabase((statement) =>
    Effect.sync(() => {
      statements.push(statement);
      if (statement.includes("current_setting('ontos.tenant_id', true) as tenant_id")) {
        return [{ legal_entity_id: '', tenant_id: tenantId }];
      }
      return [];
    }),
  );
  return { database, statements };
});

describe('scoped generation read', () => {
  it.effect('observes the generation inside the scoped owner transaction, opening nothing of its own', () =>
    Effect.gen(function* sameTransaction() {
      const { database, statements } = yield* harness;
      const state = yield* database.transaction((transaction) =>
        installOperationalScope(transaction, scope).pipe(
          Effect.flatMap((executor) => {
            const before = statements.length;
            return read(executor)
              .readGeneration(unit)
              .pipe(Effect.map((generation) => ({ generation, issued: statements.slice(before) })));
          }),
        ),
      );
      // A unit without a rebuild row reads as the unbuilt state, never as verified coverage.
      expect(state.generation).toMatchObject({ activeRevision: '0', coverageVerified: false });
      // Exactly one statement, the rebuild row of the unit, inside the one transaction.
      expect(state.issued).toHaveLength(1);
      expect(state.issued[0]).toContain(REBUILDS);
      expect(statements.filter((statement) => /^\s*begin/iu.test(statement))).toHaveLength(1);
      expect(statements.some((statement) => /isolation level|savepoint/iu.test(statement))).toBe(false);
    }),
  );

  it.effect('refuses a unit of another tenant and an unregistered unit before reading anything', () =>
    Effect.gen(function* refusals() {
      const { database, statements } = yield* harness;
      const outcomes = yield* database.transaction((transaction) =>
        installOperationalScope(transaction, scope).pipe(
          Effect.flatMap((executor) => {
            const before = statements.length;
            return Effect.all([
              Effect.exit(read(executor).readGeneration({ ...unit, tenantId: otherTenantId })),
              Effect.exit(
                read(executor).readGeneration({ ...unit, projection: { ...projection, projectionKey: 'test.other' } }),
              ),
            ]).pipe(Effect.map((exits) => ({ exits, issued: statements.slice(before) })));
          }),
        ),
      );
      expect(outcomes.exits.every(Exit.isFailure)).toBe(true);
      expect(outcomes.issued.filter((statement) => statement.includes(REBUILDS))).toEqual([]);
    }),
  );
});

import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import { Effect, Match, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { randomUUID } from 'node:crypto';

import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { catalogRelations } from '../../src/database/schema.ts';
import type { CatalogTransaction } from '../../src/database/types.ts';
import { brandPersistenceForScope } from '../../src/persistence/brand-persistence.ts';
import type { BrandMutationOutcome } from '../../src/persistence/brand-persistence.ts';
import { withUnrecordedStaffWrites } from '../support/recording-staff-writers.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

// Brand rows are delete-protected: every run uses a fresh Tenant in the disposable integration database.
const tenantId = randomUUID();
const principalId = randomUUID();
const brandRef = {
  moduleId: 'commerce.catalog',
  resourceId: randomUUID(),
  resourceType: 'commerce.catalog.brand',
  tenantId,
} as const;
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:brand-postgres-test:run:1',
    authMethod: 'system',
    principalId,
    tenantId,
  }),
  correlationId: 'brand-postgres-test',
};
/** The revision an applied change reached; any refusal is no revision. */
const appliedRevision = (outcome: BrandMutationOutcome) =>
  Match.value(outcome).pipe(
    Match.tag('applied', ({ result }) => result.revision),
    Match.orElse(() => {}),
  );
const invocation = () => ({ actionInvocationId: randomUUID(), principalId });
const evidence = { evidenceRefs: ['catalog-record:brand'], reason: 'PostgreSQL Brand change proof' } as const;

it.live('renames, retires and reactivates a Brand through the identity trigger', () =>
  Effect.scoped(
    Effect.gen(function* brandChanges() {
      const { runtime: runtimeClient } = yield* testDatabaseClients;
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, catalogRelations);
      const inTenant = <Value, Failure, Requirements>(
        operation: (
          service: ReturnType<typeof brandPersistenceForScope>,
        ) => Effect.Effect<Value, Failure, Requirements>,
      ) =>
        runtime.transaction((transaction: CatalogTransaction) =>
          Effect.gen(function* scopedBrandTransaction() {
            yield* transaction.execute(sql`select set_config('ontos.tenant_id', ${tenantId}, true)`, 'objects');
            // @ts-expect-error The test transaction intentionally lacks only Core's private scope brand.
            return yield* operation(brandPersistenceForScope(transaction, scope));
          }),
        );
      const created = yield* inTenant((service) =>
        service.create({ ...invocation(), payload: { ...evidence, brandRef, name: 'Alfa' } }),
      ).pipe(withUnrecordedStaffWrites);
      const renamed = yield* inTenant((service) =>
        service.rename({ ...invocation(), payload: { ...evidence, brandRef, expectedRevision: 1, name: 'Beta' } }),
      ).pipe(withUnrecordedStaffWrites);
      const retired = yield* inTenant((service) =>
        service.retire({ ...invocation(), payload: { ...evidence, brandRef, expectedRevision: 2 } }),
      ).pipe(withUnrecordedStaffWrites);
      const reactivated = yield* inTenant((service) =>
        service.reactivate({ ...invocation(), payload: { ...evidence, brandRef, expectedRevision: 3 } }),
      ).pipe(withUnrecordedStaffWrites);
      expect([created, renamed, retired, reactivated].map(appliedRevision)).toEqual([1, 2, 3, 4]);
    }),
  ).pipe(withStandInDatabaseClock),
);

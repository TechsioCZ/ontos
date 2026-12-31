import { SHELL_DATABASE_IDENTITY_ENROLLMENT } from '../../api/database-identity-enrollment.ts';
/*
 * A Voucher of one Seller in the case database, written by Promotion's own persistence (draft, ranking, publication and
 * code) under a system job scope. The purchase itself supplies the basis through Pricing and TAX.
 */
import type { OperationalScope } from '@app/core-runtime';
import { withFixtureStaffWriters } from '@app/core-runtime/testing/staff-writers';
import { PgClient } from '@effect/sql-pg';
import { Context, Effect, Layer, Redacted } from 'effect';
import { Reactivity } from 'effect/reactivity';

import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { withTrustedClock } from '../../../../packages/core-runtime/src/operations/transaction-time.ts';
import { layerTestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { seedCartVoucherOwner } from '../../../../verticals/promotion/tests/support/cart-voucher.fixture.ts';
import type { AccessAdminCase } from './access-admin-real-gate-fixture.ts';

class CaseDatabase extends Context.Service<CaseDatabase, TestDatabaseFromClient<typeof coreRelations>>()(
  '@app/shell-super-app/tests/support/commerce-storefront-voucher/CaseDatabase',
) {}

const caseDatabase = Effect.fn(function* caseDatabase(connectionString: string) {
  const client = yield* Layer.build(
    PgClient.layer({ url: Redacted.make(connectionString) }).pipe(Layer.provide(Reactivity.layer)),
  );
  const database = yield* Layer.build(
    layerTestDatabaseFromClient(CaseDatabase, Context.get(client, PgClient.PgClient), coreRelations),
  );
  return Context.get(database, CaseDatabase);
});

const id = () => globalThis.crypto.randomUUID();

/** One published Cart Voucher (10 percent) of the Seller for the Market, with the typed code provisioned for it. */
export const seedCartVoucher = Effect.fn('StorefrontVoucher.seed')(function* seedCartVoucher(
  accessCase: AccessAdminCase,
  input: {
    readonly code: string;
    readonly legalEntityId: string;
    readonly marketId: string;
    readonly tenantId: string;
  },
) {
  const runtime = yield* caseDatabase(accessCase.databases.runtime.connectionString);
  const scope = {
    authContextRef: `job:storefront-voucher:${id()}`,
    authMethod: 'system',
    correlationId: id(),
    legalEntityId: input.legalEntityId,
    principalId: id(),
    tenantId: input.tenantId,
  } satisfies OperationalScope;
  return yield* runtime.transaction((transaction) =>
    installOperationalScope(transaction, scope, SHELL_DATABASE_IDENTITY_ENROLLMENT)
      .pipe(Effect.flatMap((scoped) => withFixtureStaffWriters(seedCartVoucherOwner(scoped, scope, input))))
      .pipe(withTrustedClock(transaction)),
  );
});

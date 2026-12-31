/*
 * Owner facts of the anonymous Product proof in one case database: Catalog-ready Products made by Catalog's own
 * producer, and Assortment rules written by the owner's own persistence as the Assortment request login, in the
 * canonical spelling its anonymous reads require.
 */
import {
  ASSORTMENT_REQUEST_IDENTITY,
  SHELL_GATEWAY_ISSUER_IDENTITY,
  loadDatabaseIdentityConnections,
} from '@app/core-runtime';
import type { DatabaseIdentity, OperationalScope } from '@app/core-runtime';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { PgClient } from '@effect/sql-pg';
import { Context, DateTime, Effect, Layer, Redacted } from 'effect';
import { Reactivity } from 'effect/reactivity';

import {
  guestVisibilityFixture,
  identityConnectionString,
} from '../../../../verticals/assortment/tests/support/guest-visibility-fixture.ts';
import type { GuestVisibilityIdentities } from '../../../../verticals/assortment/tests/support/guest-visibility-fixture.ts';
import { produceCatalogSelection } from '../../../../verticals/catalog/tests/support/retired-sibling-receiver.fixture.ts';
import { nameProductInLocale } from '../../../../verticals/catalog/tests/support/localized-name.fixture.ts';
import { withUnrecordedStaffWrites } from '../../../../verticals/catalog/tests/support/recording-staff-writers.ts';
import { allowUnrecordedAxisValue } from '../../../../verticals/catalog/tests/support/unrecorded-axis-value.fixture.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { withTrustedClock } from '../../../../packages/core-runtime/src/operations/transaction-time.ts';
import { layerTestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { SHELL_DATABASE_IDENTITY_ENROLLMENT } from '../../api/database-identity-enrollment.ts';
import { replacedDatabase } from './access-admin-real-gate-fixture.ts';
import type { AccessAdminCase } from './access-admin-real-gate-fixture.ts';

class CaseDatabase extends Context.Service<CaseDatabase, TestDatabaseFromClient<typeof coreRelations>>()(
  '@app/shell-super-app/tests/support/commerce-storefront-products/CaseDatabase',
) {}

const casePgClient = Effect.fn(function* casePgClient(connectionString: string) {
  const client = yield* Layer.build(
    PgClient.layer({ url: Redacted.make(connectionString) }).pipe(Layer.provide(Reactivity.layer)),
  );
  return Context.get(client, PgClient.PgClient);
});

const caseDatabaseOver = Effect.fn(function* caseDatabaseOver(client: PgClient.PgClient) {
  const database = yield* Layer.build(layerTestDatabaseFromClient(CaseDatabase, client, coreRelations));
  return Context.get(database, CaseDatabase);
});

const caseDatabase = Effect.fn(function* caseDatabase(connectionString: string) {
  return yield* caseDatabaseOver(yield* casePgClient(connectionString));
});

/** One platform login's own connection, pointed at the case database the access case cloned. */
const caseIdentityClient = Effect.fn(function* caseIdentityClient(
  accessCase: AccessAdminCase,
  identity: DatabaseIdentity,
) {
  const connections = yield* loadDatabaseIdentityConnections({
    enrollment: defineDatabaseIdentityEnrollment([]),
    envPath: '/dev/null',
  });
  const caseName = new URL(accessCase.databases.runtime.connectionString).pathname.slice(1);
  return yield* casePgClient(replacedDatabase(yield* identityConnectionString(connections, identity), caseName));
});

/** The scope under which a fixture writes a Tenant's Catalog facts, as its own system job. */
const catalogJobScope = (tenantId: string, principalId: string) =>
  ({
    authContextRef: `job:storefront-products:${globalThis.crypto.randomUUID()}`,
    authMethod: 'system',
    correlationId: globalThis.crypto.randomUUID(),
    principalId,
    tenantId,
  }) satisfies OperationalScope;

export interface SeededProduct {
  readonly categoryId: string;
  readonly productId: string;
  /** Set for the Product one of whose Variants was given no unit. */
  readonly unitless?: true;
}

/** `count` Catalog-ready ACTIVE Products named in `en` only, each with one Category of its own, in id order. */
export const seedCatalogProducts = Effect.fn(function* seedCatalogProducts(
  accessCase: AccessAdminCase,
  input: { readonly count: number; readonly tenantId: string; readonly withOneUnitlessVariant?: true },
) {
  const runtime = yield* caseDatabase(accessCase.databases.runtime.connectionString);
  const principalId = globalThis.crypto.randomUUID();
  const scope = catalogJobScope(input.tenantId, principalId);
  const effectiveAt = DateTime.toDateUtc(yield* DateTime.now);
  // The seeded Products are storefront facts; their OntOS Search staff entries are not part of these suites.
  const { made: productIds, unitlessProductId } = yield* runtime.transaction((transaction) =>
    Effect.gen(function* produceProducts() {
      const scoped = yield* installOperationalScope(transaction, scope, SHELL_DATABASE_IDENTITY_ENROLLMENT);
      const made: string[] = [];
      const first = yield* produceCatalogSelection(scoped, scope, principalId, effectiveAt, undefined, false);
      made.push(first.selected.productRef.resourceId);
      let unitlessId: string | undefined;
      while (made.length < input.count) {
        const unitless = input.withOneUnitlessVariant === true && made.length === input.count - 1;
        const next = yield* produceCatalogSelection(
          scoped,
          scope,
          principalId,
          effectiveAt,
          first.ownerDefinitions,
          false,
          { unitlessAlternate: unitless },
        );
        made.push(next.selected.productRef.resourceId);
        unitlessId = unitless ? next.selected.productRef.resourceId : unitlessId;
      }
      return { made, unitlessProductId: unitlessId };
    })
      .pipe(withUnrecordedStaffWrites)
      .pipe(withTrustedClock(transaction)),
  );
  const assigned = yield* accessCase.admin
    .unsafe<{ readonly category_id: string; readonly product_id: string }>(
      `select product_id, category_id from catalog.product_category_assignments
       where tenant_id = '${input.tenantId}'`,
    )
    .pipe(Effect.orDie);
  const categories = new Map(assigned.map((row) => [row.product_id, row.category_id]));
  return productIds.toSorted().map((productId): SeededProduct => {
    const seeded = { categoryId: categories.get(productId) ?? '', productId };
    return productId === unitlessProductId ? { ...seeded, unitless: true } : seeded;
  });
});

/**
 * Names Products in further locales through Catalog's own localized-facts persistence, with its staff writers stubbed:
 * the producer above names them in `en` only, and a storefront reads a Product in the locale of its language.
 */
export const nameCatalogProducts = Effect.fn(function* nameCatalogProducts(
  accessCase: AccessAdminCase,
  input: { readonly locales: readonly string[]; readonly productIds: readonly string[]; readonly tenantId: string },
) {
  const runtime = yield* caseDatabase(accessCase.databases.runtime.connectionString);
  const principalId = globalThis.crypto.randomUUID();
  const scope = catalogJobScope(input.tenantId, principalId);
  const names = input.productIds.flatMap((productId, index) =>
    input.locales.map((locale) => ({ locale, name: `Fixture product ${index + 1} ${locale}`, productId })),
  );
  return yield* runtime.transaction((transaction) =>
    installOperationalScope(transaction, scope, SHELL_DATABASE_IDENTITY_ENROLLMENT)
      .pipe(
        Effect.flatMap((scoped) =>
          Effect.forEach(
            names,
            ({ locale, name, productId }) =>
              nameProductInLocale(scoped, scope, {
                actionInvocationId: globalThis.crypto.randomUUID(),
                locale,
                name,
                principalId,
                productId,
              }),
            { concurrency: 1 },
          ),
        ),
        Effect.flatMap((outcomes) =>
          outcomes.every(({ kind }) => kind === 'CHANGED')
            ? Effect.void
            : Effect.die('Catalog did not record a localized name'),
        ),
        withUnrecordedStaffWrites,
      )
      .pipe(withTrustedClock(transaction)),
  );
});

/** Lets the Product's Variant Axis take a value that none of its recorded Variants has. */
export const allowUnrecordedVariantValue = Effect.fn(function* allowUnrecordedVariantValue(
  accessCase: AccessAdminCase,
  input: { readonly productId: string; readonly tenantId: string },
) {
  const runtime = yield* caseDatabase(accessCase.databases.runtime.connectionString);
  const principalId = globalThis.crypto.randomUUID();
  const scope = catalogJobScope(input.tenantId, principalId);
  return yield* runtime.transaction((transaction) =>
    installOperationalScope(transaction, scope, SHELL_DATABASE_IDENTITY_ENROLLMENT)
      .pipe(
        Effect.flatMap((scoped) =>
          allowUnrecordedAxisValue(scoped, scope, { principalId, productId: input.productId }),
        ),
      )
      .pipe(withTrustedClock(transaction)),
  );
});

/** The company's own Assortment policy, as its staff would publish it for this Tenant. */
export const assortmentPolicyOf = Effect.fn(function* assortmentPolicyOf(
  accessCase: AccessAdminCase,
  identities: Required<GuestVisibilityIdentities>,
) {
  // Only an enrolled login installs a scope on demo: the rules are written as Assortment's request login under the
  // gateway scope grant the Shell issuer registers for it, as Assortment's own Actions write them.
  const adminClient = yield* casePgClient(accessCase.databases.admin.connectionString);
  const admin = yield* caseDatabaseOver(adminClient);
  const issuer = yield* caseIdentityClient(accessCase, SHELL_GATEWAY_ISSUER_IDENTITY);
  const runtime = yield* caseDatabaseOver(yield* caseIdentityClient(accessCase, ASSORTMENT_REQUEST_IDENTITY));
  return guestVisibilityFixture({ admin, gateway: { admin: adminClient, issuer }, runtime }, identities).bind;
});

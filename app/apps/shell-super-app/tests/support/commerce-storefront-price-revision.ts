import { SHELL_DATABASE_IDENTITY_ENROLLMENT } from '../../api/database-identity-enrollment.ts';
/*
 * A change of a Variant's Current display price that is effective at once, written by Pricing's own persistence the way its
 * `revise-price` Action writes it (intent `VALUE_ONLY_CURRENT`, a source assertion that supersedes the one before it), for
 * the E29 Cart's price reconfirmation journeys (#2000). The Action itself needs staff admission, which these journeys are
 * not about, so, as with the seed of the price (`seedDisplayPrices`), the persistence is called under a job scope: that is
 * a SUBSTITUTE of the staff admission and the Action transport, never of Pricing's own write of the revision.
 */
import type { OperationalScope } from '@app/core-runtime';
import { PriceIdentityKeySchema } from '@app/pricing-contracts/domain/price-definition';
import { PgClient } from '@effect/sql-pg';
import { Context, DateTime, Effect, Layer, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';

import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { withTrustedClock } from '../../../../packages/core-runtime/src/operations/transaction-time.ts';
import { layerTestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { reviseStorefrontPrice } from '../../../../verticals/pricing/tests/support/storefront-price.fixture.ts';
import type { AccessAdminCase } from './access-admin-real-gate-fixture.ts';

class RevisionDatabase extends Context.Service<RevisionDatabase, TestDatabaseFromClient<typeof coreRelations>>()(
  '@app/shell-super-app/tests/support/commerce-storefront-price-revision/RevisionDatabase',
) {}

interface PriceRow {
  readonly basis_quantity: string;
  readonly catalog_selection: unknown;
  readonly channel_id: string;
  readonly currency_code: string;
  readonly market_id: string;
  readonly price_group_selector: unknown;
  readonly price_id: string;
  readonly unit_ref: unknown;
}

/** What the one Current price of a Variant is changed to, and what its revision was before. */
export interface PriceRevisionInput {
  readonly amount: string;
  readonly legalEntityId: string;
  readonly tenantId: string;
  readonly variantId: string;
}

const revisionDatabase = Effect.fn(function* revisionDatabase(connectionString: string) {
  const client = yield* Layer.build(
    PgClient.layer({ url: Redacted.make(connectionString) }).pipe(Layer.provide(Reactivity.layer)),
  );
  const database = yield* Layer.build(
    layerTestDatabaseFromClient(RevisionDatabase, Context.get(client, PgClient.PgClient), coreRelations),
  );
  return Context.get(database, RevisionDatabase);
});

const uuid = Effect.sync(() => globalThis.crypto.randomUUID());

/**
 * Makes `amount` the Current price of the Variant at once: the revision starts a second ago, so the database clock sees it
 * as effective and the next purchase-purpose pricing issues other terms.
 */
export const revisePriceNow = Effect.fn(function* revisePriceNow(
  accessCase: AccessAdminCase,
  input: PriceRevisionInput,
) {
  const { amount, legalEntityId, tenantId, variantId } = input;
  const [row] = yield* accessCase.admin
    .unsafe<PriceRow>(
      `select price_id, catalog_selection, channel_id, market_id, currency_code, unit_ref, basis_quantity::text as basis_quantity, price_group_selector
         from pricing.prices
        where tenant_id = '${tenantId}' and legal_entity_id = '${legalEntityId}'
          and catalog_selection -> 'variantRef' ->> 'resourceId' = '${variantId}'
        order by created_at desc limit 1`,
    )
    .pipe(Effect.orDie);
  if (row === undefined) {
    return yield* Effect.die(new Error('the Variant has no Price'));
  }
  const [previous] = yield* accessCase.admin
    .unsafe<{ readonly source_assertion_id: string }>(
      `select a.source_assertion_id from pricing.price_source_assertions a
         join pricing.price_revisions r on r.tenant_id = a.tenant_id and r.price_revision_id = a.price_revision_id
        where a.tenant_id = '${tenantId}' and a.price_id = '${row.price_id}'
        order by r.revision_number desc limit 1`,
    )
    .pipe(Effect.orDie);
  if (previous === undefined) {
    return yield* Effect.die(new Error('the Price has no source assertion to supersede'));
  }
  const identityKey = yield* Schema.decodeUnknownEffect(PriceIdentityKeySchema)({
    catalogSelection: row.catalog_selection,
    commercialScope: { channelId: row.channel_id, marketId: row.market_id, sellingLegalEntityId: legalEntityId },
    currencyCode: row.currency_code,
    priceGroupSelector: row.price_group_selector,
    unitBasis: { quantity: row.basis_quantity.replace(/\.0+$/u, ''), unitRef: row.unit_ref },
  });
  const principalId = yield* uuid;
  const scope: OperationalScope = {
    authContextRef: `job:storefront-price-revision:${globalThis.crypto.randomUUID()}`,
    authMethod: 'system',
    correlationId: globalThis.crypto.randomUUID(),
    legalEntityId,
    principalId,
    tenantId,
  };
  // A second in the past, so the database clock sees the revision as effective.
  const effectiveFrom = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { seconds: 1 }));
  const runtime = yield* revisionDatabase(accessCase.databases.runtime.connectionString);
  return yield* runtime.transaction((transaction) =>
    installOperationalScope(transaction, scope, SHELL_DATABASE_IDENTITY_ENROLLMENT)
      .pipe(
        Effect.flatMap((scoped) =>
          reviseStorefrontPrice(scoped, scope, {
            amount,
            effectiveFrom,
            identityKey,
            priceId: row.price_id,
            supersededSourceAssertionId: previous.source_assertion_id,
          }),
        ),
      )
      .pipe(withTrustedClock(transaction)),
  );
}, Effect.orDie);

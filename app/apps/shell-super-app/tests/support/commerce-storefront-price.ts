/*
 * Owner facts of the composed display price proof (#895) in one case database: the company's default Purchase Currency
 * in Customer Context, Pricing's supported currency and one Current price, written by Pricing's own fixture.
 */
import type { OperationalScope } from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import { sql as statement } from 'drizzle-orm';
import { Context, DateTime, Effect, Layer, Redacted } from 'effect';
import { Reactivity } from 'effect/reactivity';

import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { withTrustedClock } from '../../../../packages/core-runtime/src/operations/transaction-time.ts';
import { layerTestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import {
  seedStorefrontCurrency,
  seedStorefrontPrice,
} from '../../../../verticals/pricing/tests/support/storefront-price.fixture.ts';
import { SHELL_DATABASE_IDENTITY_ENROLLMENT } from '../../api/database-identity-enrollment.ts';
import type { AccessAdminCase } from './access-admin-real-gate-fixture.ts';
import { sqlOf } from './commerce-storefront-customer.ts';

class PriceDatabase extends Context.Service<PriceDatabase, TestDatabaseFromClient<typeof coreRelations>>()(
  '@app/shell-super-app/tests/support/commerce-storefront-price/PriceDatabase',
) {}

const priceDatabase = Effect.fn(function* priceDatabase(connectionString: string) {
  const client = yield* Layer.build(
    PgClient.layer({ url: Redacted.make(connectionString) }).pipe(Layer.provide(Reactivity.layer)),
  );
  const database = yield* Layer.build(
    layerTestDatabaseFromClient(PriceDatabase, Context.get(client, PgClient.PgClient), coreRelations),
  );
  return Context.get(database, PriceDatabase);
});

const jobScope = (tenantId: string, principalId: string) =>
  ({
    authContextRef: `job:storefront-price:${globalThis.crypto.randomUUID()}`,
    authMethod: 'system',
    correlationId: globalThis.crypto.randomUUID(),
    principalId,
    tenantId,
  }) satisfies OperationalScope;

/** The Unit Catalog states the Variant's quantity in. */
export const unitOfVariant = Effect.fn(function* unitOfVariant(
  accessCase: Pick<AccessAdminCase, 'admin'>,
  variantId: string,
) {
  const [row] = yield* accessCase.admin
    .unsafe<{ readonly unit_id: string }>(
      `select unit_id from catalog.variant_unit_divisibility where variant_id = '${variantId}'`,
    )
    .pipe(Effect.orDie);
  return row?.unit_id ?? '';
});

/** The company's default Purchase Currency, as its staff would publish it. */
export const seedDefaultCurrencyPolicy = Effect.fn(function* seedDefaultCurrencyPolicy(
  accessCase: Pick<AccessAdminCase, 'admin'>,
  input: { readonly currencyCode: string; readonly legalEntityId: string; readonly tenantId: string },
) {
  const sql = sqlOf(accessCase);
  const { currencyCode, legalEntityId, tenantId } = input;
  // A default decides which currency; a constraint says which are allowed at all.
  for (const kind of ['ALLOWED_CURRENCY_CONSTRAINT', 'DEFAULT_CURRENCY']) {
    yield* sql(
      `insert into commerce_customer_context.purchase_currency_policy_revisions
         (policy_revision_id, tenant_id, legal_entity_id, scope_kind, effective_from, applicable_from, lifecycle,
          idempotency_key, action_invocation_id, actor_principal_id, reason, rule_kind, currency_code)
       values (gen_random_uuid(), '${tenantId}', '${legalEntityId}', 'SELLER', now() - interval '1 day',
               now() - interval '1 day', 'ACTIVE', 'd24-price-${kind}', gen_random_uuid(), gen_random_uuid(),
               'D24 composed proof', '${kind}', '${currencyCode}')`,
    );
  }
  yield* sql(
    `insert into commerce_customer_context.customer_commerce_policy_completeness_generations
       (tenant_id, legal_entity_id, field_family, generation, predicate_ref, owner_revision, observed_at)
     values ('${tenantId}', '${legalEntityId}', 'PURCHASE_CURRENCY', 1,
             'commerce.customer-context.policy.purchase_currency.current', 'PURCHASE_CURRENCY:1',
             now() - interval '1 day')`,
  );
});

export interface PricedVariant {
  readonly amount: string;
  /** The Channel the price is for; B2C unless stated. */
  readonly channelId?: 'B2B' | 'B2C';
  readonly productId: string;
  readonly unitId: string;
  readonly variantId: string;
}

/** One default currency, its Pricing support and one Current price per stated Variant. */
export const seedDisplayPrices = Effect.fn(function* seedDisplayPrices(
  accessCase:
    | Pick<AccessAdminCase, 'admin' | 'databases'>
    | { readonly admin: PgClient.PgClient; readonly runtime: TestDatabaseFromClient<typeof coreRelations> },
  input: {
    readonly currencyCode: string;
    readonly legalEntityId: string;
    readonly marketId: string;
    /** Only the prices: the company's currency policy and the storefront currency are held already. */
    readonly pricesOnly?: boolean;
    readonly tenantId: string;
    readonly variants: readonly PricedVariant[];
  },
) {
  if (input.pricesOnly !== true) {
    yield* seedDefaultCurrencyPolicy(accessCase, input);
  }
  const runtime =
    'runtime' in accessCase ? accessCase.runtime : yield* priceDatabase(accessCase.databases.runtime.connectionString);
  const scope = jobScope(input.tenantId, globalThis.crypto.randomUUID());
  const { currencyCode, legalEntityId, marketId } = input;
  // In the past, so the database clock never sees a price that is not yet effective.
  const effectiveFrom = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { minutes: 5 }));
  if (input.pricesOnly !== true) {
    yield* runtime.transaction((transaction) =>
      installOperationalScope(transaction, scope, SHELL_DATABASE_IDENTITY_ENROLLMENT)
        .pipe(Effect.flatMap((scoped) => seedStorefrontCurrency(scoped, scope, { currencyCode, effectiveFrom })))
        .pipe(withTrustedClock(transaction)),
    );
  }
  const companyScope = { ...scope, legalEntityId };
  const witnesses = yield* runtime.transaction((transaction) =>
    installOperationalScope(transaction, companyScope, SHELL_DATABASE_IDENTITY_ENROLLMENT)
      .pipe(
        Effect.flatMap((scoped) =>
          Effect.forEach(
            input.variants,
            (variant) =>
              seedStorefrontPrice(scoped, companyScope, { ...variant, currencyCode, effectiveFrom, marketId }),
            { concurrency: 1 },
          ),
        ),
      )
      .pipe(withTrustedClock(transaction)),
  );
  const revisePrice = (revise: (typeof witnesses)[number]['revise'], amount: string) =>
    runtime.transaction((transaction) =>
      Effect.gen(function* reviseCurrent() {
        const scoped = yield* installOperationalScope(transaction, companyScope, SHELL_DATABASE_IDENTITY_ENROLLMENT);
        const [clock] = yield* transaction.execute<{ readonly instant: Date }>(
          statement`select clock_timestamp() as instant`,
          'objects',
        );
        if (!clock) {
          return yield* Effect.die('Missing database clock');
        }
        return yield* revise(scoped, amount, clock.instant);
      }).pipe(withTrustedClock(transaction)),
    );
  return witnesses.map(({ priceId, revise, sourceAssertionId }) => ({
    priceId,
    revise: (amount: string) => revisePrice(revise, amount),
    sourceAssertionId,
  }));
});

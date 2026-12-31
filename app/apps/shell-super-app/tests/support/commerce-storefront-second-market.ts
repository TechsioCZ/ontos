import { SHELL_DATABASE_IDENTITY_ENROLLMENT } from '../../api/database-identity-enrollment.ts';
/*
 * A second eligible Market for the world's Storefront (E29 #1930, #346, #1906), written by the Market Catalog owner's own
 * scoped routines (`create_market`, `associate_storefront`), the ones its Actions call, and not by the table inserts of the
 * world's first Market (`seedMarket`). Launch sells in CZK only, so the second Market has the same currency, seller,
 * Storefront and Channel as the first and another Market code, another price list (Pricing writes prices per Market) and
 * its own Assortment policy and stock, which the callers state with the existing seed helpers for the returned Market.
 */
import { PgClient } from '@effect/sql-pg';
import { defineScopedRoutine } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { Context, DateTime, Effect, Layer, Option, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';

import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { withTrustedClock } from '../../../../packages/core-runtime/src/operations/transaction-time.ts';
import { layerTestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import type { AccessAdminCase } from './access-admin-real-gate-fixture.ts';
import { ComposedFixtureFailure } from './commerce-storefront-world.ts';
import { createMarket } from './owner-seeds.ts';
import type { OwnerActionStaff } from './owner-actions.ts';

/** The two Market Catalog routines the fixture calls, declared as the owner declares them (its persistence source is private to it). */
const marketRoutine = (name: string, routineKey: string) =>
  defineScopedRoutine({
    name,
    ownerModuleKey: 'commerce.market-catalog',
    parameters: [
      { source: 'tenantId', type: 'uuid' },
      { source: 'legalEntityId', type: 'uuid' },
      { source: 'input', type: 'jsonb' },
    ] as const,
    resultSchema: Schema.Struct({ payload: Schema.Unknown }),
    routineKey,
    schema: 'commerce_market_catalog',
  });
const createMarketRoutine = marketRoutine('create_market', 'market-administration.create');
const associateStorefrontRoutine = marketRoutine('associate_storefront', 'market-administration.associate-storefront');

class MarketDatabase extends Context.Service<MarketDatabase, TestDatabaseFromClient<typeof coreRelations>>()(
  '@app/shell-super-app/tests/support/commerce-storefront-second-market/MarketDatabase',
) {}

const marketDatabase = Effect.fn(function* marketDatabase(connectionString: string) {
  const client = yield* Layer.build(
    PgClient.layer({ url: Redacted.make(connectionString) }).pipe(Layer.provide(Reactivity.layer)),
  );
  const database = yield* Layer.build(
    layerTestDatabaseFromClient(MarketDatabase, Context.get(client, PgClient.PgClient), coreRelations),
  );
  return Context.get(database, MarketDatabase);
});

const uuid = Effect.sync(() => globalThis.crypto.randomUUID());

const DefinitionRevisionIdSchema = Schema.String.pipe(Schema.brand('CommerceMarketDefinitionRevisionId'));
const CreatedSchema = Schema.Struct({
  _tag: Schema.Literal('created'),
  definitionRevisionId: DefinitionRevisionIdSchema,
});
const AssociatedSchema = Schema.Struct({ _tag: Schema.Literal('associated') });

/** The payload of the owner's first answer row, as the schema reads it; anything else is not the answer wanted. */
const answerOf = <A, I>(schema: Schema.Codec<A, I>, rows: readonly { readonly payload: unknown }[]) =>
  Schema.decodeUnknownOption(schema)(rows[0]?.payload);

export interface SecondMarket {
  readonly businessCode: string;
  readonly marketId: string;
}

/**
 * One ACTIVE Market of the seller in the Storefront's Channel (B2C), with a CZ jurisdiction and the Czech locale, created
 * and associated with the Storefront application by the owner's routines under the seller's operational scope. The
 * completeness generation advances in the routines themselves, so the Market belongs to the eligible set at once.
 */
export const seedSecondMarket = Effect.fn(function* seedSecondMarket(
  accessCase: AccessAdminCase,
  input: {
    readonly businessCode: string;
    readonly sellingLegalEntityId: string;
    /** The Tenant's staff of a world that seeds by Actions: the Market is then created and associated by Market Catalog's Actions. */
    readonly staff?: OwnerActionStaff | null;
    readonly storefrontAppId: string;
    readonly tenantId: string;
  },
) {
  const { businessCode, sellingLegalEntityId, storefrontAppId, tenantId } = input;
  if (input.staff !== undefined && input.staff !== null) {
    const marketId = yield* createMarket(input.staff, {
      appId: storefrontAppId,
      businessCode,
      sellingLegalEntityId,
      tenantId,
    });
    return { businessCode, marketId } satisfies SecondMarket;
  }
  const runtime = yield* marketDatabase(accessCase.databases.runtime.connectionString);
  const principalId = yield* uuid;
  const scope = {
    authContextRef: `job:second-market:${globalThis.crypto.randomUUID()}`,
    authMethod: 'system',
    correlationId: globalThis.crypto.randomUUID(),
    legalEntityId: sellingLegalEntityId,
    principalId,
    tenantId,
  } satisfies OperationalScope;
  const marketId = yield* uuid;
  const associationId = yield* uuid;
  // In the past, so no clock of a reader sees a Market that is not yet in force.
  const startsAt = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { days: 2 }));
  const recordedAt = DateTime.formatIso(yield* DateTime.now);
  const sellingLegalEntityRef = {
    moduleId: 'commerce.legal-entity',
    resourceId: sellingLegalEntityId,
    resourceType: 'commerce.legal-entity.selling-legal-entity',
    tenantId,
  };
  const created = yield* runtime.transaction((transaction) =>
    Effect.gen(function* creating() {
      const scoped = yield* installOperationalScope(transaction, scope, SHELL_DATABASE_IDENTITY_ENROLLMENT);
      const actionInvocationId = yield* uuid;
      return answerOf(
        CreatedSchema,
        yield* scoped.invoke(createMarketRoutine, [
          {
            actionInvocationId,
            channels: ['B2C'],
            effectivePeriod: { startsAt },
            jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
            lifecycle: 'ACTIVE',
            marketCode: businessCode,
            marketId,
            principalId,
            purpose: 'Second Market of the Market choice journey',
            reason: 'E29 Market choice fixture',
            recordedAt,
            sellingLegalEntityRef,
            supportedLocales: ['cs-CZ'],
          },
        ]),
      );
    }).pipe(withTrustedClock(transaction)),
  );
  if (Option.isNone(created)) {
    return yield* new ComposedFixtureFailure({ reason: 'Market Catalog create_market did not create the Market' });
  }
  const { definitionRevisionId } = created.value;
  const associated = yield* runtime.transaction((transaction) =>
    Effect.gen(function* associating() {
      const scoped = yield* installOperationalScope(transaction, scope, SHELL_DATABASE_IDENTITY_ENROLLMENT);
      return answerOf(
        AssociatedSchema,
        yield* scoped.invoke(associateStorefrontRoutine, [
          {
            actionInvocationId: yield* uuid,
            associationId,
            channel: 'B2C',
            effectivePeriod: { startsAt },
            expectedMarketDefinitionRevisionRef: { resourceId: definitionRevisionId },
            marketRef: { resourceId: marketId, tenantId },
            principalId,
            provenance: { kind: 'MIGRATION', reference: 'e29-market-choice' },
            reason: 'E29 Market choice fixture',
            recordedAt,
            sellingLegalEntityRef,
            storefrontRef: { appId: storefrontAppId, tenantId },
          },
        ]),
      );
    }).pipe(withTrustedClock(transaction)),
  );
  if (Option.isNone(associated)) {
    return yield* new ComposedFixtureFailure({
      reason: 'Market Catalog associate_storefront did not associate the Market with the Storefront',
    });
  }
  return { businessCode, marketId } satisfies SecondMarket;
});

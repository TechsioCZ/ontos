/**
 * E29 D2 (change 1): the holder's own Current Purchasing Subject restrictions are read in process from this owner's
 * rows under the request role and decide the Market eligibility of a purchase-purpose context, instead of the Market
 * owner reading them back as a relay of whoever asks.
 */
import { randomUUID } from 'node:crypto';

import { scopedRoutineInvokerFromTransaction } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import type { ResolveCommerceMarketRequest } from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import type { PurchasePurposeHolder } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { sql } from 'drizzle-orm';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { commerceCustomerContextRelations } from '../../src/database/schema.ts';
import type { CommerceCustomerContextTransaction } from '../../src/database/types.ts';
import { purchasePurposeSubjectRestrictionsForTransaction } from '../../src/persistence/purchase-purpose-subject-restrictions.ts';
import { purchasePurposeMarketEligibility } from '../../src/services/purchase-purpose-market.ts';
import type {
  PurchasePurposeMarketCall,
  PurchasePurposeMarketClaim,
} from '../../src/services/purchase-purpose-market.ts';
import { marketResolved } from '../support/purchase-purpose-market-fixtures.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const schemaName = 'commerce_customer_context';

interface RoutineRow extends Record<string, unknown> {
  readonly outcome: string;
  readonly payload: { readonly profileRef?: { readonly resourceId: string } } | null;
}

it.live('decides the Market of a Retail holder from its own profile row, under the request role', () =>
  Effect.scoped(
    Effect.gen(function* postgresRestrictions() {
      const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
      const admin = yield* makeTestDatabaseFromClient(adminClient, commerceCustomerContextRelations);
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, commerceCustomerContextRelations);

      const tenantId = randomUUID();
      const legalEntityId = randomUUID();
      const principalId = randomUUID();
      const storefrontId = randomUUID();
      const marketId = randomUUID();
      const at = '2026-09-28T10:00:00.000Z';
      const scope = {
        authMethod: 'system',
        correlationId: randomUUID(),
        legalEntityId,
        principalId,
        tenantId,
      } satisfies OperationalScope;

      const inScope = <Value, Failure>(
        operation: (transaction: CommerceCustomerContextTransaction) => Effect.Effect<Value, Failure>,
      ) =>
        runtime.transaction((transaction) =>
          Effect.gen(function* runInScope() {
            yield* transaction.execute(
              sql`select set_config('ontos.tenant_id', ${tenantId}, true), set_config('ontos.legal_entity_id', ${legalEntityId}, true)`,
              'objects',
            );
            return yield* operation(transaction);
          }),
        );

      yield* Effect.addFinalizer(() =>
        admin
          .transaction((transaction) =>
            Effect.gen(function* cleanupFixture() {
              yield* transaction.execute(sql`set local session_replication_role = 'replica'`);
              for (const table of [
                'customer_profile_lifecycle_history',
                'retail_customer_profiles',
                'customer_profiles',
              ]) {
                yield* transaction.execute(
                  sql`delete from ${sql.identifier(schemaName)}.${sql.identifier(table)} where tenant_id = ${tenantId}::uuid`,
                );
              }
            }),
          )
          .pipe(Effect.orDie),
      );

      const profileResourceId = yield* inScope((transaction) =>
        Effect.gen(function* createProfile() {
          const ensured = yield* transaction.execute<RoutineRow>(
            sql`select * from ${sql.identifier(schemaName)}.ensure_retail_profile(
              ${tenantId}::uuid, ${legalEntityId}::uuid, ${`restrictions-proof-${randomUUID()}`}::text, null::text,
              'AUTHENTICATED'::text, ${at}::timestamptz, 'AUTHORIZED_ONBOARDING'::text,
              ${randomUUID()}::uuid, ${principalId}::uuid
            )`,
            'objects',
          );
          const created = ensured[0]?.payload?.profileRef?.resourceId;
          expect(ensured[0]?.outcome).toBe('PROFILE_CREATED');
          if (created === undefined) {
            throw new Error('The Retail profile owner routine returned no profile reference');
          }
          return created;
        }),
      );

      const holder: PurchasePurposeHolder = {
        kind: 'PRINCIPAL',
        principalId,
        purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId },
      };
      const claim: PurchasePurposeMarketClaim = {
        channelId: 'B2C',
        holder,
        marketId,
        sellingLegalEntityId: legalEntityId,
        storefrontId,
        tenantId,
      };
      const routineScope = { legalEntityId, principalId, tenantId };
      const seen: ResolveCommerceMarketRequest[] = [];
      const askMarket: PurchasePurposeMarketCall = (request) => {
        seen.push(request);
        return Effect.succeed({
          _tag: 'Ok' as const,
          value: marketResolved({ sellingLegalEntityId: legalEntityId, tenantId }, marketId),
        });
      };
      const verdictIn = Effect.fn('verdictIn')(function* verdictIn(
        transaction: CommerceCustomerContextTransaction,
        asked: PurchasePurposeMarketClaim,
      ) {
        const invoker = scopedRoutineInvokerFromTransaction(
          (statement) => transaction.execute<Record<string, never>>(statement, 'objects'),
          routineScope,
        );
        const port = yield* purchasePurposeMarketEligibility(
          askMarket,
          { legalEntityId, storefrontId, tenantId },
          asked,
          undefined,
          purchasePurposeSubjectRestrictionsForTransaction(invoker, scope),
        );
        return yield* port
          .verify(asked)
          .pipe(Effect.catchTag('PurchasePurposeOwnerUnavailable', ({ reason }) => Effect.succeed(reason)));
      });
      const verdictOf = (asked: PurchasePurposeMarketClaim) => inScope((transaction) => verdictIn(transaction, asked));

      // An active profile of this company admits the Market for its own Channel, and the Market owner is not told who asks.
      expect(yield* verdictOf(claim)).toBe('ELIGIBLE');
      expect(seen.map(({ subject }) => subject)).toStrictEqual([undefined]);
      // A Retail profile is B2C only, and a claim of another company never reaches its restrictions.
      expect(yield* verdictOf({ ...claim, channelId: 'B2B' })).toBe('NOT_ELIGIBLE');
      expect(yield* verdictOf({ ...claim, sellingLegalEntityId: randomUUID() })).toBe('NOT_ELIGIBLE');
      // A profile this company does not have is no restriction that can be read: unverifiable, never eligible.
      const unknown: PurchasePurposeHolder = {
        ...holder,
        purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: randomUUID() },
      };
      expect(yield* verdictOf({ ...claim, holder: unknown })).toBe('MARKET_UNVERIFIABLE');
    }),
  ).pipe(withStandInDatabaseClock),
);

/**
 * E29 #1954: Customer Context states the Purchasing Context of the holder of a purchase-purpose context from its own
 * profile rows, read for the HOLDER's Principal under the request role (the caller of the Read is the Storefront
 * workload, never the holder). A Retail profile and a Counterparty Purchasing Profile that are ACTIVE are stated with
 * their revisions; one that is not ACTIVE, or that another Principal names, is refused.
 */
import { randomUUID } from 'node:crypto';

import { scopedRoutineInvokerFromTransaction } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import type { PurchasePurposeContextEvidence } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { sql } from 'drizzle-orm';
import { Effect, Option } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { commerceCustomerContextRelations } from '../../src/database/schema.ts';
import type { CommerceCustomerContextTransaction } from '../../src/database/types.ts';
import { purchasingContextOfVerifiedPurchase } from '../../src/services/purchase-purpose-purchasing-context.service.ts';
import { purchasingContextRightsForTransaction } from '../../src/services/storefront-purchasing-context.service.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const schemaName = 'commerce_customer_context';

interface RoutineRow extends Record<string, unknown> {
  readonly outcome: string;
  readonly payload: { readonly profileRef?: { readonly resourceId: string } } | null;
}

it.live('states a Retail holder and a Counterparty Buyer from their own profile rows, under the request role', () =>
  Effect.scoped(
    Effect.gen(function* postgresHolders() {
      const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
      const admin = yield* makeTestDatabaseFromClient(adminClient, commerceCustomerContextRelations);
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, commerceCustomerContextRelations);

      const tenantId = randomUUID();
      const legalEntityId = randomUUID();
      const holderPrincipalId = randomUUID();
      const storefrontId = randomUUID();
      const marketId = randomUUID();
      const counterpartyId = randomUUID();
      const at = '2026-09-28T10:00:00.000Z';
      // The workload that asks is not the holder: it is only the scope of the operation.
      const workload = {
        authMethod: 'system',
        correlationId: randomUUID(),
        legalEntityId,
        principalId: randomUUID(),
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
                'counterparty_purchasing_profiles',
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

      const routineRow = (statement: ReturnType<typeof sql>) =>
        inScope((transaction) =>
          Effect.gen(function* ensure() {
            const rows = yield* transaction.execute<RoutineRow>(statement, 'objects');
            const created = rows[0]?.payload?.profileRef?.resourceId;
            if (created === undefined) {
              return yield* Effect.die(`The owner routine returned no profile reference (${rows[0]?.outcome})`);
            }
            return created;
          }),
        );
      const retailProfileId = yield* routineRow(
        sql`select * from ${sql.identifier(schemaName)}.ensure_retail_profile(
          ${tenantId}::uuid, ${legalEntityId}::uuid, ${`holder-proof-${randomUUID()}`}::text, null::text,
          'AUTHENTICATED'::text, ${at}::timestamptz, 'AUTHORIZED_ONBOARDING'::text,
          ${randomUUID()}::uuid, ${holderPrincipalId}::uuid
        )`,
      );
      const counterpartyProfileId = yield* routineRow(
        sql`select * from ${sql.identifier(schemaName)}.ensure_counterparty_profile(
          ${tenantId}::uuid, ${legalEntityId}::uuid, ${counterpartyId}::text, '1'::text,
          ${counterpartyId}::text, '1'::text, ${at}::timestamptz, 'AUTHORIZED_ONBOARDING'::text,
          ${randomUUID()}::uuid, ${holderPrincipalId}::uuid
        )`,
      );

      const verified = (
        holder: PurchasePurposeContextEvidence['scope']['holder'],
        channelId: 'B2B' | 'B2C',
      ): PurchasePurposeContextEvidence => ({
        candidateDigest: 'a'.repeat(64),
        contextRef: `ccc:purchase:${'x'.repeat(40)}`,
        contextRevision: 'purchase-purpose.v1',
        currentness: {
          evaluatedAt: '2030-01-01T00:00:10.000Z',
          validFrom: '2030-01-01T00:00:00.000Z',
          validTo: '2030-01-01T00:05:00.000Z',
        },
        operation: 'PREPARE',
        purpose: 'PURCHASE',
        scope: { channelId, holder, marketId, sellingLegalEntityId: legalEntityId, storefrontId, tenantId },
        subjectAuthority: {
          kind: 'PROFILE',
          permission: 'commerce.cart.prepare',
          principalId: holderPrincipalId,
          subjectResourceId: retailProfileId,
        },
      });
      const retailHolder = {
        kind: 'PRINCIPAL',
        principalId: holderPrincipalId,
        purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: retailProfileId },
      } as const;
      const counterpartyHolder = {
        kind: 'PRINCIPAL',
        principalId: holderPrincipalId,
        purchasingSubject: { counterpartyResourceId: counterpartyId, kind: 'COUNTERPARTY' },
      } as const;

      const rightsOf = (transaction: CommerceCustomerContextTransaction) => (principalId: string) => {
        const routineScope = { legalEntityId, tenantId };
        return purchasingContextRightsForTransaction(
          scopedRoutineInvokerFromTransaction(
            (statement) => transaction.execute<Record<string, never>>(statement, 'objects'),
            routineScope,
          ),
          { ...workload, principalId },
        );
      };
      const stateIn = (
        evidence: PurchasePurposeContextEvidence,
        profile: Option.Option<string> = Option.some(counterpartyProfileId),
      ) =>
        inScope((transaction) =>
          purchasingContextOfVerifiedPurchase({
            contextRef: evidence.contextRef,
            facts: { counterpartyProfile: () => Effect.succeed(profile), rightsOf: rightsOf(transaction) },
            verified: evidence,
          }),
        );

      const retail = yield* stateIn(verified(retailHolder, 'B2C'));
      expect(retail).toMatchObject({
        evidence: {
          subjectAuthority: {
            actorPrincipalId: holderPrincipalId,
            kind: 'PROFILE',
            subjectAuthorityRef: retailProfileId,
            subjectAuthorityRevisionRef: expect.any(String),
          },
        },
        outcome: 'PURCHASE_CONTEXT_VERIFIED',
        request: { subject: { authorizationSubject: { kind: 'RETAIL' }, profileRef: { resourceId: retailProfileId } } },
      });
      const counterparty = yield* stateIn(verified(counterpartyHolder, 'B2B'));
      expect(counterparty).toMatchObject({
        evidence: {
          subjectAuthority: {
            partyAuthorityRef: counterpartyId,
            subjectAuthorityRef: counterpartyProfileId,
          },
        },
        outcome: 'PURCHASE_CONTEXT_VERIFIED',
        request: {
          subject: {
            authorizationSubject: { counterpartyRef: { resourceId: counterpartyId }, kind: 'COUNTERPARTY' },
            profileRef: {
              resourceId: counterpartyProfileId,
              resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
            },
          },
        },
      });
      // A profile this company does not have, and a Counterparty the holder holds no profile of, are never replaced.
      const unknown = {
        ...retailHolder,
        purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: randomUUID() },
      } as const;
      expect(yield* stateIn(verified(unknown, 'B2C'))).toMatchObject({ outcome: 'PURCHASE_CONTEXT_NOT_CURRENT' });
      expect(yield* stateIn(verified(counterpartyHolder, 'B2B'), Option.none())).toMatchObject({
        outcome: 'PURCHASE_CONTEXT_NOT_CURRENT',
      });
      // Another Counterparty than the one the profile belongs to is not stated for the holder.
      const other = {
        ...counterpartyHolder,
        purchasingSubject: { counterpartyResourceId: randomUUID(), kind: 'COUNTERPARTY' },
      } as const;
      expect(yield* stateIn(verified(other, 'B2B'))).toMatchObject({ outcome: 'PURCHASE_CONTEXT_NOT_CURRENT' });
    }),
  ).pipe(withStandInDatabaseClock),
);

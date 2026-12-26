/**
 * E29 #1935: the Inventory-qualified producer decides over this owner's real Guest session rows under the request role.
 * Only the owner statement of the Customer Configuration is scripted, as Inventory's Current backend configuration
 * states it. The slice is positive only when that statement names exactly this Tenant and its Customer Configuration;
 * a missing, foreign, conflicting or not yet selected statement is never a positive slice, and an ended Guest session
 * refuses the context whatever Inventory states.
 */
import { randomUUID } from 'node:crypto';

import { InventoryBackendConfigurationCurrentResponseSchema } from '@app/inventory-contracts/inventory-backend-configuration-current';
import { scopedRoutineInvokerFromTransaction } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { NodeCrypto } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { ConfigProvider, DateTime, Effect, Layer, Option, Schema } from 'effect';
import { Base64 } from 'effect/encoding';
import { expect, it } from 'effect-rstest';

import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { commerceCustomerContextRelations } from '../../src/database/schema.ts';
import type { CommerceCustomerContextTransaction } from '../../src/database/types.ts';
import { guestSessionPersistenceForTransaction } from '../../src/persistence/guest-session-persistence.ts';
import { inventoryCustomerConfigurationSource } from '../../src/services/inventory-customer-configuration.service.ts';
import type { InventoryBackendConfigurationCall } from '../../src/services/inventory-customer-configuration.service.ts';
import { inventoryQualifiedContextProducer } from '../../src/services/inventory-qualified-context.service.ts';
import { purchasePurposeAuthorityForTransaction } from '../../src/services/purchase-purpose-context-production.ts';
import type { PurchasePurposeMarketEligibility } from '../../src/services/purchase-purpose-context.service.ts';

const labelOf = (outcome: { readonly _tag: string }): string =>
  'reason' in outcome ? [outcome._tag, String(outcome.reason)].join(':') : outcome._tag;
const storefrontAppId = 'guest-shop';
const key = Base64.encode(Uint8Array.from({ length: 32 }, () => 7));
const StatementKindSchema = Schema.Literals([
  'CURRENT',
  'MISSING',
  'FOREIGN_TENANT',
  'NOT_YET_SELECTED',
  'OTHER_CONFIGURATION',
]);
type StatementKind = typeof StatementKindSchema.Type;

/** Inventory's Current backend configuration as the declared call answers it, per kind of statement. */
const callOf =
  (kind: StatementKind, tenantId: string): InventoryBackendConfigurationCall =>
  () =>
    Effect.succeed(
      kind === 'MISSING'
        ? { _tag: 'Unavailable' as const, reason: 'Inventory is down', retryable: true as const }
        : {
            _tag: 'Ok' as const,
            value: Schema.decodeUnknownSync(InventoryBackendConfigurationCurrentResponseSchema)({
              configuration: {
                configurationId: '90000000-0000-4000-8000-000000000001',
                customerConfigurationId:
                  kind === 'OTHER_CONFIGURATION' ? 'customer-configuration-2' : 'customer-configuration-1',
                revision: 1,
                selectedAt: kind === 'NOT_YET_SELECTED' ? '2999-01-01T00:00:00.000Z' : '2026-01-01T00:00:00.000Z',
                selection: {
                  backend: 'ontos_wms',
                  backendId: 'backend-1',
                  exactReservationCapability: 'SUPPORTED',
                  stockCorrectionCapability: 'SUPPORTED',
                },
                tenantId: kind === 'FOREIGN_TENANT' ? randomUUID() : tenantId,
              },
            }),
          },
    );

it.live(
  'states the slice only from Inventory’s Current statement, over real Guest session rows under the request role',
  () =>
    Effect.scoped(
      Effect.gen(function* postgresQualifiedContext() {
        const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
        const admin = yield* makeTestDatabaseFromClient(adminClient, commerceCustomerContextRelations);
        const runtime = yield* makeTestDatabaseFromClient(runtimeClient, commerceCustomerContextRelations);
        const tenantId = randomUUID();
        const legalEntityId = randomUUID();
        const principalId = randomUUID();
        const marketId = randomUUID();
        const scope = {
          authMethod: 'system',
          correlationId: randomUUID(),
          legalEntityId,
          principalId,
          tenantId,
          trustedStorefrontId: storefrontAppId,
        } satisfies OperationalScope;
        const inScope = <Value, Failure, Requirements>(
          operation: (transaction: CommerceCustomerContextTransaction) => Effect.Effect<Value, Failure, Requirements>,
        ) =>
          runtime.transaction((transaction) =>
            transaction
              .execute(
                sql`select set_config('ontos.tenant_id', ${tenantId}, true), set_config('ontos.legal_entity_id', ${legalEntityId}, true)`,
                'objects',
              )
              .pipe(Effect.flatMap(() => operation(transaction))),
          );
        yield* Effect.addFinalizer(() =>
          admin
            .transaction((transaction) =>
              transaction
                .execute(sql`set local session_replication_role = 'replica'`)
                .pipe(
                  Effect.flatMap(() =>
                    transaction.execute(
                      sql`delete from commerce_customer_context.guest_sessions where tenant_id = ${tenantId}::uuid`,
                    ),
                  ),
                ),
            )
            .pipe(Effect.orDie),
        );
        const invokerOf = (transaction: CommerceCustomerContextTransaction) =>
          scopedRoutineInvokerFromTransaction(
            (statement) => transaction.execute<Record<string, never>>(statement, 'objects'),
            { legalEntityId, tenantId },
          );
        const issuedAt = yield* DateTime.now;
        const session = yield* inScope((transaction) =>
          guestSessionPersistenceForTransaction(invokerOf(transaction)).issue({
            actionInvocationId: randomUUID(),
            actorPrincipalId: principalId,
            expiresAt: DateTime.formatIso(DateTime.add(issuedAt, { hours: 1 })),
            issuedAt: DateTime.formatIso(issuedAt),
            storefrontAppId,
          }),
        );
        const sessionId = Option.match(session, { onNone: () => '', onSome: ({ guestSessionId }) => guestSessionId });
        expect(sessionId).not.toBe('');
        const claim = {
          candidateDigest: 'd'.repeat(64),
          operation: 'PREPARE' as const,
          purpose: 'PURCHASE' as const,
          scope: {
            channelId: 'B2C' as const,
            holder: {
              continuity: {
                guestEvidenceRef: `ccc:guest-evidence:${sessionId}`,
                guestSessionRef: `ccc:guest-session:${sessionId}`,
              },
              kind: 'GUEST' as const,
            },
            marketId,
            sellingLegalEntityId: legalEntityId,
            storefrontId: storefrontAppId,
            tenantId,
          },
        };
        const eligible: PurchasePurposeMarketEligibility = { verify: () => Effect.succeed('ELIGIBLE') };
        const authorityIn = (transaction: CommerceCustomerContextTransaction) =>
          purchasePurposeAuthorityForTransaction(
            invokerOf(transaction),
            scope,
            { legalEntityId, storefrontId: storefrontAppId },
            eligible,
          );
        const platform = Layer.mergeAll(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              ONTOS_CUSTOMER_CONTEXT_CUSTOMER_CONFIGURATIONS: JSON.stringify([
                { customerConfigurationId: 'customer-configuration-1', tenantId },
              ]),
              ONTOS_PURCHASING_CONTEXT_KEY: key,
            }),
          ),
          NodeCrypto.layer,
        );
        const issued = yield* inScope((transaction) => authorityIn(transaction).issue(claim)).pipe(
          Effect.provide(platform),
        );
        const contextRef = 'contextRef' in issued ? issued.contextRef : '';
        expect(contextRef.startsWith('ccc:purchase:')).toBe(true);

        // The owner statement is Inventory's Current backend configuration, asked for the Tenant's configured Customer
        // Configuration, or nothing when Inventory states none.
        const ask = (kind: StatementKind) =>
          inventoryCustomerConfigurationSource(tenantId, callOf(kind, tenantId)).pipe(
            Effect.flatMap((source) =>
              inScope((transaction) =>
                inventoryQualifiedContextProducer(authorityIn(transaction), source).produce({
                  contextRef,
                  request: claim,
                }),
              ),
            ),
            Effect.provide(platform),
          );
        const unavailable = 'INVENTORY_QUALIFIED_CONTEXT_UNAVAILABLE:CUSTOMER_CONFIGURATION_OWNER_UNAVAILABLE';

        const positive = yield* ask('CURRENT');
        expect(labelOf(positive)).toBe('INVENTORY_QUALIFIED_CONTEXT_CURRENT');
        expect(positive).toMatchObject({
          channel: 'B2C',
          customerConfigurationId: 'customer-configuration-1',
          evidenceRef: 'inventory:backend-configuration:90000000-0000-4000-8000-000000000001:r1',
          storefrontRef: { appId: storefrontAppId, tenantId },
          tenantId,
        });
        // missing, foreign, conflicting and not yet selected evidence is never a positive slice
        for (const kind of ['MISSING', 'FOREIGN_TENANT', 'OTHER_CONFIGURATION', 'NOT_YET_SELECTED'] as const) {
          expect(labelOf(yield* ask(kind))).toBe(unavailable);
        }
        // the Guest session ends: the real rows no longer verify the context, whatever Inventory states
        const revokedAt = DateTime.formatIso(yield* DateTime.now);
        yield* inScope((transaction) =>
          guestSessionPersistenceForTransaction(invokerOf(transaction)).revoke({
            actionInvocationId: randomUUID(),
            actorPrincipalId: principalId,
            guestSessionId: sessionId,
            revokedAt,
          }),
        );
        expect(labelOf(yield* ask('CURRENT'))).toBe('INVENTORY_QUALIFIED_CONTEXT_REFUSED:CONTEXT_NOT_AUTHORIZED');
        return yield* Effect.void;
      }),
    ),
);

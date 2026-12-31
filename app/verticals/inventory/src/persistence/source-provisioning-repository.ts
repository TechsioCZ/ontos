import { inventoryObligationRequirements as requirements } from './inventory-obligation-table.ts';
import { inventoryReservationReleaseEffects as releases } from './reservation-release-effect-table.ts';
import { inventoryPhysicalStockEffects as movements } from './physical-stock-effect-table.ts';
import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { and, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { DateTime, Effect, Option, Schema } from 'effect';

import {
  SourceProvisioningPolicySchema,
  SourceStockItemProvisioningReceiptSchema,
} from '../../shared/domain/source-provisioning.ts';
import { SourceProvisioningUnavailable } from '../../shared/domain/source-provisioning-unavailable.ts';
import type {
  SourceProvisioningPolicy,
  SourceStockItemProvisioningInvocationId,
  SourceStockItemProvisioningReceipt,
} from '../../shared/domain/source-provisioning.ts';
import type { InventoryBackendConfiguration } from '../../shared/domain/inventory-backend-configuration.ts';
import type { InventoryBackendOrigin } from '../../shared/domain/external-stock-correlation.ts';
import type { SourceProvisioningPolicyRef } from '../../shared/resources/source-provisioning-policy.ts';
import { sameProvisionSourceStockItemInput } from '../domain/source-provisioning-input.ts';
import { decodeInventoryBackendConfigurationRow } from './inventory-backend-configuration-repository.ts';
import { inventoryBackendConfigurations } from './inventory-backend-configuration-table.ts';
import {
  inventorySourceProvisioningPolicies,
  inventorySourceStockItemProvisionings,
} from './source-provisioning-table.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];
type Reader = Pick<ScopedTransaction, 'select'>;
type PolicyRow = typeof inventorySourceProvisioningPolicies.$inferSelect;
type Failure = SourceProvisioningUnavailable;

/** The exact (customer configuration, issuer, namespace, external scope) a policy qualifies ERP keys by. */
export interface SourceProvisioningQualification {
  readonly customerConfigurationId: string;
  readonly externalScope: string;
  readonly issuer: InventoryBackendOrigin;
  readonly namespace: string;
}

export interface SourceProvisioningPolicyPersistence {
  readonly findByOwnerConfiguration: (
    ownerConfigurationId: string,
  ) => Effect.Effect<Option.Option<SourceProvisioningPolicy>, Failure>;
  readonly findByQualification: (
    qualification: SourceProvisioningQualification,
  ) => Effect.Effect<Option.Option<SourceProvisioningPolicy>, Failure>;
  readonly findByRef: (
    ref: SourceProvisioningPolicyRef,
  ) => Effect.Effect<Option.Option<SourceProvisioningPolicy>, Failure>;
  /** Inserts the policy unless its backend configuration already has one, which it then returns. */
  readonly insert: (
    policy: SourceProvisioningPolicy,
  ) => Effect.Effect<{ readonly outcome: 'EXISTING' | 'INSERTED'; readonly policy: SourceProvisioningPolicy }, Failure>;
  /**
   * Serializes the provisioning of one ERP item key under its policy, and only that, until the transaction ends. It
   * answers the backend configuration of the policy's Customer Configuration, share-locked: the configuration row
   * never changes, so provisionings of other items and stock imports hold it together.
   */
  readonly lockItemProvisioning: (
    policy: SourceProvisioningPolicy,
    itemKey: string,
  ) => Effect.Effect<Option.Option<InventoryBackendConfiguration>, Failure>;
  /** Serializes policy definitions: the selected owner is their one common row even before its policy exists. */
  readonly lockOwnerConfiguration: (ownerConfigurationId: string) => Effect.Effect<void, Failure>;
}

export interface SourceStockItemProvisioningReceiptPersistence {
  readonly append: (
    receipt: SourceStockItemProvisioningReceipt,
  ) => Effect.Effect<SourceStockItemProvisioningReceipt, Failure>;
  readonly established: (
    input: SourceStockItemProvisioningReceipt['input'],
  ) => Effect.Effect<Option.Option<SourceStockItemProvisioningReceipt>, Failure>;
  readonly findByInvocation: (
    actionInvocationId: SourceStockItemProvisioningInvocationId,
  ) => Effect.Effect<Option.Option<SourceStockItemProvisioningReceipt>, Failure>;
}

export const sourceProvisioningUnavailable = (cause?: unknown): SourceProvisioningUnavailable => {
  const failure = new SourceProvisioningUnavailable({
    code: 'source_provisioning_unavailable',
    reason: 'Inventory source provisioning is temporarily unavailable',
    retryable: true,
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

const instantAsDate = (instant: string) => DateTime.toDateUtc(DateTime.makeUnsafe(instant));
const INVENTORY_MODULE_ID = 'commerce.inventory';

const decodeReceiptRow = (row: typeof inventorySourceStockItemProvisionings.$inferSelect) =>
  Schema.decodeUnknownEffect(SourceStockItemProvisioningReceiptSchema)({
    actionInvocationId: row.actionInvocationId,
    input: row.inputJson,
    provisioning: row.provisioningJson,
    recordedAt: row.recordedAt.toISOString(),
  }).pipe(Effect.mapError(sourceProvisioningUnavailable));

const decodePolicyRow = (row: PolicyRow) =>
  Schema.decodeUnknownEffect(SourceProvisioningPolicySchema)({
    customerConfigurationId: row.customerConfigurationId,
    definedAt: row.definedAt.toISOString(),
    effectiveFrom: row.effectiveFrom.toISOString(),
    externalScope: row.externalScope,
    issuer: { backendId: row.issuerBackendId, backendKind: row.issuerBackendKind },
    ...Option.match(Option.fromNullishOr(row.additionalUnits), {
      onNone: () => ({}),
      onSome: (additionalUnits) => ({ additionalUnits }),
    }),
    locations: row.declaredLocations,
    namespace: row.namespace,
    ownerConfigurationRef: {
      moduleId: INVENTORY_MODULE_ID,
      resourceId: row.ownerConfigurationId,
      resourceType: 'commerce.inventory.inventory-backend-configuration',
      tenantId: row.tenantId,
    },
    policyRef: {
      moduleId: INVENTORY_MODULE_ID,
      resourceId: row.policyId,
      resourceType: 'commerce.inventory.source-provisioning-policy',
      tenantId: row.tenantId,
    },
    unitRef: {
      moduleId: 'commerce.catalog',
      resourceId: row.unitResourceId,
      resourceType: 'commerce.catalog.product-unit',
      tenantId: row.tenantId,
    },
  }).pipe(Effect.mapError(sourceProvisioningUnavailable));

const findPolicy = (reader: Reader, scope: OperationalScope, predicate: ReturnType<typeof and>) =>
  reader
    .select()
    .from(inventorySourceProvisioningPolicies)
    .where(and(eq(inventorySourceProvisioningPolicies.tenantId, scope.tenantId), predicate))
    .limit(1)
    .pipe(
      Effect.mapError(sourceProvisioningUnavailable),
      Effect.flatMap(([row]) => (row === undefined ? Effect.succeedNone : decodePolicyRow(row).pipe(Effect.asSome))),
    );
/** A policy never changes once it is stored: a trigger refuses every update and delete of its row. */
export const findSourceProvisioningPolicy = (
  reader: Reader,
  scope: OperationalScope,
  ref: SourceProvisioningPolicyRef,
): ReturnType<SourceProvisioningPolicyPersistence['findByRef']> =>
  ref.tenantId === scope.tenantId
    ? findPolicy(reader, scope, and(eq(inventorySourceProvisioningPolicies.policyId, ref.resourceId)))
    : Effect.succeedNone;
/** Only the invocation itself writes its receipt, and Core holds the invocation for as long as the Action runs. */
export const findSourceStockItemProvisioningReceipt = (
  reader: Reader,
  scope: OperationalScope,
  actionInvocationId: SourceStockItemProvisioningInvocationId,
): ReturnType<SourceStockItemProvisioningReceiptPersistence['findByInvocation']> =>
  reader
    .select()
    .from(inventorySourceStockItemProvisionings)
    .where(
      and(
        eq(inventorySourceStockItemProvisionings.tenantId, scope.tenantId),
        eq(inventorySourceStockItemProvisionings.actionInvocationId, actionInvocationId),
      ),
    )
    .limit(1)
    .pipe(
      Effect.mapError(sourceProvisioningUnavailable),
      Effect.flatMap(([row]) => (row === undefined ? Effect.succeedNone : decodeReceiptRow(row).pipe(Effect.asSome))),
    );

export const sourceProvisioningPolicyPersistenceForScope = (
  transaction: ScopedTransaction,
  scope: OperationalScope,
): SourceProvisioningPolicyPersistence => {
  const findOne = (predicate: ReturnType<typeof and>) => findPolicy(transaction, scope, predicate);

  const lockOwnerConfiguration: SourceProvisioningPolicyPersistence['lockOwnerConfiguration'] = (ownerId) =>
    transaction
      .select({ id: inventoryBackendConfigurations.configurationId })
      .from(inventoryBackendConfigurations)
      .where(
        and(
          eq(inventoryBackendConfigurations.tenantId, scope.tenantId),
          eq(inventoryBackendConfigurations.configurationId, ownerId),
        ),
      )
      .for('update')
      .pipe(Effect.asVoid, Effect.mapError(sourceProvisioningUnavailable));

  const lockItemProvisioning: SourceProvisioningPolicyPersistence['lockItemProvisioning'] = (policy, itemKey) => {
    const key = `commerce.inventory:source-item-provisioning:${scope.tenantId}:${policy.policyRef.resourceId}:${itemKey}`;
    return transaction
      .select({
        configuration: inventoryBackendConfigurations,
        fence: sql`pg_advisory_xact_lock(hashtextextended(${key}, 0))`,
      })
      .from(inventoryBackendConfigurations)
      .where(
        and(
          eq(inventoryBackendConfigurations.tenantId, scope.tenantId),
          eq(inventoryBackendConfigurations.customerConfigurationId, policy.customerConfigurationId),
        ),
      )
      .for('key share')
      .pipe(
        Effect.flatMap(([row]) =>
          row === undefined
            ? Effect.succeedNone
            : decodeInventoryBackendConfigurationRow(row.configuration).pipe(Effect.asSome),
        ),
        Effect.mapError(sourceProvisioningUnavailable),
      );
  };

  const findByRef: SourceProvisioningPolicyPersistence['findByRef'] = (ref) =>
    findSourceProvisioningPolicy(transaction, scope, ref);

  const findByOwnerConfiguration: SourceProvisioningPolicyPersistence['findByOwnerConfiguration'] = (
    ownerConfigurationId,
  ) => findOne(and(eq(inventorySourceProvisioningPolicies.ownerConfigurationId, ownerConfigurationId)));

  const findByQualification: SourceProvisioningPolicyPersistence['findByQualification'] = (qualification) =>
    findOne(
      and(
        eq(inventorySourceProvisioningPolicies.customerConfigurationId, qualification.customerConfigurationId),
        eq(inventorySourceProvisioningPolicies.issuerBackendKind, qualification.issuer.backendKind),
        eq(inventorySourceProvisioningPolicies.issuerBackendId, qualification.issuer.backendId),
        eq(inventorySourceProvisioningPolicies.namespace, qualification.namespace),
        eq(inventorySourceProvisioningPolicies.externalScope, qualification.externalScope),
      ),
    );

  const insert: SourceProvisioningPolicyPersistence['insert'] = Effect.fn('SourceProvisioningPolicyPersistence.insert')(
    function* insertPolicy(policy) {
      if (policy.policyRef.tenantId !== scope.tenantId) {
        return yield* sourceProvisioningUnavailable('Source Provisioning Policy tenant does not match trusted scope');
      }
      const [inserted] = yield* transaction
        .insert(inventorySourceProvisioningPolicies)
        .values({
          additionalUnits: policy.additionalUnits ?? null,
          customerConfigurationId: policy.customerConfigurationId,
          declaredLocations: policy.locations,
          definedAt: instantAsDate(policy.definedAt),
          effectiveFrom: instantAsDate(policy.effectiveFrom),
          externalScope: policy.externalScope,
          issuerBackendId: policy.issuer.backendId,
          issuerBackendKind: policy.issuer.backendKind,
          namespace: policy.namespace,
          ownerConfigurationId: policy.ownerConfigurationRef.resourceId,
          policyId: policy.policyRef.resourceId,
          tenantId: scope.tenantId,
          unitResourceId: policy.unitRef.resourceId,
        })
        .onConflictDoNothing()
        .returning()
        .pipe(Effect.mapError(sourceProvisioningUnavailable));
      if (inserted === undefined) {
        const existing = yield* findByOwnerConfiguration(policy.ownerConfigurationRef.resourceId);
        return Option.isSome(existing)
          ? { outcome: 'EXISTING' as const, policy: existing.value }
          : yield* sourceProvisioningUnavailable('A conflicting Source Provisioning Policy could not be read');
      }
      return { outcome: 'INSERTED' as const, policy: yield* decodePolicyRow(inserted) };
    },
  );

  return Object.freeze({
    findByOwnerConfiguration,
    findByQualification,
    findByRef,
    insert,
    lockItemProvisioning,
    lockOwnerConfiguration,
  });
};

export const sourceStockItemProvisioningReceiptPersistenceForScope = (
  transaction: ScopedTransaction,
  scope: OperationalScope,
): SourceStockItemProvisioningReceiptPersistence => {
  const findByInvocation: SourceStockItemProvisioningReceiptPersistence['findByInvocation'] = (actionInvocationId) =>
    findSourceStockItemProvisioningReceipt(transaction, scope, actionInvocationId);

  const append: SourceStockItemProvisioningReceiptPersistence['append'] = Effect.fn(
    'SourceStockItemProvisioningReceiptPersistence.append',
  )(function* appendReceipt(receipt) {
    if (receipt.provisioning.policyRef.tenantId !== scope.tenantId) {
      return yield* sourceProvisioningUnavailable('Provisioning receipt tenant does not match trusted scope');
    }
    const [row] = yield* transaction
      .insert(inventorySourceStockItemProvisionings)
      .values({
        actionInvocationId: receipt.actionInvocationId,
        inputJson: receipt.input,
        itemKey: receipt.provisioning.itemKey,
        policyId: receipt.provisioning.policyRef.resourceId,
        provisioningJson: receipt.provisioning,
        recordedAt: instantAsDate(receipt.recordedAt),
        stockItemId: receipt.provisioning.stockItem.ref.resourceId,
        tenantId: scope.tenantId,
      })
      .onConflictDoNothing()
      .returning()
      .pipe(Effect.mapError(sourceProvisioningUnavailable));
    if (row === undefined) {
      const original = yield* findByInvocation(receipt.actionInvocationId);
      if (Option.isSome(original) && sameProvisionSourceStockItemInput(original.value.input, receipt.input)) {
        return original.value;
      }
      return yield* sourceProvisioningUnavailable('Provisioning invocation already records different input');
    }
    return yield* decodeReceiptRow(row);
  });

  const established: SourceStockItemProvisioningReceiptPersistence['established'] = (input) => {
    const t = inventorySourceStockItemProvisionings;
    return transaction
      .select()
      .from(t)
      .where(
        and(
          eq(t.tenantId, scope.tenantId),
          eq(t.policyId, input.policyRef.resourceId),
          eq(t.itemKey, input.itemKey),
          sql`${t.provisioningJson} #>> '{stockItem,disposition}' = 'ESTABLISHED'`,
        ),
      )
      .orderBy(desc(t.recordedAt))
      .limit(1)
      .pipe(
        Effect.mapError(sourceProvisioningUnavailable),
        Effect.flatMap(([row]) => (row === undefined ? Effect.succeedNone : decodeReceiptRow(row).pipe(Effect.asSome))),
      );
  };
  return Object.freeze({ append, established, findByInvocation });
};

export const latestSourceCards = (
  transaction: ScopedTransaction,
  policy: SourceProvisioningPolicy,
  keys: readonly string[],
) => {
  const t = inventorySourceStockItemProvisionings;
  return transaction
    .select()
    .from(t)
    .where(
      and(
        eq(t.tenantId, policy.policyRef.tenantId),
        eq(t.policyId, policy.policyRef.resourceId),
        inArray(t.itemKey, keys),
        sql`not exists (select 1 from ${t} newer where newer.tenant_id = ${t.tenantId} and newer.policy_id = ${t.policyId} and newer.item_key = ${t.itemKey} and (newer.recorded_at,newer.action_invocation_id) > (${t.recordedAt},${t.actionInvocationId}))`,
      ),
    )
    .pipe(
      Effect.mapError(sourceProvisioningUnavailable),
      Effect.flatMap((rows) => Effect.forEach(rows, decodeReceiptRow, { concurrency: 1 })),
    );
};

export const blockedSourceItems = Effect.fn('SourceProvisioning.blockedItems')(function* blockedItems(
  transaction: ScopedTransaction,
  tenantId: string,
  ids: readonly string[],
) {
  const [claims, pending] = yield* Effect.all(
    [
      transaction
        .select({ id: requirements.stockItemId })
        .from(requirements)
        .leftJoin(
          releases,
          and(eq(releases.tenantId, requirements.tenantId), eq(releases.reservationId, requirements.obligationId)),
        )
        .where(
          and(
            eq(requirements.tenantId, tenantId),
            inArray(requirements.stockItemId, ids),
            or(isNull(releases.releaseEffectRecordId), ne(releases.currentState, 'RELEASED')),
          ),
        ),
      transaction
        .select({ id: movements.stockItemId })
        .from(movements)
        .where(
          and(
            eq(movements.tenantId, tenantId),
            inArray(movements.stockItemId, ids),
            inArray(movements.state, ['REQUESTED', 'INDETERMINATE']),
          ),
        ),
    ],
    { concurrency: 1 },
  );
  return new Set([...claims, ...pending].map(({ id }) => id));
}, Effect.mapError(sourceProvisioningUnavailable));

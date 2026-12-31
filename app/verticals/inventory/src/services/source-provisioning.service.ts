import { trustedNow } from '@app/core-runtime';
import { sourceProvisioningUnavailable } from '../persistence/source-provisioning-repository.ts';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import type { Effect as EffectType, Option as OptionType } from 'effect';
import { DateTime, Effect, Match, Option, Schema, Struct } from 'effect';
import { SecureRandom } from 'effect/crypto';

import type { DefineSourceProvisioningPolicyPayload } from '../../shared/actions/define-source-provisioning-policy.ts';
import type { CatalogToStockBindingUnavailable } from '../../shared/domain/catalog-to-stock-binding-unavailable.ts';
import type {
  CatalogToStockBinding,
  CatalogToStockBindingCandidate,
  CatalogToStockBindingPersistence,
  CatalogToStockBindingRejected,
} from '../../shared/domain/catalog-to-stock-binding.ts';
import type { ExternalStockCorrelationPersistenceUnavailable } from '../../shared/domain/external-stock-correlation-persistence-unavailable.ts';
import type { ExternalStockCorrelationRejected } from '../../shared/domain/external-stock-correlation-rejected.ts';
import { ExternalStockKeySchema } from '../../shared/domain/external-stock-correlation.ts';
import type {
  EstablishExternalStockCorrelationInput,
  ExternalStockCorrelation,
  ExternalStockKey,
  ExternalStockCorrelationPersistenceError,
  ExternalStockTarget,
} from '../../shared/domain/external-stock-correlation.ts';
import type { InventoryBackendConfiguration } from '../../shared/domain/inventory-backend-configuration.ts';
import type { InventoryBackendConfigurationPersistenceUnavailable } from '../../shared/domain/inventory-backend-configuration-persistence-unavailable.ts';
import type { SourceProvisioningConflictRef } from '../../shared/domain/source-provisioning-conflict-ref.ts';
import { SourceProvisioningPolicyRejected } from '../../shared/domain/source-provisioning-policy-rejected.ts';
import type { SourceProvisioningUnavailable } from '../../shared/domain/source-provisioning-unavailable.ts';
import { SourceStockItemProvisioningRejected } from '../../shared/domain/source-stock-item-provisioning-rejected.ts';
import {
  canonicalSourceProvisioningExpectedPolicy,
  SourceProvisioningPolicySchema,
} from '../../shared/domain/source-provisioning.ts';
import type {
  ProvisionSourceStockItemInput,
  ProvisioningDisposition,
  SourceProvisioningPolicy,
  SourceStockItemProvisioning,
  SourceStockItemProvisioningInvocationId,
} from '../../shared/domain/source-provisioning.ts';
import type { StockItemPersistenceUnavailable } from '../../shared/domain/stock-item-persistence-unavailable.ts';
import { CreateStockItemInputSchema } from '../../shared/domain/stock-item.ts';
import type { StockItem, StockItemRejected } from '../../shared/domain/stock-item.ts';
import type { StockLocationPersistenceUnavailable } from '../../shared/domain/stock-location-persistence-unavailable.ts';
import { ActiveLifecycleSchema } from '../../shared/domain/stock-location.ts';
import type { StockPositionPersistenceUnavailable } from '../../shared/domain/stock-position-persistence-unavailable.ts';
import type { StockPositionRejected } from '../../shared/domain/stock-position.ts';
import type { InventoryBackendConfigurationPersistence } from '../persistence/inventory-backend-configuration-repository.ts';
import type {
  SourceProvisioningPolicyPersistence,
  SourceStockItemProvisioningReceiptPersistence,
} from '../persistence/source-provisioning-repository.ts';
import type { ExternalStockCorrelationSetReader } from '../persistence/external-stock-correlation-repository.ts';
import type { StockLocationPersistenceRejected } from '../persistence/stock-location-persistence-rejected.ts';
import type { StockLocationPersistence } from '../persistence/stock-location-repository.ts';
import type { StockPositionSetPersistence } from '../persistence/stock-position-repository.ts';
import { sameProvisionSourceStockItemInput } from '../domain/source-provisioning-input.ts';
import { stockItemRegistration } from './stock-item-service.ts';
import { newStockPosition } from './stock-position-service.ts';

type OwnerUnavailable =
  | CatalogToStockBindingUnavailable
  | ExternalStockCorrelationPersistenceUnavailable
  | InventoryBackendConfigurationPersistenceUnavailable
  | SourceProvisioningUnavailable
  | StockItemPersistenceUnavailable
  | StockLocationPersistenceUnavailable
  | StockPositionPersistenceUnavailable;

/** Every owner persistence failure means the same to a caller: nothing committed, retry the same input. */
const unavailableFrom = (failure: OwnerUnavailable): SourceProvisioningUnavailable =>
  sourceProvisioningUnavailable(failure);

const provisioningRejected = (
  reason: SourceStockItemProvisioningRejected['reason'],
  conflictRef?: SourceProvisioningConflictRef,
): SourceStockItemProvisioningRejected =>
  conflictRef === undefined
    ? new SourceStockItemProvisioningRejected({ code: 'source_stock_item_provisioning_rejected', reason })
    : new SourceStockItemProvisioningRejected({ code: 'source_stock_item_provisioning_rejected', conflictRef, reason });

const policyRejected = (
  reason: SourceProvisioningPolicyRejected['reason'],
  conflictRef?: SourceProvisioningConflictRef,
): SourceProvisioningPolicyRejected =>
  conflictRef === undefined
    ? new SourceProvisioningPolicyRejected({ code: 'source_provisioning_policy_rejected', reason })
    : new SourceProvisioningPolicyRejected({ code: 'source_provisioning_policy_rejected', conflictRef, reason });

/** Exact value equality of two owner records, independent of key order. */
const sameValue = <Value>(left: Value, right: Value): boolean =>
  computeCanonicalValueHash(left) === computeCanonicalValueHash(right);

const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const nowIso = trustedNow.pipe(Effect.orDie, Effect.map(DateTime.formatIso));

type Qualification = Pick<
  SourceProvisioningPolicy,
  'customerConfigurationId' | 'externalScope' | 'issuer' | 'namespace'
>;

const qualifiedKeys = (
  qualification: Qualification,
  tenantId: string,
  keys: readonly { readonly identifierKind: 'ITEM' | 'LOCATION'; readonly value: string }[],
) =>
  Schema.decodeUnknownEffect(Schema.Array(ExternalStockKeySchema))(
    keys.map(({ identifierKind, value }) => ({
      customerConfigurationId: qualification.customerConfigurationId,
      externalScope: qualification.externalScope,
      externalValue: value,
      identifierKind,
      issuer: qualification.issuer,
      namespace: qualification.namespace,
      tenantId,
    })),
  ).pipe(Effect.mapError(sourceProvisioningUnavailable));

/** The owner correlation lifecycle's establishment, bound by the Action's service factory. */
export interface SourceProvisioningCorrelationEstablishment {
  /** Called after the key was read, in this transaction, to correlate to nothing. */
  readonly establish: (request: {
    readonly correlationResourceId: string;
    readonly input: EstablishExternalStockCorrelationInput;
  }) => EffectType.Effect<ExternalStockCorrelation, ExternalStockCorrelationPersistenceError>;
}

/** The owner binding lifecycle's establishment, bound by the Action's service factory. */
export interface SourceProvisioningBindingEstablishment {
  /** Called after the meaning was read, in this transaction, to have no Current binding. */
  readonly establishUnbound: (request: {
    readonly bindingId: string;
    readonly candidate: CatalogToStockBindingCandidate;
    /** The candidate's Stock Item was registered in this transaction. */
    readonly registered: boolean;
  }) => EffectType.Effect<CatalogToStockBinding, CatalogToStockBindingRejected | CatalogToStockBindingUnavailable>;
}

/** The current correlations of a key and the owner lifecycle that establishes a new one. */
export interface SourceProvisioningCorrelations {
  readonly current: ExternalStockCorrelationSetReader;
  readonly lifecycle: SourceProvisioningCorrelationEstablishment;
}

type CorrelationOutcome =
  | {
      readonly disposition: ProvisioningDisposition;
      readonly ref: SourceStockItemProvisioning['itemCorrelation']['ref'];
    }
  | { readonly conflict: SourceStockItemProvisioning['itemCorrelation']['ref'] };

/**
 * Makes the qualified ERP key correlate to exactly `target` from `effectiveFrom`. `current` is what the key correlates
 * to now: an exactly matching Current correlation is adopted, none is established through the owner lifecycle, and one
 * to any other target is a conflict.
 */
const ensureCorrelation = Effect.fn('SourceProvisioning.ensureCorrelation')(function* ensureCorrelation(
  lifecycle: SourceProvisioningCorrelationEstablishment,
  request: {
    readonly current: readonly ExternalStockCorrelation[];
    readonly effectiveFrom: string;
    readonly externalKey: ExternalStockKey;
    readonly target: ExternalStockTarget;
  },
): EffectType.fn.Return<
  CorrelationOutcome,
  ExternalStockCorrelationPersistenceUnavailable | ExternalStockCorrelationRejected | SourceProvisioningUnavailable,
  SecureRandom.SecureRandom
> {
  const { current, externalKey } = request;
  const [existing] = current;
  if (existing !== undefined) {
    return current.length === 1 && sameValue(existing.target, request.target)
      ? { disposition: 'ADOPTED', ref: existing.correlationRef }
      : { conflict: existing.correlationRef };
  }
  const correlationResourceId = yield* nextId;
  const established = yield* lifecycle.establish({
    correlationResourceId,
    input: {
      effectiveFrom: request.effectiveFrom,
      externalKey,
      ownerEvidenceRef: `inventory-source:${computeCanonicalValueHash(externalKey)}`,
      target: request.target,
    },
  });
  return { disposition: 'ESTABLISHED', ref: established.correlationRef };
});

/** The owner records one policy definition reads and writes, all inside one Core transaction. */
export interface SourceProvisioningPolicyPorts {
  readonly configurations: Pick<InventoryBackendConfigurationPersistence, 'findCurrent'>;
  readonly correlations: SourceProvisioningCorrelations;
  readonly locations: Pick<StockLocationPersistence, 'read'>;
  readonly policies: Pick<
    SourceProvisioningPolicyPersistence,
    'findByOwnerConfiguration' | 'insert' | 'lockOwnerConfiguration'
  >;
}

type PolicyDefinitionFailure =
  | ExternalStockCorrelationPersistenceUnavailable
  | ExternalStockCorrelationRejected
  | InventoryBackendConfigurationPersistenceUnavailable
  | SourceProvisioningPolicyRejected
  | SourceProvisioningUnavailable
  | StockLocationPersistenceRejected
  | StockLocationPersistenceUnavailable;

const mapPolicyDefinitionFailure = (
  failure: PolicyDefinitionFailure,
): SourceProvisioningPolicyRejected | SourceProvisioningUnavailable =>
  Match.value(failure).pipe(
    Match.tags({
      ExternalStockCorrelationPersistenceUnavailable: unavailableFrom,
      ExternalStockCorrelationRejected: ({ correlationRef, reason }) =>
        reason === 'TENANT_SCOPE_MISMATCH'
          ? policyRejected('TENANT_SCOPE_MISMATCH')
          : policyRejected('LOCATION_CORRELATION_CONFLICT', correlationRef),
      InventoryBackendConfigurationPersistenceUnavailable: unavailableFrom,
      SourceProvisioningPolicyRejected: (rejected) => rejected,
      SourceProvisioningUnavailable: (unavailable) => unavailable,
      StockLocationPersistenceRejected: ({ locationRef, reason }) =>
        reason === 'TENANT_SCOPE_MISMATCH'
          ? policyRejected('TENANT_SCOPE_MISMATCH')
          : policyRejected('STOCK_LOCATION_NOT_FOUND', locationRef),
      StockLocationPersistenceUnavailable: unavailableFrom,
    }),
    Match.exhaustive,
  );

const policyContent = (policy: Omit<SourceProvisioningPolicy, 'definedAt' | 'policyRef'>) => ({
  ...canonicalSourceProvisioningExpectedPolicy(policy),
  ...Struct.pick(policy, ['additionalUnits']),
  effectiveFrom: policy.effectiveFrom,
  ownerConfigurationRef: policy.ownerConfigurationRef,
});

const correlateAllowedLocation = Effect.fn('SourceProvisioningPolicy.correlateLocation')(function* correlateLocation(
  ports: SourceProvisioningPolicyPorts,
  request: {
    readonly current: readonly ExternalStockCorrelation[];
    readonly effectiveFrom: string;
    readonly externalKey: ExternalStockKey;
    readonly location: SourceProvisioningPolicy['locations'][number];
  },
) {
  const { current, effectiveFrom, externalKey, location } = request;
  const stored = yield* ports.locations.read(location.stockLocationRef);
  if (Option.isNone(stored)) {
    return yield* policyRejected('STOCK_LOCATION_NOT_FOUND', location.stockLocationRef);
  }
  if (!Schema.is(ActiveLifecycleSchema)(stored.value.lifecycle)) {
    return yield* policyRejected('STOCK_LOCATION_NOT_ACTIVE', location.stockLocationRef);
  }
  const correlation = yield* ensureCorrelation(ports.correlations.lifecycle, {
    current,
    effectiveFrom,
    externalKey,
    target: { _tag: 'STOCK_LOCATION', ref: location.stockLocationRef },
  });
  return 'conflict' in correlation
    ? yield* policyRejected('LOCATION_CORRELATION_CONFLICT', correlation.conflict)
    : correlation;
});

/**
 * Records the one provisioning policy of an external Inventory Backend configuration. Each allowed location gets its
 * LOCATION correlation (adopted when it already names that exact Stock Location). An identical repeat is an exact
 * replay; any other content for a backend that already has a policy is refused naming it.
 */
export const recordSourceProvisioningPolicy = Effect.fn('SourceProvisioningPolicy.record')(
  function* recordSourceProvisioningPolicy(
    ports: SourceProvisioningPolicyPorts,
    request: { readonly input: DefineSourceProvisioningPolicyPayload; readonly tenantId: string },
  ) {
    const { input, tenantId } = request;
    if (
      input.ownerConfigurationRef.tenantId !== tenantId ||
      (input.additionalUnits ?? []).some((unit) => unit.unitRef.tenantId !== tenantId) ||
      input.unitRef.tenantId !== tenantId ||
      input.locations.some(({ stockLocationRef }) => stockLocationRef.tenantId !== tenantId)
    ) {
      return yield* policyRejected('TENANT_SCOPE_MISMATCH');
    }
    yield* ports.policies.lockOwnerConfiguration(input.ownerConfigurationRef.resourceId);
    const configuration = yield* ports.configurations.findCurrent(input.customerConfigurationId);
    if (
      Option.isNone(configuration) ||
      configuration.value.configurationId !== input.ownerConfigurationRef.resourceId ||
      configuration.value.tenantId !== input.ownerConfigurationRef.tenantId ||
      DateTime.toEpochMillis(DateTime.makeUnsafe(configuration.value.selectedAt)) >
        DateTime.toEpochMillis(DateTime.makeUnsafe(yield* nowIso))
    ) {
      return yield* policyRejected('OWNER_CONFIGURATION_NOT_FOUND', input.ownerConfigurationRef);
    }
    const { selectedAt, selection } = configuration.value;
    if (selection.backend !== 'external_business_system') {
      return yield* policyRejected('OWNER_CONFIGURATION_NOT_EXTERNAL', input.ownerConfigurationRef);
    }
    const candidate = policyContent({
      customerConfigurationId: input.customerConfigurationId,
      effectiveFrom: selectedAt,
      externalScope: input.externalScope,
      issuer: { backendId: selection.backendId, backendKind: selection.backend },
      locations: input.locations,
      namespace: input.namespace,
      ownerConfigurationRef: input.ownerConfigurationRef,
      ...Struct.pick(input, ['additionalUnits']),
      unitRef: input.unitRef,
    });
    const replayOrConflict = (existing: SourceProvisioningPolicy) =>
      sameValue(policyContent(existing), candidate)
        ? Effect.succeed({ outcome: 'EXACT_REPLAY' as const, policy: existing })
        : Effect.fail(policyRejected('POLICY_ALREADY_DEFINED', existing.policyRef));
    const existing = yield* ports.policies.findByOwnerConfiguration(input.ownerConfigurationRef.resourceId);
    if (Option.isSome(existing)) {
      return yield* replayOrConflict(existing.value);
    }
    const externalKeys = yield* qualifiedKeys(
      candidate,
      tenantId,
      candidate.locations.map(({ locationKey: value }) => ({ identifierKind: 'LOCATION', value })),
    );
    const currentCorrelations = yield* ports.correlations.current.findEffectiveForKeys(externalKeys, yield* nowIso);
    yield* Effect.forEach(
      candidate.locations.flatMap((location, index) => {
        const externalKey = externalKeys[index];
        return externalKey === undefined ? [] : [{ current: currentCorrelations[index] ?? [], externalKey, location }];
      }),
      (correlated) => correlateAllowedLocation(ports, { ...correlated, effectiveFrom: candidate.effectiveFrom }),
      { concurrency: 1, discard: true },
    );
    const policy = yield* Schema.decodeUnknownEffect(SourceProvisioningPolicySchema)({
      ...candidate,
      definedAt: yield* nowIso,
      policyRef: {
        moduleId: 'commerce.inventory',
        resourceId: yield* nextId,
        resourceType: 'commerce.inventory.source-provisioning-policy',
        tenantId,
      },
    }).pipe(Effect.mapError(sourceProvisioningUnavailable));
    const stored = yield* ports.policies.insert(policy);
    return stored.outcome === 'INSERTED'
      ? { outcome: 'DEFINED' as const, policy: stored.policy }
      : yield* replayOrConflict(stored.policy);
  },
  (effect) => effect.pipe(Effect.mapError(mapPolicyDefinitionFailure)),
);

/** The policy never overrides the backend owner's selection or its effective date. */
export const sourceProvisioningPolicyHasCurrentOwner = (
  policy: SourceProvisioningPolicy,
  configuration: InventoryBackendConfiguration,
  asOf: string,
): boolean =>
  configuration.tenantId === policy.policyRef.tenantId &&
  configuration.customerConfigurationId === policy.customerConfigurationId &&
  configuration.configurationId === policy.ownerConfigurationRef.resourceId &&
  configuration.selection.backend === policy.issuer.backendKind &&
  configuration.selection.backendId === policy.issuer.backendId &&
  DateTime.toEpochMillis(DateTime.makeUnsafe(configuration.selectedAt)) ===
    DateTime.toEpochMillis(DateTime.makeUnsafe(policy.effectiveFrom)) &&
  DateTime.toEpochMillis(DateTime.makeUnsafe(policy.effectiveFrom)) <=
    DateTime.toEpochMillis(DateTime.makeUnsafe(asOf));

/** The Stock Item reads and the registration insert provisioning composes. */
export interface SourceProvisioningStockItems {
  readonly findByExactSelectionMeaning: (
    tenantId: string,
    exactSelectionMeaningId: StockItem['exactSelectionMeaning']['id'],
  ) => EffectType.Effect<OptionType.Option<StockItem>, StockItemPersistenceUnavailable>;
  readonly findById: (
    tenantId: string,
    stockItemId: string,
  ) => EffectType.Effect<OptionType.Option<StockItem>, StockItemPersistenceUnavailable>;
  readonly insert: (
    item: StockItem,
  ) => EffectType.Effect<StockItem, StockItemPersistenceUnavailable | StockItemRejected>;
}

/** The owner records one ERP item provisioning reads and writes, all inside one Core transaction. */
export interface SourceStockItemProvisioningPorts {
  readonly bindingLifecycle: SourceProvisioningBindingEstablishment;
  readonly bindings: Pick<CatalogToStockBindingPersistence, 'findCurrentByExactSelectionMeaning'>;
  readonly correlations: SourceProvisioningCorrelations;
  readonly policies: Pick<SourceProvisioningPolicyPersistence, 'findByRef' | 'lockItemProvisioning'>;
  readonly positions: StockPositionSetPersistence;
  readonly receipts: SourceStockItemProvisioningReceiptPersistence;
  readonly stockItems: SourceProvisioningStockItems;
}

type ProvisioningFailure =
  | CatalogToStockBindingRejected
  | CatalogToStockBindingUnavailable
  | ExternalStockCorrelationPersistenceUnavailable
  | ExternalStockCorrelationRejected
  | InventoryBackendConfigurationPersistenceUnavailable
  | SourceProvisioningUnavailable
  | SourceStockItemProvisioningRejected
  | StockItemPersistenceUnavailable
  | StockItemRejected
  | StockPositionPersistenceUnavailable
  | StockPositionRejected;

const mapPositionRejection = ({ positionRef, reason }: StockPositionRejected) =>
  Match.value(reason).pipe(
    Match.whenOr('STOCK_LOCATION_NOT_ACTIVE', 'STOCK_LOCATION_NOT_FOUND', () =>
      provisioningRejected('STOCK_LOCATION_NOT_ACTIVE', positionRef),
    ),
    Match.when('OWNER_CONFIGURATION_MISMATCH', () => provisioningRejected('BACKEND_CONFLICT', positionRef)),
    Match.when('STOCK_UNIT_MISMATCH', () => provisioningRejected('STOCK_UNIT_CONFLICT', positionRef)),
    Match.when('TENANT_SCOPE_MISMATCH', () => provisioningRejected('TENANT_SCOPE_MISMATCH')),
    // A concurrent retirement or revision race: nothing committed, and a retry decides again.
    Match.orElse(() => sourceProvisioningUnavailable(reason)),
  );

const mapProvisioningFailure = (
  failure: ProvisioningFailure,
): SourceProvisioningUnavailable | SourceStockItemProvisioningRejected =>
  Match.value(failure).pipe(
    Match.tags({
      CatalogToStockBindingRejected: ({ bindingRef, stockItemRef }) =>
        provisioningRejected('BINDING_CONFLICT', bindingRef ?? stockItemRef),
      CatalogToStockBindingUnavailable: unavailableFrom,
      ExternalStockCorrelationPersistenceUnavailable: unavailableFrom,
      ExternalStockCorrelationRejected: ({ correlationRef, reason }) =>
        reason === 'TENANT_SCOPE_MISMATCH'
          ? provisioningRejected('TENANT_SCOPE_MISMATCH')
          : provisioningRejected('ITEM_CORRELATION_CONFLICT', correlationRef),
      InventoryBackendConfigurationPersistenceUnavailable: unavailableFrom,
      SourceProvisioningUnavailable: (unavailable) => unavailable,
      SourceStockItemProvisioningRejected: (rejected) => rejected,
      StockItemPersistenceUnavailable: unavailableFrom,
      StockItemRejected: (rejection) =>
        rejection.reason === 'stock_unit_mismatch'
          ? provisioningRejected('STOCK_UNIT_CONFLICT')
          : sourceProvisioningUnavailable(rejection),
      StockPositionPersistenceUnavailable: unavailableFrom,
      StockPositionRejected: mapPositionRejection,
    }),
    Match.exhaustive,
  );

interface ProvisionedStockItem {
  readonly disposition: ProvisioningDisposition;
  readonly item: StockItem;
}

const adoptStockItem = (
  item: StockItem,
  request: { readonly input: ProvisionSourceStockItemInput; readonly policy: SourceProvisioningPolicy },
): EffectType.Effect<ProvisionedStockItem, SourceStockItemProvisioningRejected> => {
  if (item.exactSelectionMeaning.kind !== request.input.exactSelectionMeaning.kind) {
    return Effect.fail(provisioningRejected('EXACT_SELECTION_MEANING_CONFLICT', item.stockItemRef));
  }
  return sameValue(item.unitRef, request.policy.unitRef)
    ? Effect.succeed({ disposition: 'ADOPTED', item })
    : Effect.fail(provisioningRejected('STOCK_UNIT_CONFLICT', item.stockItemRef));
};

/** A concurrent provisioning of the same meaning committed first: adopt the Item it registered. */
const adoptRegistrationWinner = Effect.fn('SourceStockItemProvisioning.adoptRegistrationWinner')(function* adoptWinner(
  ports: SourceStockItemProvisioningPorts,
  request: {
    readonly input: ProvisionSourceStockItemInput;
    readonly policy: SourceProvisioningPolicy;
    readonly rejection: StockItemRejected;
  },
): EffectType.fn.Return<ProvisionedStockItem, ProvisioningFailure> {
  const { rejection } = request;
  if (rejection.reason !== 'exact_selection_meaning_already_registered' || rejection.stockItemId === undefined) {
    return yield* rejection;
  }
  const winner = yield* ports.stockItems.findById(request.policy.policyRef.tenantId, rejection.stockItemId);
  return Option.isSome(winner)
    ? yield* adoptStockItem(winner.value, request)
    : yield* sourceProvisioningUnavailable(rejection);
});

const ensureStockItem = Effect.fn('SourceStockItemProvisioning.ensureStockItem')(function* ensureStockItem(
  ports: SourceStockItemProvisioningPorts,
  request: { readonly input: ProvisionSourceStockItemInput; readonly policy: SourceProvisioningPolicy },
): EffectType.fn.Return<ProvisionedStockItem, ProvisioningFailure, SecureRandom.SecureRandom> {
  const { input, policy } = request;
  const { tenantId } = policy.policyRef;
  const existing = yield* ports.stockItems.findByExactSelectionMeaning(tenantId, input.exactSelectionMeaning.id);
  if (Option.isSome(existing)) {
    return yield* adoptStockItem(existing.value, request);
  }
  const registration = yield* Schema.decodeUnknownEffect(CreateStockItemInputSchema)({
    exactSelectionMeaning: input.exactSelectionMeaning,
    tenantId,
    unitRef: policy.unitRef,
  }).pipe(Effect.mapError(sourceProvisioningUnavailable));
  const crypto = yield* SecureRandom.SecureRandom;
  return yield* stockItemRegistration(
    ports.stockItems,
    crypto,
  )(registration).pipe(
    Effect.map((item): ProvisionedStockItem => ({ disposition: 'ESTABLISHED', item })),
    Effect.catchTag('StockItemRejected', (rejection) => adoptRegistrationWinner(ports, { ...request, rejection })),
  );
});

/** One Current Position of the Item at every allowed location: each existing one is adopted, the rest are created. */
const ensurePositions = Effect.fn('SourceStockItemProvisioning.ensurePositions')(function* ensurePositions(
  ports: SourceStockItemProvisioningPorts,
  request: {
    readonly item: StockItem;
    readonly policy: SourceProvisioningPolicy;
    /** This transaction registered the Item: it has no Position yet, and nobody else can see it. */
    readonly registered: boolean;
  },
): EffectType.fn.Return<SourceStockItemProvisioning['positions'], ProvisioningFailure, SecureRandom.SecureRandom> {
  const { item, policy, registered } = request;
  const stockLocationRefs = policy.locations.map(({ stockLocationRef }) => stockLocationRef);
  // The configuration is held already; the Item and the Locations are locked before the Positions are read, so a
  // concurrent provisioning of the same Item waits and then adopts.
  yield* registered
    ? ports.positions.lockLocations(stockLocationRefs)
    : ports.positions.lockItemAndLocations({ stockItemRef: item.stockItemRef, stockLocationRefs });
  const found = registered
    ? []
    : yield* ports.positions.findForItems({
        customerConfigurationId: policy.customerConfigurationId,
        stockItemIds: [item.stockItemRef.resourceId],
        stockLocationIds: stockLocationRefs.map(({ resourceId }) => resourceId),
      });
  const current = new Map(
    found.flatMap((position) =>
      position.lifecycle === 'CURRENT' ? [[position.scope.stockLocationRef.resourceId, position] as const] : [],
    ),
  );
  for (const position of current.values()) {
    if (!sameValue(position.onHand.ownerConfigurationRef, policy.ownerConfigurationRef)) {
      return yield* provisioningRejected('BACKEND_CONFLICT', position.ref);
    }
    if (!sameValue(position.scope.unitRef, policy.unitRef)) {
      return yield* provisioningRejected('STOCK_UNIT_CONFLICT', position.ref);
    }
  }
  const missing = yield* Effect.forEach(
    stockLocationRefs.filter(({ resourceId }) => !current.has(resourceId)),
    (stockLocationRef) =>
      newStockPosition({
        onHand: {
          _tag: 'UNKNOWN',
          meaning: 'ON_HAND',
          ownerConfigurationRef: policy.ownerConfigurationRef,
          unitRef: policy.unitRef,
        },
        scope: {
          customerConfigurationId: policy.customerConfigurationId,
          stockItemRef: item.stockItemRef,
          stockLocationRef,
          unitRef: policy.unitRef,
        },
      }),
    { concurrency: 1 },
  );
  const established = new Map(
    (yield* ports.positions.createAll(missing)).map((position) => [
      position.scope.stockLocationRef.resourceId,
      position,
    ]),
  );
  return yield* Effect.forEach(
    policy.locations,
    ({ locationKey, stockLocationRef }) => {
      const adopted = current.get(stockLocationRef.resourceId);
      const position = adopted ?? established.get(stockLocationRef.resourceId);
      return position === undefined
        ? Effect.fail(sourceProvisioningUnavailable('A provisioned Stock Position was not stored'))
        : Effect.succeed({
            disposition: adopted === undefined ? ('ESTABLISHED' as const) : ('ADOPTED' as const),
            locationKey,
            positionRef: position.ref,
            stockLocationRef,
          });
    },
    { concurrency: 1 },
  );
});

const ensureBinding = Effect.fn('SourceStockItemProvisioning.ensureBinding')(function* ensureBinding(
  ports: SourceStockItemProvisioningPorts,
  request: { readonly input: ProvisionSourceStockItemInput; readonly item: StockItem; readonly registered: boolean },
): EffectType.fn.Return<SourceStockItemProvisioning['binding'], ProvisioningFailure, SecureRandom.SecureRandom> {
  const { input, item, registered } = request;
  const current = yield* ports.bindings.findCurrentByExactSelectionMeaning(
    item.stockItemRef.tenantId,
    input.exactSelectionMeaning,
  );
  const [existing] = current;
  if (existing !== undefined) {
    return current.length === 1 &&
      sameValue(existing.stockItemRef, item.stockItemRef) &&
      sameValue(existing.catalogSelection, input.catalogSelection)
      ? { disposition: 'ADOPTED', ref: existing.bindingRef }
      : yield* provisioningRejected('BINDING_CONFLICT', existing.bindingRef);
  }
  const bindingId = yield* nextId;
  const binding = yield* ports.bindingLifecycle.establishUnbound({
    bindingId,
    candidate: {
      catalogSelection: input.catalogSelection,
      exactSelectionMeaning: input.exactSelectionMeaning,
      stockItem: item,
    },
    registered,
  });
  return { disposition: 'ESTABLISHED', ref: binding.bindingRef };
});

const pendingSourceCard = Effect.fn('SourceProvisioning.pendingCard')(function* pendingSourceCard(
  ports: SourceStockItemProvisioningPorts,
  request: {
    readonly actionInvocationId: SourceStockItemProvisioningInvocationId;
    readonly asOf: string;
    readonly currentItem: readonly ExternalStockCorrelation[];
    readonly input: ProvisionSourceStockItemInput;
    readonly policy: SourceProvisioningPolicy;
  },
) {
  // A card can declare a new unit, but only a balance can supersede an existing Item.
  const { asOf, currentItem, input, policy } = request;
  if (!sameValue(input.expectedPolicy.unitRef, policy.unitRef)) {
    const original = yield* ports.receipts.established(input);
    if (
      Option.isSome(original) &&
      sameValue(original.value.input.expectedPolicy.unitRef, policy.unitRef) &&
      sameValue(original.value.input.catalogSelection, input.catalogSelection) &&
      sameValue(original.value.input.exactSelectionMeaning, input.exactSelectionMeaning)
    ) {
      const previous = original.value.provisioning;
      const [link] = currentItem;
      const old = yield* ports.stockItems.findById(policy.policyRef.tenantId, previous.stockItem.ref.resourceId);
      if (
        Option.isSome(old) &&
        old.value.lifecycle === 'CURRENT' &&
        currentItem.length === 1 &&
        sameValue(link?.correlationRef, previous.itemCorrelation.ref)
      ) {
        const provisioning: SourceStockItemProvisioning = {
          ...previous,
          binding: { ...previous.binding, disposition: 'ADOPTED' },
          itemCorrelation: { ...previous.itemCorrelation, disposition: 'ADOPTED' },
          positions: previous.positions.map((position) => ({ ...position, disposition: 'ADOPTED' })),
          stockItem: { ...previous.stockItem, disposition: 'ADOPTED' },
        };
        yield* ports.receipts.append({
          actionInvocationId: request.actionInvocationId,
          input,
          provisioning,
          recordedAt: asOf,
        });
        return provisioning;
      }
    }
  }
  return null;
});

/**
 * One ERP item under its backend's provisioning policy, in one transaction: the Stock Item of the exact Catalog
 * meaning, one Stock Position per allowed location, the ITEM correlation and the Catalog binding. Each part that
 * already exists with exactly this content is adopted; any other content is refused with a typed reason. A repeat
 * changes nothing and returns the same refs. The receipt of the invocation is stored with the result.
 */
export const provisionSourceStockItem = Effect.fn('SourceStockItemProvisioning.provision')(
  function* provisionSourceStockItem(
    ports: SourceStockItemProvisioningPorts,
    request: {
      readonly actionInvocationId: SourceStockItemProvisioningInvocationId;
      readonly correlationStart?: string;
      readonly input: ProvisionSourceStockItemInput;
    },
  ): EffectType.fn.Return<SourceStockItemProvisioning, ProvisioningFailure, SecureRandom.SecureRandom> {
    const { input } = request;
    const found = yield* ports.policies.findByRef(input.policyRef);
    if (Option.isNone(found)) {
      return yield* provisioningRejected('POLICY_NOT_FOUND', input.policyRef);
    }
    const selected = input.expectedPolicy.unitRef;
    if (
      ![found.value.unitRef, ...(found.value.additionalUnits ?? []).map((unit) => unit.unitRef)].some((unit) =>
        sameValue(unit, selected),
      )
    ) {
      return yield* provisioningRejected('POLICY_TERMS_MISMATCH', input.policyRef);
    }
    const policy = { ...found.value, unitRef: selected };
    const configuration = yield* ports.policies.lockItemProvisioning(policy, input.itemKey);
    if (
      !sameValue(
        canonicalSourceProvisioningExpectedPolicy(input.expectedPolicy),
        canonicalSourceProvisioningExpectedPolicy(policy),
      )
    ) {
      return yield* provisioningRejected('POLICY_TERMS_MISMATCH', input.policyRef);
    }
    const original = yield* ports.receipts.findByInvocation(request.actionInvocationId);
    if (Option.isSome(original)) {
      return sameProvisionSourceStockItemInput(original.value.input, input)
        ? original.value.provisioning
        : yield* sourceProvisioningUnavailable('Provisioning invocation already records different input');
    }
    const asOf = yield* nowIso;
    if (Option.isNone(configuration) || !sourceProvisioningPolicyHasCurrentOwner(policy, configuration.value, asOf)) {
      return yield* provisioningRejected('BACKEND_CONFLICT', policy.ownerConfigurationRef);
    }
    const [itemExternalKey, ...locationExternalKeys] = yield* qualifiedKeys(policy, policy.policyRef.tenantId, [
      { identifierKind: 'ITEM', value: input.itemKey },
      ...policy.locations.map(({ locationKey: value }) => ({ identifierKind: 'LOCATION' as const, value })),
    ]);
    if (itemExternalKey === undefined) {
      return yield* sourceProvisioningUnavailable('The ERP item key was not qualified');
    }
    const [currentItem = [], ...currentLocations] = yield* ports.correlations.current.findEffectiveForKeys(
      [itemExternalKey, ...locationExternalKeys],
      asOf,
    );
    // An ended or corrected LOCATION correlation is an owner revocation, not a reason to recreate it.
    const revoked = policy.locations.find((location, index) => {
      const [correlation, ...others] = currentLocations[index] ?? [];
      return (
        correlation === undefined ||
        others.length > 0 ||
        !sameValue(correlation.target, { _tag: 'STOCK_LOCATION', ref: location.stockLocationRef })
      );
    });
    if (revoked !== undefined) {
      return yield* provisioningRejected('STOCK_LOCATION_NOT_ACTIVE', revoked.stockLocationRef);
    }
    const pending = yield* pendingSourceCard(ports, { ...request, asOf, currentItem, policy: found.value });
    if (pending !== null) {
      return pending;
    }
    const stockItem = yield* ensureStockItem(ports, { input, policy });
    const registered = stockItem.disposition === 'ESTABLISHED';
    const positions = yield* ensurePositions(ports, { item: stockItem.item, policy, registered });
    const correlation = yield* ensureCorrelation(ports.correlations.lifecycle, {
      current: currentItem,
      effectiveFrom: request.correlationStart ?? policy.effectiveFrom,
      externalKey: itemExternalKey,
      target: { _tag: 'STOCK_ITEM', ref: stockItem.item.stockItemRef },
    });
    if ('conflict' in correlation) {
      return yield* provisioningRejected('ITEM_CORRELATION_CONFLICT', correlation.conflict);
    }
    const binding = yield* ensureBinding(ports, { input, item: stockItem.item, registered });
    const provisioning: SourceStockItemProvisioning = {
      binding,
      itemCorrelation: correlation,
      itemKey: input.itemKey,
      policyRef: policy.policyRef,
      positions,
      stockItem: { disposition: stockItem.disposition, ref: stockItem.item.stockItemRef },
    };
    yield* ports.receipts.append({
      actionInvocationId: request.actionInvocationId,
      input,
      provisioning,
      recordedAt: yield* nowIso,
    });
    return provisioning;
  },
  (effect) => effect.pipe(Effect.mapError(mapProvisioningFailure)),
);

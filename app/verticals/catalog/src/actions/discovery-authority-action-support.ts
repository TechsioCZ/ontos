import { CATALOG_SEARCH_PARSE_OPTIONS } from '@app/catalog-selection-contracts/catalog-search-member';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import type { SQL } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import { and, eq, isNull } from 'drizzle-orm';
import { DateTime, Effect, Match, Schema } from 'effect';

import type {
  GovernDiscoveryAuthorityPayload,
  GovernDiscoveryAuthorityResult,
} from '../../shared/actions/govern-discovery-authority.ts';
import {
  DISCOVERY_FIELD_GRANT_CHANGE,
  DISCOVERY_LOCALIZED_LABEL_CHANGE,
  DISCOVERY_UNIT_BINDING_CHANGE,
  GovernDiscoveryAuthorityPayloadSchema,
  GovernDiscoveryAuthorityResultSchema,
} from '../../shared/actions/govern-discovery-authority.ts';
import { CONFIGURATION_UNIT_RESOURCE_TYPE } from '../../shared/domain/configuration-unit.ts';
import type { ConfigurationUnitCurrent } from '../../shared/domain/configuration-unit.ts';
import { DiscoveryUnitBindingSchema } from '../../shared/domain/discovery-measurement.ts';
import type { DiscoveryFieldTarget } from '../../shared/domain/discovery-field-use.ts';
import {
  DISCOVERY_PRODUCT_TYPE,
  DISCOVERY_VARIANT_TYPE,
  DiscoveryAuthorityInvalid,
} from '../../shared/domain/discovery-field-use.ts';
import {
  attributeDefinitions,
  brands,
  configurationUnits,
  controlledAttributeValues,
  discoveryFieldGrantRevisions,
  discoveryFieldGrants,
  discoveryLocalizedLabelRevisions,
  discoveryLocalizedLabels,
  discoveryUnitBindingRevisions,
  discoveryUnitBindings,
  packageDefinitions,
  productCategories,
  products,
  productVariants,
} from '../database/schema.ts';
import { catalogActionResultSnapshotForScope } from '../persistence/catalog-action-result-snapshot.ts';
import { configurationUnitPersistenceForScope } from '../persistence/configuration-unit-persistence.ts';
import { DiscoveryAuthorityStale } from '../persistence/discovery-field-authority.ts';
import { bindMeasurementUnit } from '../persistence/discovery-unit-authority.ts';
import type { CatalogPersistenceConflict } from '../persistence/errors.ts';
import { CatalogPersistenceUnavailable } from '../persistence/errors.ts';

export const DISCOVERY_AUTHORITY_ACTION_KEY = 'commerce.catalog.govern-discovery-authority';
const moduleId = 'commerce.catalog' as const;
const strict = CATALOG_SEARCH_PARSE_OPTIONS;
const invalid = (reason: string) => new DiscoveryAuthorityInvalid({ reason });
const unavailable = (cause: unknown) =>
  Object.assign(
    new CatalogPersistenceUnavailable({
      code: 'catalog_persistence_unavailable',
      reason: 'Catalog discovery authority storage is unavailable',
    }),
    { cause },
  );
const stale = (actualRevision: number) => new DiscoveryAuthorityStale({ actualRevision });
const invalidIdentity = 'Discovery authority head identity does not match the request';
const rejectFailedCas = Effect.fn('Catalog.rejectDiscoveryAuthorityCas')(function* rejectFailedCas(
  read: Effect.Effect<readonly { readonly currentRevision: number }[], CatalogPersistenceUnavailable>,
  expectedRevision: number,
) {
  const [current] = yield* read;
  const actualRevision = current?.currentRevision ?? 0;
  return yield* actualRevision === expectedRevision ? invalid(invalidIdentity) : stale(actualRevision);
});
const payloadType = Schema.toType(GovernDiscoveryAuthorityPayloadSchema);
type Change = GovernDiscoveryAuthorityPayload['changes'][number];
type ApplyError = DiscoveryAuthorityInvalid | DiscoveryAuthorityStale | CatalogPersistenceUnavailable;
type ResultItem = GovernDiscoveryAuthorityResult['changes'][number];
type GrantChange = Extract<Change, { kind: typeof DISCOVERY_FIELD_GRANT_CHANGE }>;
type LabelChange = Extract<Change, { kind: typeof DISCOVERY_LOCALIZED_LABEL_CHANGE }>;
type UnitChange = Extract<Change, { kind: typeof DISCOVERY_UNIT_BINDING_CHANGE }>;

const identityParts = (change: Change): readonly string[] =>
  Match.value(change).pipe(
    Match.discriminatorsExhaustive('kind')({
      [DISCOVERY_FIELD_GRANT_CHANGE]: ({ decision: { target, use } }) => [
        target.tenantId,
        target.scope,
        target.field,
        target.resourceType,
        target.resourceId,
        target.attributeDefinitionId ?? '',
        target.memberVariantId ?? '',
        target.language ?? '',
        use,
      ],
      [DISCOVERY_LOCALIZED_LABEL_CHANGE]: ({ decision: { locale, resourceId, resourceType, tenantId } }) => [
        tenantId,
        resourceType,
        resourceId,
        locale,
      ],
      [DISCOVERY_UNIT_BINDING_CHANGE]: ({ decision: { definitionRef, unitSymbol } }) => [
        definitionRef.tenantId,
        definitionRef.resourceId,
        unitSymbol,
      ],
    }),
  );

/** Preflight all decisions before writing. Run both phases in the same governed Action transaction. */
export const applyDiscoveryAuthorityChanges = Effect.fn('Catalog.applyDiscoveryAuthorityChanges')(
  function* applyChanges(
    payload: GovernDiscoveryAuthorityPayload,
    tenantId: string,
    prepare: (
      change: Change,
      reason: string,
    ) => Effect.Effect<{ readonly write: Effect.Effect<ResultItem, ApplyError> }, ApplyError>,
  ) {
    const { changes, reason } = yield* Schema.decodeUnknownEffect(payloadType)(payload, strict).pipe(
      Effect.mapError((cause) => new DiscoveryAuthorityInvalid({ cause, reason: 'Invalid discovery authority batch' })),
    );
    const ordered = changes.map((change, index) => ({
      change,
      head: [change.kind, ...identityParts(change)].join('/'),
      index,
    }));
    const heads = ordered.map(({ head }) => head);
    const suppliedIds = changes.flatMap((change) => {
      if (change.kind === DISCOVERY_UNIT_BINDING_CHANGE) {
        return [];
      }
      const id = change.kind === DISCOVERY_FIELD_GRANT_CHANGE ? change.decision.grantId : change.decision.labelId;
      return id === undefined ? [] : [`${change.kind}/${id}`];
    });
    if (new Set(heads).size !== heads.length || new Set(suppliedIds).size !== suppliedIds.length) {
      return yield* invalid('Each discovery authority head may be changed only once per invocation');
    }
    if (changes.some((change) => identityParts(change)[0] !== tenantId)) {
      return yield* invalid(invalidIdentity);
    }
    const sorted = ordered.toSorted((left, right) => {
      if (left.head === right.head) {
        return 0;
      }
      return left.head < right.head ? -1 : 1;
    });
    const pending = yield* Effect.forEach(
      sorted,
      ({ change, index }) => prepare(change, reason).pipe(Effect.map(({ write }) => ({ index, write }))),
      { concurrency: 1 },
    );
    const results = yield* Effect.forEach(
      pending,
      ({ index, write }) => write.pipe(Effect.map((result) => ({ index, result }))),
      { concurrency: 1 },
    );
    const inRequestOrder = results.toSorted((left, right) => left.index - right.index).map(({ result }) => result);
    return yield* Schema.decodeUnknownEffect(GovernDiscoveryAuthorityResultSchema)(
      { changes: inRequestOrder },
      strict,
    ).pipe(Effect.mapError(unavailable));
  },
);

interface DiscoveryAuthorityActionSupport {
  readonly apply: (
    payload: GovernDiscoveryAuthorityPayload,
  ) => Effect.Effect<GovernDiscoveryAuthorityResult, ApplyError>;
  readonly captureResult: (
    result: GovernDiscoveryAuthorityResult,
  ) => Effect.Effect<void, CatalogPersistenceConflict | CatalogPersistenceUnavailable>;
  readonly readStoredResult: () => Effect.Effect<GovernDiscoveryAuthorityResult, CatalogPersistenceUnavailable>;
}

export const discoveryAuthorityActionForScope = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  actionInvocationId: string,
  evaluatedAt: DateTime.Utc,
): DiscoveryAuthorityActionSupport => {
  const { tenantId } = transaction.scope;
  const audit = { actingPrincipalId: scope.principalId, actionInvocationId, tenantId };
  const now = DateTime.toDateUtc(evaluatedAt);
  const units = configurationUnitPersistenceForScope(transaction, scope);
  const snapshot = catalogActionResultSnapshotForScope(transaction, scope, {
    decode: (encoded) => Schema.decodeUnknownEffect(GovernDiscoveryAuthorityResultSchema)(encoded, strict),
    encode: (result: GovernDiscoveryAuthorityResult) =>
      Schema.encodeEffect(GovernDiscoveryAuthorityResultSchema)(result, strict),
  });
  const snapshotIdentity = { actionInvocationId, actionKey: DISCOVERY_AUTHORITY_ACTION_KEY, schemaVersion: 1 };

  const requireReference = Effect.fn('Catalog.requireDiscoveryAuthorityReference')(function* requireReference(
    table: PgTable & { readonly tenantId: PgColumn },
    id: PgColumn,
    resourceId: string,
    extra?: SQL,
  ) {
    const [row] = yield* transaction
      .select({ id })
      .from(table)
      .where(and(eq(table.tenantId, tenantId), eq(id, resourceId), extra))
      .for('share')
      .pipe(Effect.mapError(unavailable));
    return yield* row === undefined
      ? Effect.fail(invalid('Catalog discovery authority reference is missing or mismatched'))
      : Effect.void;
  });
  const requireResource = (resourceType: DiscoveryFieldTarget['resourceType'], resourceId: string, memberId?: string) =>
    Match.value(resourceType).pipe(
      Match.when(DISCOVERY_PRODUCT_TYPE, () => requireReference(products, products.productId, resourceId)),
      Match.when(DISCOVERY_VARIANT_TYPE, () =>
        requireReference(productVariants, productVariants.variantId, resourceId),
      ),
      Match.when('commerce.catalog.attribute-definition', () =>
        requireReference(attributeDefinitions, attributeDefinitions.attributeDefinitionId, resourceId),
      ),
      Match.when('commerce.catalog.brand', () => requireReference(brands, brands.brandId, resourceId)),
      Match.when('commerce.catalog.controlled-attribute-value', () =>
        requireReference(controlledAttributeValues, controlledAttributeValues.controlledAttributeValueId, resourceId),
      ),
      Match.when('commerce.catalog.package-definition', () =>
        requireReference(
          packageDefinitions,
          packageDefinitions.packageDefinitionId,
          resourceId,
          memberId === undefined ? undefined : eq(packageDefinitions.variantId, memberId),
        ),
      ),
      Match.when('commerce.catalog.product-category', () =>
        requireReference(productCategories, productCategories.categoryId, resourceId),
      ),
      Match.when(CONFIGURATION_UNIT_RESOURCE_TYPE, () =>
        requireReference(configurationUnits, configurationUnits.unitId, resourceId),
      ),
      Match.exhaustive,
    );

  const requireDefinition = (id: string | null) =>
    id === null ? Effect.void : requireReference(attributeDefinitions, attributeDefinitions.attributeDefinitionId, id);

  const prepareGrant = Effect.fn('Catalog.prepareDiscoveryGrant')(function* prepareGrant(
    change: GrantChange,
    reason: string,
  ) {
    const { decision, evidenceRefs, expectedRevision, kind } = change;
    const { effectiveFrom, effectiveTo, grantId, revision, state, target, use } = decision;
    if (
      revision !== expectedRevision + 1 ||
      (effectiveTo !== undefined && !DateTime.isLessThan(effectiveFrom, effectiveTo))
    ) {
      return yield* invalid('Invalid field grant revision or effective window');
    }
    const {
      attributeDefinitionId = null,
      field,
      language = null,
      memberVariantId = null,
      resourceId,
      resourceType,
    } = target;
    const table = discoveryFieldGrants;
    const head = {
      attributeDefinitionId,
      field,
      language,
      memberVariantId,
      resourceId,
      resourceType,
      scope: target.scope,
      tenantId,
      use,
    };
    const identity = and(
      eq(table.tenantId, tenantId),
      eq(table.scope, target.scope),
      eq(table.field, field),
      eq(table.resourceType, resourceType),
      eq(table.resourceId, resourceId),
      eq(table.use, use),
      attributeDefinitionId === null
        ? isNull(table.attributeDefinitionId)
        : eq(table.attributeDefinitionId, attributeDefinitionId),
      memberVariantId === null ? isNull(table.memberVariantId) : eq(table.memberVariantId, memberVariantId),
      language === null ? isNull(table.language) : eq(table.language, language),
    );
    const [existing] = yield* transaction.select().from(table).where(identity).pipe(Effect.mapError(unavailable));
    if ((existing?.currentRevision ?? 0) !== expectedRevision) {
      return yield* stale(existing?.currentRevision ?? 0);
    }
    if (existing !== undefined && existing.grantId !== grantId) {
      return yield* invalid(invalidIdentity);
    }
    if (existing === undefined || state === 'GRANTED') {
      yield* requireResource(resourceType, resourceId, memberVariantId ?? undefined);
      yield* requireDefinition(attributeDefinitionId);
    }
    return {
      write: Effect.gen(function* writeGrant() {
        const [saved] = yield* (
          existing === undefined
            ? transaction
                .insert(table)
                .values({ ...head, currentRevision: revision })
                .onConflictDoNothing()
                .returning()
            : transaction
                .update(table)
                .set({ currentRevision: revision, updatedAt: now })
                .where(and(identity, eq(table.grantId, existing.grantId), eq(table.currentRevision, expectedRevision)))
                .returning()
        ).pipe(Effect.mapError(unavailable));
        if (saved === undefined) {
          return yield* rejectFailedCas(
            transaction.select().from(table).where(identity).pipe(Effect.mapError(unavailable)),
            expectedRevision,
          );
        }
        yield* transaction
          .insert(discoveryFieldGrantRevisions)
          .values({
            ...audit,
            effectiveFrom: DateTime.toDateUtc(effectiveFrom),
            effectiveTo: effectiveTo === undefined ? null : DateTime.toDateUtc(effectiveTo),
            evidenceRefs: [...evidenceRefs],
            grantId: saved.grantId,
            reason,
            revision,
            state,
          })
          .pipe(Effect.mapError(unavailable));
        return { id: saved.grantId, kind, revision };
      }),
    };
  });

  const prepareLabel = Effect.fn('Catalog.prepareDiscoveryLabel')(function* prepareLabel(
    change: LabelChange,
    reason: string,
  ) {
    const { decision, expectedRevision, kind } = change;
    const { label, labelId, locale, resourceId, resourceType, revision, state } = decision;
    if (revision !== expectedRevision + 1) {
      return yield* invalid('Invalid localized label revision');
    }
    const table = discoveryLocalizedLabels;
    const identity = and(
      eq(table.tenantId, tenantId),
      eq(table.resourceId, resourceId),
      eq(table.resourceType, resourceType),
      eq(table.locale, locale),
    );
    const [existing] = yield* transaction.select().from(table).where(identity).pipe(Effect.mapError(unavailable));
    if ((existing?.currentRevision ?? 0) !== expectedRevision) {
      return yield* stale(existing?.currentRevision ?? 0);
    }
    if (existing !== undefined && existing.labelId !== labelId) {
      return yield* invalid(invalidIdentity);
    }
    if (existing === undefined || state === 'APPROVED') {
      yield* requireResource(resourceType, resourceId);
    }
    return {
      write: Effect.gen(function* writeLabel() {
        const [saved] = yield* (
          existing === undefined
            ? transaction
                .insert(table)
                .values({ currentRevision: revision, locale, resourceId, resourceType, tenantId })
                .onConflictDoNothing()
                .returning()
            : transaction
                .update(table)
                .set({ currentRevision: revision, updatedAt: now })
                .where(and(identity, eq(table.labelId, existing.labelId), eq(table.currentRevision, expectedRevision)))
                .returning()
        ).pipe(Effect.mapError(unavailable));
        if (saved === undefined) {
          return yield* rejectFailedCas(
            transaction.select().from(table).where(identity).pipe(Effect.mapError(unavailable)),
            expectedRevision,
          );
        }
        yield* transaction
          .insert(discoveryLocalizedLabelRevisions)
          .values({ ...audit, label, labelId: saved.labelId, reason, revision, state })
          .pipe(Effect.mapError(unavailable));
        return { id: saved.labelId, kind, revision };
      }),
    };
  });

  const prepareUnit = Effect.fn('Catalog.prepareDiscoveryUnit')(function* prepareUnit(
    change: UnitChange,
    reason: string,
  ) {
    const { decision, kind } = change;
    const { definitionRef, expectedRevision, unitSymbol } = decision;
    const attributeDefinitionId = definitionRef.resourceId;
    const table = discoveryUnitBindings;
    const revisions = discoveryUnitBindingRevisions;
    const identity = and(
      eq(table.tenantId, tenantId),
      eq(table.attributeDefinitionId, attributeDefinitionId),
      eq(table.unitSymbol, unitSymbol),
    );
    const [head] = yield* transaction.select().from(table).where(identity).pipe(Effect.mapError(unavailable));
    if ((head?.currentRevision ?? 0) !== expectedRevision) {
      return yield* stale(head?.currentRevision ?? 0);
    }
    const [definition] = yield* transaction
      .select()
      .from(attributeDefinitions)
      .where(
        and(
          eq(attributeDefinitions.tenantId, tenantId),
          eq(attributeDefinitions.attributeDefinitionId, attributeDefinitionId),
        ),
      )
      .for('share')
      .pipe(Effect.mapError(unavailable));
    if (definition === undefined) {
      return yield* invalid('Measurement definition is missing');
    }
    const [previous] =
      head === undefined
        ? []
        : yield* transaction
            .select()
            .from(revisions)
            .where(
              and(
                eq(revisions.tenantId, tenantId),
                eq(revisions.bindingId, head.bindingId),
                eq(revisions.revision, head.currentRevision),
              ),
            )
            .pipe(Effect.mapError(unavailable));
    if (head !== undefined && previous === undefined) {
      return yield* unavailable('Missing current measurement binding revision');
    }
    const existing =
      previous === undefined
        ? undefined
        : yield* Schema.decodeUnknownEffect(DiscoveryUnitBindingSchema)(
            {
              definitionRef,
              revision: previous.revision,
              state: previous.state,
              unit: {
                revision: previous.unitRevision,
                unitRef: {
                  moduleId,
                  resourceId: previous.unitId,
                  resourceType: CONFIGURATION_UNIT_RESOURCE_TYPE,
                  tenantId,
                },
              },
              unitSymbol,
            },
            strict,
          ).pipe(Effect.mapError(unavailable));
    let current: ConfigurationUnitCurrent = { status: 'NO_CURRENT' };
    if ('unit' in decision) {
      const unitId = decision.unit.unitRef.resourceId;
      if (decision.unit.unitRef.tenantId !== tenantId) {
        return yield* invalid(invalidIdentity);
      }
      const [unit] = yield* transaction
        .select()
        .from(configurationUnits)
        .where(and(eq(configurationUnits.tenantId, tenantId), eq(configurationUnits.unitId, unitId)))
        .for('share')
        .pipe(Effect.mapError(unavailable));
      if (unit !== undefined) {
        current = yield* units.readCurrent(unitId, now).pipe(Effect.mapError(unavailable));
      }
    }
    const next = yield* bindMeasurementUnit(decision, definition, existing, current, evaluatedAt).pipe(
      Effect.mapError((error) =>
        Match.value(error).pipe(
          Match.tag('DiscoveryUnitBindingStale', ({ actualRevision }) => stale(actualRevision)),
          Match.tag(
            'DiscoveryUnitBindingInvalid',
            (cause) => new DiscoveryAuthorityInvalid({ cause, reason: cause.reason }),
          ),
          Match.exhaustive,
        ),
      ),
    );
    return {
      write: Effect.gen(function* writeUnit() {
        const { revision, state, unit } = next;
        const [saved] = yield* (
          head === undefined
            ? transaction
                .insert(table)
                .values({ attributeDefinitionId, currentRevision: revision, tenantId, unitSymbol })
                .onConflictDoNothing()
                .returning()
            : transaction
                .update(table)
                .set({ currentRevision: revision, updatedAt: now })
                .where(and(identity, eq(table.bindingId, head.bindingId), eq(table.currentRevision, expectedRevision)))
                .returning()
        ).pipe(Effect.mapError(unavailable));
        if (saved === undefined) {
          return yield* rejectFailedCas(
            transaction.select().from(table).where(identity).pipe(Effect.mapError(unavailable)),
            expectedRevision,
          );
        }
        yield* transaction
          .insert(revisions)
          .values({
            ...audit,
            bindingId: saved.bindingId,
            reason,
            revision,
            state,
            unitId: unit.unitRef.resourceId,
            unitRevision: unit.revision,
          })
          .pipe(Effect.mapError(unavailable));
        return { id: saved.bindingId, kind, revision };
      }),
    };
  });

  const prepare = (
    change: Change,
    reason: string,
  ): Effect.Effect<
    {
      readonly write: Effect.Effect<ResultItem, ApplyError>;
    },
    ApplyError
  > =>
    Match.value(change).pipe(
      Match.discriminatorsExhaustive('kind')({
        [DISCOVERY_FIELD_GRANT_CHANGE]: (grant) => prepareGrant(grant, reason),
        [DISCOVERY_LOCALIZED_LABEL_CHANGE]: (label) => prepareLabel(label, reason),
        [DISCOVERY_UNIT_BINDING_CHANGE]: (unit) => prepareUnit(unit, reason),
      }),
    );
  return {
    apply: (payload: GovernDiscoveryAuthorityPayload) => applyDiscoveryAuthorityChanges(payload, tenantId, prepare),
    captureResult: (result: GovernDiscoveryAuthorityResult) =>
      snapshot.insert(snapshotIdentity, result).pipe(Effect.asVoid),
    readStoredResult: () => snapshot.read(snapshotIdentity),
  };
};

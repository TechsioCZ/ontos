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
import { configurationUnitPersistenceForScope } from './configuration-unit-persistence.ts';
import { DiscoveryAuthorityStale } from './discovery-field-authority.ts';
import { bindMeasurementUnit } from './discovery-unit-authority.ts';
import { CatalogPersistenceUnavailable } from './errors.ts';

export type DiscoveryAuthorityChange = GovernDiscoveryAuthorityPayload['changes'][number];
export type DiscoveryAuthorityChangeError =
  | DiscoveryAuthorityInvalid
  | DiscoveryAuthorityStale
  | CatalogPersistenceUnavailable;
export interface PreparedDiscoveryAuthorityChange {
  readonly write: Effect.Effect<GovernDiscoveryAuthorityResult['changes'][number], DiscoveryAuthorityChangeError>;
}
interface DiscoveryAuthorityChanges {
  readonly prepare: (
    change: DiscoveryAuthorityChange,
    reason: string,
  ) => Effect.Effect<PreparedDiscoveryAuthorityChange, DiscoveryAuthorityChangeError>;
}

type GrantChange = Extract<DiscoveryAuthorityChange, { kind: typeof DISCOVERY_FIELD_GRANT_CHANGE }>;
type LabelChange = Extract<DiscoveryAuthorityChange, { kind: typeof DISCOVERY_LOCALIZED_LABEL_CHANGE }>;
type UnitChange = Extract<DiscoveryAuthorityChange, { kind: typeof DISCOVERY_UNIT_BINDING_CHANGE }>;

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

/** Validates one governed authority change and returns its CAS write; the fence triggers advance the source epoch. */
export const discoveryAuthorityChangesForScope = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  actionInvocationId: string,
  evaluatedAt: DateTime.Utc,
): DiscoveryAuthorityChanges => {
  const { tenantId } = transaction.scope;
  const audit = { actingPrincipalId: scope.principalId, actionInvocationId, tenantId };
  const now = DateTime.toDateUtc(evaluatedAt);
  const units = configurationUnitPersistenceForScope(transaction, scope);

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
    change: DiscoveryAuthorityChange,
    reason: string,
  ): Effect.Effect<PreparedDiscoveryAuthorityChange, DiscoveryAuthorityChangeError> =>
    Match.value(change).pipe(
      Match.discriminatorsExhaustive('kind')({
        [DISCOVERY_FIELD_GRANT_CHANGE]: (grant) => prepareGrant(grant, reason),
        [DISCOVERY_LOCALIZED_LABEL_CHANGE]: (label) => prepareLabel(label, reason),
        [DISCOVERY_UNIT_BINDING_CHANGE]: (unit) => prepareUnit(unit, reason),
      }),
    );
  return { prepare };
};

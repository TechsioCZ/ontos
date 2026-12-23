import { createHash } from 'node:crypto';
import { CreateProductPayloadSchema } from '@app/catalog/api/create-product-action';
import { CreateProductRecoveryResponseSchema } from '@app/catalog/api/create-product-recovery';
import { ProductActionInvocationIdSchema } from '@app/catalog/domain/product';
import { GovernVariantAxesRecoveryResponseSchema } from '@app/catalog/api/govern-variant-axes-recovery';
import { ConfirmVariantCombinationResultSchema } from '@app/catalog/api/confirm-variant-combination-recovery';
import { SetProductLocalizedFactsRecoveryResponseSchema } from '@app/catalog/api/set-product-localized-facts-recovery';
import { UpdateProductRecoveryResponseSchema } from '@app/catalog/api/update-product-recovery';
import { SetProductUnitTargetDivisibilityResultSchema } from '@app/catalog/api/set-product-unit-target-divisibility-recovery';
import { DecideProductTypeUnnecessaryResultSchema } from '@app/catalog/api/decide-product-type-unnecessary-recovery';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { VariantRefSchema } from '@app/catalog-selection-contracts/resources/variant';
import type { ProductUnitRefSchema } from '@app/catalog-selection-contracts/resources/product-unit';
import { SymmyEffectOutcomeSchema, SymmyOwnerEffectRefSchema } from '@app/shared-contracts/symmy';
import { assert, expect } from 'effect-rstest';
import { Effect, Option, Schema } from 'effect';

import { createProductAction } from '../../../verticals/catalog/src/actions/create-product.action.ts';
import type { prepareInternalSyncAuthority } from './symmy-c14-sync-authority.mts';
import { internalSyncSource } from './symmy-c14-sync-plans.mts';

type Authority = Effect.Success<ReturnType<typeof prepareInternalSyncAuthority>>;
const CATALOG_MODULE_KEY = 'commerce.catalog';

const uuid = Schema.String.check(Schema.isUUID());
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const nameEffectKey = 'readiness-name';
const productReceiptSchema = Schema.TaggedStruct('ProductCreated', {
  actionInvocationId: ProductActionInvocationIdSchema,
  initialVariantRef: VariantRefSchema,
  productRef: ProductRefSchema,
  productRevision: CreateProductRecoveryResponseSchema.fields.product.fields.revision,
  variantRevision: CreateProductRecoveryResponseSchema.fields.product.fields.revision,
});
const readinessFields = {
  outcome: SymmyEffectOutcomeSchema.members[0],
  owner_receipt: Schema.OptionFromNullOr(Schema.Json),
  product_receipt: productReceiptSchema,
  product_result: CreateProductRecoveryResponseSchema,
  ref: SymmyOwnerEffectRefSchema,
  source_product: CreateProductPayloadSchema,
};
const committedSnapshotSchema = Schema.Struct({
  ...readinessFields,
  acting_principal_id: uuid,
  action_key: Schema.String,
  committed_reply: Schema.Struct({ encoded: Schema.Json, kind: Schema.Literal('result') }),
  core_action_key: Schema.String,
  core_principal_id: uuid,
  core_request_hash: digest,
  core_status: Schema.Literal('succeeded'),
  effect_key: Schema.String,
  invocation_id: uuid,
  owner_auth_context_ref: Schema.String,
  owner_executor_principal_id: uuid,
  owner_request_hash: digest,
  result: Schema.Json,
  schema_version: Schema.Literal(1),
});
// A re-import of a Product that is already ACTIVE prepares nothing: its create records that lifecycle and each
// readiness step settles unchanged before any owner Action, so the step has no invocation, resolution or receipt.
const adoptedProductReceiptSchema = Schema.TaggedStruct('ProductCreated', {
  actionInvocationId: ProductActionInvocationIdSchema,
  initialVariantRef: VariantRefSchema,
  lifecycle: Schema.Literal('ACTIVE'),
  productRef: ProductRefSchema,
});
const readinessActions = {
  'readiness-activate': 'update-product',
  'readiness-axes': 'govern-variant-axes',
  'readiness-confirm': 'confirm-variant-combination',
  'readiness-name': 'set-product-localized-facts',
  'readiness-unit': 'set-product-unit-target-divisibility',
  'readiness-untyped': 'decide-product-type-unnecessary',
} as const;
const adoptedRowSchema = Schema.Struct({
  ...readinessFields,
  acting_principal_id: Schema.Null,
  action_key: Schema.Null,
  committed_reply: Schema.Null,
  core_action_key: Schema.Null,
  core_principal_id: Schema.Null,
  core_request_hash: Schema.Null,
  core_status: Schema.Null,
  effect_key: Schema.Literals([
    'readiness-activate',
    'readiness-axes',
    'readiness-confirm',
    'readiness-name',
    'readiness-unit',
    'readiness-untyped',
  ]),
  invocation_id: Schema.Null,
  owner_auth_context_ref: Schema.Null,
  owner_executor_principal_id: Schema.Null,
  owner_receipt: Schema.Null,
  owner_request_hash: Schema.Null,
  product_receipt: adoptedProductReceiptSchema,
  result: Schema.Null,
  schema_version: Schema.Null,
  source_product: Schema.Null,
});
const axesReceiptSchema = Schema.TaggedStruct('ReadinessAxes', {
  axisRevision: GovernVariantAxesRecoveryResponseSchema.fields.axisRevision,
});
const variantReceiptSchema = Schema.TaggedStruct('ReadinessVariant', {
  variantRevision: UpdateProductRecoveryResponseSchema.fields.product.fields.revision,
});
const activationReceiptSchema = Schema.TaggedStruct('ReadinessProduct', {
  productRevision: UpdateProductRecoveryResponseSchema.fields.product.fields.revision,
});
const correlationSchema = Schema.Struct({
  acting_principal_id: uuid,
  action_invocation_id: uuid,
  core_action_key: Schema.Literal('commerce.catalog.create-product'),
  core_principal_id: uuid,
  core_status: Schema.Literal('succeeded'),
  entity_kind: Schema.Literals(['PRODUCT', 'VARIANT']),
  intent_fingerprint: digest,
  issuer_id: Schema.String,
  mapping_revision: Schema.String,
  product_id: uuid,
  record_id: Schema.String,
  record_namespace: Schema.String,
  route_scope: Schema.String,
  tenant_id: uuid,
  variant_id: uuid,
});
const currentSchema = Schema.Struct({
  axes: Schema.Array(uuid),
  axis_revision: Schema.Int,
  combination_axis_revision: Schema.Int,
  combination_key: digest,
  decision_actor: uuid,
  decision_revision: Schema.Int,
  decision_state: Schema.Literal('CONFIRMED'),
  divisible: Schema.Literal(false),
  locale: Schema.Literal('en'),
  localized_actor: uuid,
  localized_invocation_id: uuid,
  localized_revision: Schema.Int,
  localized_state: Schema.Literal('SET'),
  name: Schema.String,
  product_lifecycle: Schema.Literal('ACTIVE'),
  product_revision: Schema.Int,
  structured_attributes_required: Schema.Literal(false),
  unit_id: uuid,
  unit_revision: Schema.Int,
  value_revision_tokens: Schema.Array(Schema.String),
  variant_axes_required: Schema.Literal(false),
  variant_lifecycle: Schema.Literal('ACTIVE'),
  variant_revision: Schema.Int,
  variant_revision_tokens: Schema.Array(Schema.String),
});

interface CatalogEvidenceInput {
  /** A new key re-sending the same Products after they are ACTIVE, instead of the job that prepared them. */
  readonly adoption: boolean;
  readonly authority: Authority;
  readonly jobId: string;
  readonly keys: readonly string[];
  readonly sourceRouteId: string;
  readonly unitRef: typeof ProductUnitRefSchema.Type;
}
interface CatalogEvidence {
  readonly invocations: readonly { readonly effectKey: string; readonly invocationId: string }[];
  readonly key: string;
  readonly snapshots: readonly { readonly effectKey: string; readonly result: typeof Schema.Json.Type }[];
  readonly state: Effect.Success<ReturnType<typeof currentCatalogState>> & {
    readonly productRef: typeof ProductRefSchema.Type;
    readonly variantRef: typeof VariantRefSchema.Type;
  };
}
const readinessRows = (input: CatalogEvidenceInput) => {
  const { admin, systemPrincipalId, tenantId } = input.authority;
  return admin`
      select e.effect_key, coalesce(e.resolved_effect,e.effect)->'ref' as ref,
        e.resolved_effect#>'{intent,payload,sourceProduct}' as source_product,
        e.owner_invocation_id as invocation_id, e.owner_executor_principal_id, e.owner_request_hash,
        e.owner_auth_context_ref,
        e.owner_receipt, e.outcome, parent.owner_receipt as product_receipt,
        original.encoded_result as product_result,
        s.action_key, s.acting_principal_id, s.schema_version, s.encoded_result as result,
        i.status as core_status, i.action_key as core_action_key, i.principal_id as core_principal_id,
        i.request_hash as core_request_hash, i.committed_reply_json as committed_reply
      from symmy_integration.job_effects e
      join symmy_integration.job_effects parent on parent.tenant_id=e.tenant_id and parent.job_id=e.job_id
        and parent.item_id=e.item_id and parent.effect_key='product-create'
      left join catalog.catalog_result_snapshots original on original.tenant_id=parent.tenant_id
        and original.action_invocation_id::text=parent.owner_receipt->>'actionInvocationId'
        and original.action_key='commerce.catalog.create-product'
        and original.acting_principal_id=${systemPrincipalId}
        and original.schema_version=${Number(createProductAction.descriptor.schemaVersion)}
      left join catalog.catalog_result_snapshots s on s.tenant_id=e.tenant_id
        and s.action_invocation_id=e.owner_invocation_id
      left join core.action_invocations i on i.tenant_id=e.tenant_id
        and i.action_invocation_id=e.owner_invocation_id
      where e.tenant_id=${tenantId} and e.job_id=${input.jobId} and e.effect_key like 'readiness-%'
      order by e.effect_key
    `;
};

/** The source correlations and the current readiness facts Catalog holds for one source Product. */
const currentCatalogState = Effect.fn('InternalC14Sync.currentCatalogState')(function* currentCatalogState(
  input: CatalogEvidenceInput,
  key: string,
  receipt: {
    readonly actionInvocationId: string;
    readonly initialVariantRef: typeof VariantRefSchema.Type;
    readonly productRef: typeof ProductRefSchema.Type;
  },
) {
  const { admin, systemPrincipalId, tenantId } = input.authority;
  const recordId = `product:sku:${key}`;
  const { initialVariantRef, productRef } = receipt;
  const correlations = yield* admin`
          select c.*, i.status as core_status, i.action_key as core_action_key, i.principal_id as core_principal_id
          from catalog.catalog_source_correlations c
          left join core.action_invocations i on i.tenant_id=c.tenant_id and i.action_invocation_id=c.action_invocation_id
          where c.tenant_id=${tenantId} and c.product_id=${productRef.resourceId}
          order by c.entity_kind, c.record_id
        `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(correlationSchema))));
  expect(correlations).toHaveLength(2);
  expect(correlations.map(({ entity_kind, record_id }) => ({ entity_kind, record_id }))).toEqual([
    { entity_kind: 'PRODUCT', record_id: recordId },
    { entity_kind: 'VARIANT', record_id: `variant:sku:${key}` },
  ]);
  for (const correlation of correlations) {
    expect(correlation).toMatchObject({
      acting_principal_id: systemPrincipalId,
      action_invocation_id: receipt.actionInvocationId,
      core_principal_id: systemPrincipalId,
      issuer_id: internalSyncSource.issuerId,
      mapping_revision: internalSyncSource.mappingVersion,
      product_id: productRef.resourceId,
      record_namespace: internalSyncSource.namespace,
      route_scope: input.sourceRouteId,
      tenant_id: tenantId,
      variant_id: initialVariantRef.resourceId,
    });
  }
  const currentRows = yield* admin`
          select p.lifecycle_state as product_lifecycle, p.current_revision as product_revision,
            v.lifecycle_state as variant_lifecycle, v.current_revision as variant_revision,
            v.combination_axis_revision, v.combination_key,
            a.axis_revision, a.attribute_definition_ids as axes,
            l.locale, l.current_revision as localized_revision, l.state as localized_state, l.name,
            lr.acting_principal_id as localized_actor, lr.action_invocation_id as localized_invocation_id,
            u.unit_id, u.current_revision as unit_revision, u.divisible,
            d.decision_revision, d.decision_state, d.structured_attributes_required, d.variant_axes_required,
            d.value_revision_tokens, d.variant_revision_tokens, d.acting_principal_id as decision_actor
          from catalog.products p
          join catalog.product_variants v on v.tenant_id=p.tenant_id and v.product_id=p.product_id
          join catalog.product_variant_axis_events a on a.tenant_id=p.tenant_id and a.product_id=p.product_id
          join catalog.product_localized_facts l on l.tenant_id=p.tenant_id and l.product_id=p.product_id
          join catalog.product_localized_fact_revisions lr on lr.tenant_id=l.tenant_id and lr.product_id=l.product_id
            and lr.locale=l.locale and lr.revision=l.current_revision
          join catalog.variant_unit_divisibility u on u.tenant_id=v.tenant_id and u.variant_id=v.variant_id
          join catalog.product_type_untyped_decisions d on d.tenant_id=p.tenant_id and d.product_id=p.product_id
          where p.tenant_id=${tenantId} and p.product_id=${productRef.resourceId}
            and v.variant_id=${initialVariantRef.resourceId}
        `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(currentSchema))));
  expect(currentRows).toHaveLength(1);
  const [current] = currentRows;
  assert.isDefined(current);
  return { correlations, current };
});

/**
 * A re-import of Products that are ACTIVE already: the create records that lifecycle, and every readiness step settles
 * unchanged before any owner Action, so none of them has an invocation, a resolved command or a receipt.
 */
const adoptedCatalogEvidence = Effect.fn('InternalC14Sync.adoptedCatalogEvidence')(function* adoptedCatalogEvidence(
  input: CatalogEvidenceInput,
) {
  const { tenantId } = input.authority;
  const rows = yield* readinessRows(input).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(adoptedRowSchema))),
  );
  expect(rows).toHaveLength(input.keys.length * 6);
  return yield* Effect.forEach(
    input.keys,
    Effect.fn('InternalC14Sync.adoptedSkuEvidence')(function* adoptedSkuEvidence(key: string) {
      const recordId = `product:sku:${key}`;
      const own = rows.filter(({ ref }) => ref.occurrence.record.sourceRecordId === recordId);
      expect(own.map(({ effect_key }) => effect_key).toSorted()).toEqual(Object.keys(readinessActions).toSorted());
      const [first] = own;
      assert.isDefined(first);
      const receipt = first.product_receipt;
      const original = first.product_result;
      expect(original.product.productRef).toEqual(receipt.productRef);
      expect(original.variantId).toBe(receipt.initialVariantRef.resourceId);
      for (const row of own) {
        expect(row.product_receipt).toEqual(receipt);
        expect(row.product_result).toEqual(original);
        expect(row.outcome).toMatchObject({
          effectId: row.ref.effectId,
          owner: CATALOG_MODULE_KEY,
          status: 'accepted_no_change',
        });
        expect(row.ref.operation).toEqual({
          entrypointKey: `commerce.catalog.${readinessActions[row.effect_key]}`,
          moduleId: CATALOG_MODULE_KEY,
          schemaVersion: '1',
        });
        expect(row.ref.originalTarget).toBeUndefined();
        expect(row.ref.occurrence.record).toEqual({
          entityKind: 'PRODUCT',
          issuerId: internalSyncSource.issuerId,
          route: { integrationRouteId: input.sourceRouteId, tenantId },
          sourceNamespace: internalSyncSource.namespace,
          sourceRecordId: recordId,
        });
      }
      const state = yield* currentCatalogState(input, key, receipt);
      const evidence: CatalogEvidence = {
        invocations: [],
        key,
        snapshots: [],
        state: { ...state, productRef: receipt.productRef, variantRef: receipt.initialVariantRef },
      };
      return evidence;
    }),
    { concurrency: 1 },
  );
});

/** Reads committed owner evidence, not just the worker's accepted status labels. */
export const assertInternalSyncCatalog = Effect.fn('InternalC14Sync.catalogReadinessEvidence')(
  function* catalogReadinessEvidence(input: CatalogEvidenceInput) {
    if (input.adoption) {
      return yield* adoptedCatalogEvidence(input);
    }
    const { systemPrincipalId, tenantId } = input.authority;
    const snapshots = yield* readinessRows(input).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(committedSnapshotSchema))),
    );
    expect(snapshots).toHaveLength(input.keys.length * 6);
    return yield* Effect.forEach(
      input.keys,
      Effect.fn('InternalC14Sync.catalogSkuEvidence')(function* skuEvidence(key: string) {
        const recordId = `product:sku:${key}`;
        const rows = snapshots.filter(({ ref }) => ref.occurrence.record.sourceRecordId === recordId);
        expect(rows).toHaveLength(6);
        const rowFor = (effectKey: string) => {
          const matches = rows.filter(({ effect_key }) => effect_key === effectKey);
          expect(matches).toHaveLength(1);
          const [row] = matches;
          assert.isDefined(row);
          return row;
        };
        const axesRow = rowFor('readiness-axes');
        const confirmRow = rowFor('readiness-confirm');
        const nameRow = rowFor(nameEffectKey);
        const activateRow = rowFor('readiness-activate');
        const unitRow = rowFor('readiness-unit');
        const untypedRow = rowFor('readiness-untyped');
        const receipt = axesRow.product_receipt;
        const { initialVariantRef, productRef } = receipt;
        const original = axesRow.product_result;
        expect(original.product.productRef).toEqual(productRef);
        expect(original.variantId).toBe(initialVariantRef.resourceId);
        expect(receipt.productRevision).toBe(original.product.revision);
        assert.isDefined(original.initialVariantRevision);
        expect(receipt.variantRevision).toBe(original.initialVariantRevision);
        expect(productRef.tenantId).toBe(tenantId);
        expect(initialVariantRef.tenantId).toBe(tenantId);
        for (const [row, action] of [
          [axesRow, 'govern-variant-axes'],
          [confirmRow, 'confirm-variant-combination'],
          [nameRow, 'set-product-localized-facts'],
          [activateRow, 'update-product'],
          [unitRow, 'set-product-unit-target-divisibility'],
          [untypedRow, 'decide-product-type-unnecessary'],
        ] as const) {
          const actionKey = `commerce.catalog.${action}`;
          expect(row.action_key).toBe(actionKey);
          expect(row.core_action_key).toBe(actionKey);
          expect(row.owner_executor_principal_id).toBe(systemPrincipalId);
          expect(row.core_principal_id).toBe(systemPrincipalId);
          expect(row.acting_principal_id).toBe(systemPrincipalId);
          expect(row.owner_request_hash).toBe(row.core_request_hash);
          expect(row.committed_reply.encoded).toEqual(row.result);
          expect(row.ref.operation).toEqual({
            entrypointKey: actionKey,
            moduleId: CATALOG_MODULE_KEY,
            schemaVersion: '1',
          });
          expect(row.ref.originalTarget).toEqual(productRef);
          expect(row.product_receipt).toEqual(receipt);
          expect(row.product_result).toEqual(original);
          expect(row.outcome.effectId).toBe(row.ref.effectId);
          expect(row.outcome.owner).toBe(CATALOG_MODULE_KEY);
          expect(row.outcome.status).toBe('accepted_change');
          expect(row.ref.occurrence.record).toEqual({
            entityKind: 'PRODUCT',
            issuerId: internalSyncSource.issuerId,
            route: { integrationRouteId: input.sourceRouteId, tenantId },
            sourceNamespace: internalSyncSource.namespace,
            sourceRecordId: recordId,
          });
          expect(row.source_product.sourceCorrelation).toMatchObject({
            initialVariantRecordId: `variant:sku:${key}`,
            issuerId: internalSyncSource.issuerId,
            mappingRevision: internalSyncSource.mappingVersion,
            recordId,
            recordNamespace: internalSyncSource.namespace,
            routeScope: input.sourceRouteId,
          });
          expect(row.source_product.variantId).toBe(initialVariantRef.resourceId);
          expect(row.source_product.name).toBe(key);
          expect(row.ref.routeRevision).toBe(internalSyncSource.routeRevision);
          expect(row.ref.mappingVersion).toBe(internalSyncSource.mappingVersion);
        }
        const axes = yield* Schema.decodeUnknownEffect(GovernVariantAxesRecoveryResponseSchema)(axesRow.result);
        const confirmed = yield* Schema.decodeUnknownEffect(ConfirmVariantCombinationResultSchema)(confirmRow.result);
        const name = yield* Schema.decodeUnknownEffect(SetProductLocalizedFactsRecoveryResponseSchema)(nameRow.result);
        const activated = yield* Schema.decodeUnknownEffect(UpdateProductRecoveryResponseSchema)(activateRow.result);
        const unit = yield* Schema.decodeUnknownEffect(SetProductUnitTargetDivisibilityResultSchema)(unitRow.result);
        const untyped = yield* Schema.decodeUnknownEffect(DecideProductTypeUnnecessaryResultSchema)(untypedRow.result);
        for (const result of [axes, confirmed, activated, unit, untyped]) {
          expect(result.changed).toBe(true);
        }
        expect(axes.productRef).toEqual(productRef);
        const axesReceipt = yield* Schema.decodeUnknownEffect(axesReceiptSchema)(
          Option.getOrUndefined(axesRow.owner_receipt),
        );
        expect(axesReceipt.axisRevision).toBe(axes.axisRevision);
        expect(confirmed.variant.productRef).toEqual(productRef);
        expect(confirmed.variant.variantRef).toEqual(initialVariantRef);
        expect(confirmed.variant.lifecycle).toBe('ACTIVE');
        expect(confirmed.combinationAxisRevision).toBe(axes.axisRevision);
        // Source-backed variants without axes are distinguished by their original record, not the empty vector.
        const sourceParts = [
          tenantId,
          'source-record',
          internalSyncSource.issuerId,
          input.sourceRouteId,
          internalSyncSource.namespace,
          `variant:sku:${key}`,
        ];
        const encodedParts = sourceParts.map((part) => `${part.length}:${part}`).join('');
        const sourceVector = `[${encodedParts}]`;
        expect(confirmed.combinationKey).toBe(createHash('sha256').update(sourceVector).digest('hex'));
        assert.isDefined(confirmed.variantRevision);
        const variantReceipt = yield* Schema.decodeUnknownEffect(variantReceiptSchema)(
          Option.getOrUndefined(confirmRow.owner_receipt),
        );
        expect(variantReceipt.variantRevision).toBe(confirmed.variantRevision);
        expect(activated.product.productRef).toEqual(productRef);
        expect(activated.product.lifecycle).toBe('ACTIVE');
        expect(activated.product.variants).toEqual([confirmed.variant]);
        const activationReceipt = yield* Schema.decodeUnknownEffect(activationReceiptSchema)(
          Option.getOrUndefined(activateRow.owner_receipt),
        );
        expect(activationReceipt.productRevision).toBe(activated.product.revision);
        expect(unit.unit).toEqual(input.unitRef);
        expect(unit.ruleRevision.unit).toEqual(input.unitRef);
        assert.isDefined(unit.targetDivisibility);
        expect(unit.targetDivisibility).toMatchObject({
          divisible: false,
          targetId: initialVariantRef.resourceId,
          targetType: 'commerce.catalog.variant',
          tenantId,
          unit: input.unitRef,
        });
        expect(untyped.productRef).toEqual(productRef);
        expect(untyped.decisionState).toBe('CONFIRMED');
        const { correlations, current } = yield* currentCatalogState(input, key, receipt);
        const { localized_invocation_id: nameInvocationId, localized_revision: nameRevision, ...facts } = current;
        expect(name.changed).toBe(true);
        expect(nameInvocationId).toBe(nameRow.invocation_id);
        expect(nameRevision).toBe(name.revision);
        expect(facts).toEqual({
          axes: [],
          axis_revision: axes.axisRevision,
          combination_axis_revision: confirmed.combinationAxisRevision,
          combination_key: confirmed.combinationKey,
          decision_actor: systemPrincipalId,
          decision_revision: untyped.decisionRevision,
          decision_state: 'CONFIRMED',
          divisible: false,
          locale: 'en',
          localized_actor: systemPrincipalId,
          localized_state: 'SET',
          name: key,
          product_lifecycle: 'ACTIVE',
          product_revision: activated.product.revision,
          structured_attributes_required: false,
          unit_id: input.unitRef.resourceId,
          unit_revision: unit.targetDivisibility.revision,
          value_revision_tokens: [],
          variant_axes_required: false,
          variant_lifecycle: 'ACTIVE',
          variant_revision: confirmed.variantRevision,
          variant_revision_tokens: [`${initialVariantRef.resourceId}:${confirmed.variantRevision}`],
        });
        const evidence: CatalogEvidence = {
          invocations: rows.map(({ effect_key, invocation_id }) => ({
            effectKey: effect_key,
            invocationId: invocation_id,
          })),
          key,
          snapshots: rows.map(({ effect_key, result }) => ({ effectKey: effect_key, result })),
          state: { correlations, current, productRef, variantRef: initialVariantRef },
        };
        return evidence;
      }),
      { concurrency: 1 },
    );
  },
);

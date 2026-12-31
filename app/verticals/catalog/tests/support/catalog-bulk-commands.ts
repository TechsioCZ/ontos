import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import type { Effect, Schema } from 'effect';
import { randomUUID } from 'node:crypto';

import { assignSkusBulkAction } from '../../src/actions/assign-skus-bulk.action.ts';
import { prepareSourceProductsBulkAction } from '../../src/actions/prepare-source-products-bulk.action.ts';
import { createProductsBulkAction } from '../../src/actions/create-products-bulk.action.ts';
import { setProductLocalizedFactsBulkAction } from '../../src/actions/set-product-localized-facts-bulk.action.ts';
import { setVariantLocalizedFactsBulkAction } from '../../src/actions/set-variant-localized-facts-bulk.action.ts';
import type { ImportWorkload } from './import-workload.fixture.ts';

type Payload = typeof Schema.Json.Type;
/** A Product an earlier import created, for the commands that change one. */
export interface BulkTarget {
  /** The payload its creation was sent with, which a readiness step states again. */
  readonly creation: Payload;
  readonly productRef: ProductRef;
  readonly source: Readonly<
    Record<'issuerId' | 'mappingRevision' | 'recordId' | 'recordNamespace' | 'routeScope', string>
  >;
  readonly variantId: string;
}

const common = { evidenceRefs: ['fixture:erp'], reason: 'ERP product import' };
const textOf = ({ productRef }: BulkTarget, name: string, expectedRevision: number) => ({
  ...common,
  expectedRevision,
  facts: { name },
  locale: 'cs-CZ',
  productRef,
});
const nameStepOf = (target: BulkTarget, name: string, expectedRevision: number) => ({
  command: { ...textOf(target, name, expectedRevision), sourceProduct: target.creation },
  step: 'NAME',
});
const variantTextOf = (target: BulkTarget, name: string, expectedRevision: number) => ({
  ...textOf(target, name, expectedRevision),
  variantRef: { ...target.productRef, resourceId: target.variantId, resourceType: 'commerce.catalog.variant' },
});
const cardOf = ({ source }: BulkTarget, name: string, variantId: string) => ({
  name,
  sourceCorrelation: { ...source, initialVariantRecordId: `variant:${name}`, recordId: `product:${name}` },
  variantId,
});
export const skuOf = ({ productRef, source, variantId }: BulkTarget, code: string) => ({
  ...common,
  code,
  expectedRevision: 0,
  sourceCorrelation: source,
  target: { kind: 'VARIANT', tenantId: productRef.tenantId, variantId },
});

/** A type and not an interface: only that is assignable to JSON. */
export type BulkItem = Readonly<{ itemKey: string; payload: Payload }>;
interface BulkReply {
  readonly items: readonly { readonly itemKey: string; readonly outcome: string }[];
}
/** A request as the HTTP runner starts it: a repeated one asks for the saved reply. */
const sentUnder = (idempotencyKey: string) => ({ idempotencyKey, savedReply: 'answer' as const });
interface BulkCommand<Failure, Requirements> {
  readonly actionKey: string;
  /** The last owner row an item writes before its result is kept, and the column that carries the item's label. */
  readonly lastWrite: { readonly column: string; readonly table: string };
  readonly payload: (target: BulkTarget, label: string) => Payload;
  /** The rows one completed item adds. */
  readonly perItem: Readonly<Record<string, number>>;
  /** An item its single command refuses; `held` is a Product whose SKU is its Variant's id. */
  readonly refused: (target: BulkTarget, label: string, held: BulkTarget) => Payload;
  readonly send: (
    run: ImportWorkload['run'],
    items: readonly BulkItem[],
    idempotencyKey: string,
  ) => Effect.Effect<BulkReply, Failure, Requirements>;
}
const command = <Failure, Requirements>(stated: BulkCommand<Failure, Requirements>) => stated;

/**
 * Every bulk Action of the Catalog. None has a recovery Read, because Core answers a repeated request with the saved
 * reply. `catalog-bulk-actions-postgres.test.ts` runs its replay, conflict, rollback and outage proof for each entry
 * here, and `catalog-action-http-publication.test.ts` excuses exactly these Actions from having a recovery Read.
 */
export const catalogBulkCommands = [
  command({
    actionKey: createProductsBulkAction.descriptor.actionKey,
    lastWrite: { column: 'record_id', table: 'catalog_source_correlations' },
    payload: (target, label) => cardOf(target, label, randomUUID()),
    perItem: {
      'catalog.catalog_result_snapshots': 1,
      'catalog.catalog_source_correlations': 2,
      'catalog.product_variants': 1,
      'catalog.products': 1,
      'core.domain_events': 1,
      'core.outbox_messages': 0,
    },
    // Its Product is written before its Variant meets the one that exists.
    refused: (target, label, held) => cardOf(target, label, held.variantId),
    send: (run, items, key) => run(createProductsBulkAction, { items }, sentUnder(key)),
  }),
  command({
    actionKey: assignSkusBulkAction.descriptor.actionKey,
    lastWrite: { column: 'display_code', table: 'commercial_sku_assignment_revisions' },
    payload: skuOf,
    perItem: {
      'catalog.catalog_result_snapshots': 1,
      'catalog.commercial_sku_assignment_revisions': 1,
      'catalog.commercial_sku_reservations': 1,
      'core.domain_events': 0,
      'core.outbox_messages': 0,
    },
    refused: (target, _label, held) => skuOf(target, held.variantId),
    send: (run, items, key) => run(assignSkusBulkAction, { items }, sentUnder(key)),
  }),
  command({
    actionKey: setProductLocalizedFactsBulkAction.descriptor.actionKey,
    lastWrite: { column: 'name', table: 'product_localized_fact_revisions' },
    payload: (target, label) => textOf(target, label, 0),
    perItem: {
      'catalog.catalog_result_snapshots': 1,
      'catalog.product_localized_fact_revisions': 1,
      'catalog.product_localized_facts': 1,
      'core.domain_events': 1,
      'core.outbox_messages': 1,
    },
    // It names a revision nobody wrote.
    refused: (target, label) => textOf(target, label, 7),
    send: (run, items, key) => run(setProductLocalizedFactsBulkAction, { items }, sentUnder(key)),
  }),
  // Its other steps wait for an earlier one; `catalog-bulk-actions-postgres.test.ts` runs them all in their order.
  command({
    actionKey: prepareSourceProductsBulkAction.descriptor.actionKey,
    lastWrite: { column: 'name', table: 'product_localized_fact_revisions' },
    payload: (target, label) => nameStepOf(target, label, 0),
    perItem: {
      'catalog.catalog_result_snapshots': 1,
      'catalog.product_localized_fact_revisions': 1,
      'catalog.product_localized_facts': 1,
      'core.domain_events': 1,
      'core.outbox_messages': 1,
    },
    refused: (target, label) => nameStepOf(target, label, 7),
    send: (run, items, key) => run(prepareSourceProductsBulkAction, { items }, sentUnder(key)),
  }),
  command({
    actionKey: setVariantLocalizedFactsBulkAction.descriptor.actionKey,
    lastWrite: { column: 'name', table: 'variant_localized_fact_revisions' },
    payload: (target, label) => variantTextOf(target, label, 0),
    perItem: {
      'catalog.catalog_result_snapshots': 1,
      'catalog.variant_localized_fact_revisions': 1,
      'catalog.variant_localized_facts': 1,
      'core.domain_events': 0,
      'core.outbox_messages': 0,
    },
    refused: (target, label) => variantTextOf(target, label, 7),
    send: (run, items, key) => run(setVariantLocalizedFactsBulkAction, { items }, sentUnder(key)),
  }),
] as const;

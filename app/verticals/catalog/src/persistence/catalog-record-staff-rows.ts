import type { ReadServiceFactory } from '@app/core-runtime';
import { and, asc, eq, gt } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Effect } from 'effect';

import type { CatalogStaffRecord } from '../../shared/domain/catalog-staff-record.ts';
import {
  attributeDefinitions,
  brands,
  controlledAttributeValues,
  productTypes,
  productUnits,
} from '../database/schema.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

/*
 * The Catalog tenant records that are opened one at a time and found through OntOS Search: Brands, Product Units,
 * Attribute Definitions, Controlled Attribute Values and Product Types. One statement per record kind serves both the
 * governed staff detail read of a record and its staff search entry, so an entry shows exactly what the read opens.
 */

/** One Catalog tenant record with its id. */
export interface CatalogStaffRecordRow {
  readonly id: string;
  readonly record: CatalogStaffRecord;
}

const brandRows = (transaction: ScopedTransaction, tenantId: string, where: SQL | undefined, limit: number) =>
  transaction
    .select({
      id: brands.brandId,
      lifecycleState: brands.lifecycleState,
      name: brands.name,
      revision: brands.currentRevision,
    })
    .from(brands)
    .where(and(eq(brands.tenantId, tenantId), where))
    .orderBy(asc(brands.brandId))
    .limit(limit)
    .pipe(
      Effect.map((rows): readonly CatalogStaffRecordRow[] =>
        rows.map(({ id, lifecycleState, name, revision }) => ({ id, record: { lifecycleState, name, revision } })),
      ),
    );

const productUnitRows = (transaction: ScopedTransaction, tenantId: string, where: SQL | undefined, limit: number) =>
  transaction
    .select({
      code: productUnits.code,
      id: productUnits.unitId,
      lifecycleState: productUnits.lifecycleState,
      name: productUnits.label,
      revision: productUnits.currentRuleRevision,
    })
    .from(productUnits)
    .where(and(eq(productUnits.tenantId, tenantId), where))
    .orderBy(asc(productUnits.unitId))
    .limit(limit)
    .pipe(
      Effect.map((rows): readonly CatalogStaffRecordRow[] =>
        rows.map(({ code, id, lifecycleState, name, revision }) => ({
          id,
          record: { code, lifecycleState, name, revision },
        })),
      ),
    );

const attributeDefinitionRows = (
  transaction: ScopedTransaction,
  tenantId: string,
  where: SQL | undefined,
  limit: number,
) =>
  transaction
    .select({
      id: attributeDefinitions.attributeDefinitionId,
      meaning: attributeDefinitions.meaning,
      name: attributeDefinitions.name,
      revision: attributeDefinitions.currentRevision,
    })
    .from(attributeDefinitions)
    .where(and(eq(attributeDefinitions.tenantId, tenantId), where))
    .orderBy(asc(attributeDefinitions.attributeDefinitionId))
    .limit(limit)
    .pipe(
      Effect.map((rows): readonly CatalogStaffRecordRow[] =>
        rows.map(({ id, meaning, name, revision }) => ({ id, record: { meaning, name, revision } })),
      ),
    );

const controlledAttributeValueRows = (
  transaction: ScopedTransaction,
  tenantId: string,
  where: SQL | undefined,
  limit: number,
) =>
  transaction
    .select({
      id: controlledAttributeValues.controlledAttributeValueId,
      lifecycleState: controlledAttributeValues.lifecycleState,
      meaning: controlledAttributeValues.meaning,
      name: controlledAttributeValues.name,
      revision: controlledAttributeValues.currentRevision,
    })
    .from(controlledAttributeValues)
    .where(and(eq(controlledAttributeValues.tenantId, tenantId), where))
    .orderBy(asc(controlledAttributeValues.controlledAttributeValueId))
    .limit(limit)
    .pipe(
      Effect.map((rows): readonly CatalogStaffRecordRow[] =>
        rows.map(({ id, lifecycleState, meaning, name, revision }) => ({
          id,
          record: { lifecycleState, meaning, name, revision },
        })),
      ),
    );

const productTypeRows = (transaction: ScopedTransaction, tenantId: string, where: SQL | undefined, limit: number) =>
  transaction
    .select({ id: productTypes.productTypeId, name: productTypes.name, revision: productTypes.currentRevision })
    .from(productTypes)
    .where(and(eq(productTypes.tenantId, tenantId), where))
    .orderBy(asc(productTypes.productTypeId))
    .limit(limit)
    .pipe(
      Effect.map((rows): readonly CatalogStaffRecordRow[] =>
        rows.map(({ id, name, revision }) => ({ id, record: { name, revision } })),
      ),
    );

/** Brands: name and lifecycle; the one of an id, or a page after an id in id order. */
export const brandStaffRecords = {
  byId: (transaction: ScopedTransaction, tenantId: string, id: string) =>
    brandRows(transaction, tenantId, eq(brands.brandId, id), 1),
  page: (transaction: ScopedTransaction, tenantId: string, afterId: string | undefined, limit: number) =>
    brandRows(transaction, tenantId, afterId === undefined ? undefined : gt(brands.brandId, afterId), limit),
};

/** Product Units: label, code and lifecycle. */
export const productUnitStaffRecords = {
  byId: (transaction: ScopedTransaction, tenantId: string, id: string) =>
    productUnitRows(transaction, tenantId, eq(productUnits.unitId, id), 1),
  page: (transaction: ScopedTransaction, tenantId: string, afterId: string | undefined, limit: number) =>
    productUnitRows(transaction, tenantId, afterId === undefined ? undefined : gt(productUnits.unitId, afterId), limit),
};

/** Attribute Definitions: name and meaning. */
export const attributeDefinitionStaffRecords = {
  byId: (transaction: ScopedTransaction, tenantId: string, id: string) =>
    attributeDefinitionRows(transaction, tenantId, eq(attributeDefinitions.attributeDefinitionId, id), 1),
  page: (transaction: ScopedTransaction, tenantId: string, afterId: string | undefined, limit: number) =>
    attributeDefinitionRows(
      transaction,
      tenantId,
      afterId === undefined ? undefined : gt(attributeDefinitions.attributeDefinitionId, afterId),
      limit,
    ),
};

/** Controlled Attribute Values: name, meaning and lifecycle. */
export const controlledAttributeValueStaffRecords = {
  byId: (transaction: ScopedTransaction, tenantId: string, id: string) =>
    controlledAttributeValueRows(
      transaction,
      tenantId,
      eq(controlledAttributeValues.controlledAttributeValueId, id),
      1,
    ),
  page: (transaction: ScopedTransaction, tenantId: string, afterId: string | undefined, limit: number) =>
    controlledAttributeValueRows(
      transaction,
      tenantId,
      afterId === undefined ? undefined : gt(controlledAttributeValues.controlledAttributeValueId, afterId),
      limit,
    ),
};

/** Product Types: name. */
export const productTypeStaffRecords = {
  byId: (transaction: ScopedTransaction, tenantId: string, id: string) =>
    productTypeRows(transaction, tenantId, eq(productTypes.productTypeId, id), 1),
  page: (transaction: ScopedTransaction, tenantId: string, afterId: string | undefined, limit: number) =>
    productTypeRows(
      transaction,
      tenantId,
      afterId === undefined ? undefined : gt(productTypes.productTypeId, afterId),
      limit,
    ),
};

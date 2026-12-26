import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import {
  CATALOG_ITEM_CONDITION_MEANING,
  CatalogItemConditionSchema,
} from '@app/catalog-selection-contracts/catalog-publication-source';
import type { CatalogItemCondition } from '@app/catalog-selection-contracts/catalog-publication-source';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import type { VariantRef } from '@app/catalog-selection-contracts/resources/variant';
import { and, asc, eq, inArray, isNull, max, or } from 'drizzle-orm';
import { Effect, Option, Schema } from 'effect';
import { AttributeDefinitionRefSchema } from '../../shared/resources/attribute-definition.ts';
import { attributeDefinitions, attributeValueRevisions, attributeValueSets } from '../database/schema.ts';
import type { CatalogRows } from './catalog-rows.ts';
import { effectiveAttributeValueReadsForScope } from './effective-attribute-value-reads.ts';
import { CatalogPersistenceUnavailable } from './errors.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

/** More definitions of one meaning than this is not a statement anybody can rely on. */
const DEFINITION_LIMIT = 10;

const unavailable = (cause: unknown) => {
  const failure = new CatalogPersistenceUnavailable({
    code: 'catalog_persistence_unavailable',
    reason: 'Catalog persistence is temporarily unavailable',
  });
  Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  return failure;
};

/**
 * What the Catalog states for one Variant under one Attribute meaning: the Current text value of the Attribute
 * Definition whose meaning is exactly that, the Variant's own value before the Product's. The Catalog never derives it
 * from a description, a category or a name, and more than one statement is stated as ambiguous rather than chosen.
 */
export const readVariantTextByMeaning = Effect.fn('CatalogVariantText.read')(function* read(
  transaction: ScopedTransaction,
  scope: OperationalScope,
  subjects: readonly { readonly productRef: ProductRef; readonly variantRef: VariantRef }[],
  meaning: string,
  rows?: CatalogRows,
) {
  const { tenantId } = scope;
  const definitions = yield* transaction
    .select({ attributeDefinitionId: attributeDefinitions.attributeDefinitionId })
    .from(attributeDefinitions)
    .where(and(eq(attributeDefinitions.tenantId, tenantId), eq(attributeDefinitions.meaning, meaning)))
    .orderBy(asc(attributeDefinitions.attributeDefinitionId))
    .limit(DEFINITION_LIMIT + 1)
    .pipe(Effect.mapError(unavailable));
  if (definitions.length > DEFINITION_LIMIT || definitions.length === 0) {
    return subjects.map(() =>
      definitions.length === 0 ? { status: 'NOT_STATED' as const } : { status: 'AMBIGUOUS' as const },
    );
  }
  // An override added or removed changes when the statement began. Include removals and damaged heads, too.
  const recorded = yield* transaction
    .select({
      attributeDefinitionId: attributeValueSets.attributeDefinitionId,
      currentState: attributeValueSets.currentState,
      productId: attributeValueSets.productId,
      recordedAt: max(attributeValueRevisions.recordedAt),
      variantId: attributeValueSets.variantId,
    })
    .from(attributeValueSets)
    .leftJoin(
      attributeValueRevisions,
      and(
        eq(attributeValueRevisions.tenantId, attributeValueSets.tenantId),
        eq(attributeValueRevisions.attributeValueSetId, attributeValueSets.attributeValueSetId),
      ),
    )
    .where(
      and(
        eq(attributeValueSets.tenantId, tenantId),
        inArray(
          attributeValueSets.attributeDefinitionId,
          definitions.map(({ attributeDefinitionId }) => attributeDefinitionId),
        ),
        inArray(
          attributeValueSets.productId,
          subjects.map(({ productRef }) => productRef.resourceId),
        ),
        or(
          isNull(attributeValueSets.variantId),
          inArray(
            attributeValueSets.variantId,
            subjects.map(({ variantRef }) => variantRef.resourceId),
          ),
        ),
      ),
    )
    .groupBy(
      attributeValueSets.attributeDefinitionId,
      attributeValueSets.currentState,
      attributeValueSets.productId,
      attributeValueSets.variantId,
    )
    .pipe(Effect.mapError(unavailable));
  if (recorded.length === 0) {
    return subjects.map(() => ({ status: 'NOT_STATED' as const }));
  }
  const values = yield* effectiveAttributeValueReadsForScope(transaction, scope, rows);
  return yield* Effect.forEach(
    subjects,
    Effect.fnUntraced(function* resolveSubject({ productRef, variantRef }) {
      const records = recorded.filter(
        ({ productId, variantId }) =>
          productId === productRef.resourceId && (variantId === null || variantId === variantRef.resourceId),
      );
      const resolved = yield* Effect.forEach(
        definitions.filter(({ attributeDefinitionId }) =>
          records.some((entry) => entry.attributeDefinitionId === attributeDefinitionId),
        ),
        Effect.fnUntraced(function* resolveDefinition({ attributeDefinitionId }) {
          const attributeDefinitionRef = yield* Schema.decodeUnknownEffect(AttributeDefinitionRefSchema)({
            moduleId: 'commerce.catalog',
            resourceId: attributeDefinitionId,
            resourceType: 'commerce.catalog.attribute-definition',
            tenantId,
          });
          const result = yield* values.resolveVariant({ attributeDefinitionRef, productRef, variantRef });
          return { attributeDefinitionId, result };
        }),
        { concurrency: 1 },
      );
      if (resolved.some(({ result }) => result.status === 'INVALID_VALUE' || result.status === 'STALE_BASIS')) {
        return { status: 'INDETERMINATE' as const };
      }
      // A definition that cannot be resolved for this Variant says nothing about it only while neither the Product nor the
      // Variant holds a value for it: a value recorded for the Product alone, or a damaged one, is not "nothing stated".
      const unresolved = new Set(
        resolved.flatMap(({ attributeDefinitionId, result }) =>
          result.status === 'INVALID_AUTHORITY' ? [attributeDefinitionId] : [],
        ),
      );
      if (
        records.some(
          ({ attributeDefinitionId, currentState }) => currentState === 'SET' && unresolved.has(attributeDefinitionId),
        )
      ) {
        return { status: 'INDETERMINATE' as const };
      }
      const stated = resolved.flatMap(({ attributeDefinitionId, result }) =>
        result.status === 'CURRENT' && result.values.length > 0 ? [{ attributeDefinitionId, result }] : [],
      );
      const [only, ...others] = stated;
      if (only === undefined) {
        return { status: 'NOT_STATED' as const };
      }
      const [value, ...more] = only.result.values;
      const { source } = only.result;
      if (others.length > 0 || more.length > 0) {
        return { status: 'AMBIGUOUS' as const };
      }
      let recordedAt: Date | null = null;
      for (const entry of records) {
        if (
          entry.attributeDefinitionId === only.attributeDefinitionId &&
          entry.recordedAt !== null &&
          (recordedAt === null || entry.recordedAt > recordedAt)
        ) {
          ({ recordedAt } = entry);
        }
      }
      return value?.kind !== 'TEXT' || source === undefined
        ? { status: 'INDETERMINATE' as const }
        : {
            attributeDefinitionId: only.attributeDefinitionId,
            recordedAt,
            source,
            status: 'STATED' as const,
            text: value.text,
          };
    }),
    { concurrency: 1 },
  );
});

/** The Variant's `ITEM_CONDITION` Attribute; a statement that cannot be read as one condition is never left out. */
export const readVariantItemCondition = Effect.fn('CatalogVariantText.itemCondition')(function* readCondition(
  transaction: ScopedTransaction,
  scope: OperationalScope,
  subject: { readonly productRef: ProductRef; readonly variantRef: VariantRef },
) {
  const [stated] = yield* readVariantTextByMeaning(transaction, scope, [subject], CATALOG_ITEM_CONDITION_MEANING);
  if (stated?.status === 'NOT_STATED') {
    return {};
  }
  const condition =
    stated?.status === 'STATED'
      ? Schema.decodeUnknownOption(CatalogItemConditionSchema)(stated.text)
      : Option.none<CatalogItemCondition>();
  return { condition: Option.getOrElse(condition, () => 'UNDETERMINED' as const) };
});

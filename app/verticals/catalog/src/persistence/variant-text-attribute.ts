import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import {
  CATALOG_ITEM_CONDITION_MEANING,
  CatalogItemConditionSchema,
} from '@app/catalog-selection-contracts/catalog-publication-source';
import type { CatalogItemCondition } from '@app/catalog-selection-contracts/catalog-publication-source';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import type { VariantRef } from '@app/catalog-selection-contracts/resources/variant';
import { and, asc, eq, inArray, isNull, or } from 'drizzle-orm';
import { Effect, Option, Schema } from 'effect';
import { AttributeDefinitionRefSchema } from '../../shared/resources/attribute-definition.ts';
import { attributeDefinitions, attributeValueSets } from '../database/schema.ts';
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
  { productRef, variantRef }: { readonly productRef: ProductRef; readonly variantRef: VariantRef },
  meaning: string,
) {
  const { tenantId } = scope;
  const definitions = yield* transaction
    .select({ attributeDefinitionId: attributeDefinitions.attributeDefinitionId })
    .from(attributeDefinitions)
    .where(and(eq(attributeDefinitions.tenantId, tenantId), eq(attributeDefinitions.meaning, meaning)))
    .orderBy(asc(attributeDefinitions.attributeDefinitionId))
    .limit(DEFINITION_LIMIT + 1)
    .pipe(Effect.mapError(unavailable));
  if (definitions.length > DEFINITION_LIMIT) {
    return { status: 'AMBIGUOUS' as const };
  }
  if (definitions.length === 0) {
    return { status: 'NOT_STATED' as const };
  }
  const values = yield* effectiveAttributeValueReadsForScope(transaction, scope);
  const resolved = yield* Effect.forEach(
    definitions,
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
  const unresolved = resolved.flatMap(({ attributeDefinitionId, result }) =>
    result.status === 'INVALID_AUTHORITY' ? [attributeDefinitionId] : [],
  );
  if (unresolved.length > 0) {
    const recorded = yield* transaction
      .select({ attributeValueSetId: attributeValueSets.attributeValueSetId })
      .from(attributeValueSets)
      .where(
        and(
          eq(attributeValueSets.tenantId, tenantId),
          inArray(attributeValueSets.attributeDefinitionId, unresolved),
          eq(attributeValueSets.productId, productRef.resourceId),
          or(isNull(attributeValueSets.variantId), eq(attributeValueSets.variantId, variantRef.resourceId)),
          eq(attributeValueSets.currentState, 'SET'),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    if (recorded.length > 0) {
      return { status: 'INDETERMINATE' as const };
    }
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
  return value?.kind !== 'TEXT' || source === undefined
    ? { status: 'INDETERMINATE' as const }
    : { attributeDefinitionId: only.attributeDefinitionId, source, status: 'STATED' as const, text: value.text };
});

/** The Variant's `ITEM_CONDITION` Attribute; a statement that cannot be read as one condition is never left out. */
export const readVariantItemCondition = Effect.fn('CatalogVariantText.itemCondition')(function* readCondition(
  transaction: ScopedTransaction,
  scope: OperationalScope,
  subject: { readonly productRef: ProductRef; readonly variantRef: VariantRef },
) {
  const stated = yield* readVariantTextByMeaning(transaction, scope, subject, CATALOG_ITEM_CONDITION_MEANING);
  if (stated.status === 'NOT_STATED') {
    return {};
  }
  const condition =
    stated.status === 'STATED'
      ? Schema.decodeUnknownOption(CatalogItemConditionSchema)(stated.text)
      : Option.none<CatalogItemCondition>();
  return { condition: Option.getOrElse(condition, () => 'UNDETERMINED' as const) };
});

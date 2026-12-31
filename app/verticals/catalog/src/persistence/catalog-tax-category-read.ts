import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { trustedNowAtEarliest } from '@app/core-runtime';
import type {
  CatalogTaxCategoryRequest,
  CatalogTaxCategoryQuestion,
  CatalogTaxCategoryAnswer,
} from '@app/catalog-selection-contracts/catalog-tax-category';
import { CATALOG_TAX_CATEGORY_MEANING } from '@app/catalog-selection-contracts/catalog-tax-category';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { VariantRefSchema } from '@app/catalog-selection-contracts/resources/variant';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';

import {
  packageContentRevisions,
  packageDefinitions,
  packageOptionTaxCategoryRevisions,
  productSupplementaryFactRevisions,
  productSupplementaryFacts,
  productVariants,
} from '../database/schema.ts';
import { resolveEffectiveRevision } from './package-persistence.ts';
import { loadCatalogSelectionRows } from './catalog-selection-rows-load.ts';
import { readVariantTextByMeaning } from './variant-text-attribute.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

const catalogRef = (tenantId: string, resourceId: string, resourceType: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});

interface Statement {
  readonly category: string;
  readonly factRef: string;
  readonly recordedAt: Date | null;
  readonly revision: number;
}
const stated = (
  question: CatalogTaxCategoryQuestion,
  { category, factRef, recordedAt, revision }: Statement,
  observedAt: string,
): CatalogTaxCategoryAnswer => {
  const answer = {
    ...question,
    category,
    factRef,
    factRevisionRef: `${factRef}@${revision}`,
    observedAt,
    outcome: 'STATED' as const,
  };
  return recordedAt === null ? answer : { ...answer, statedSince: recordedAt.toISOString() };
};
const absent = { outcome: 'NOT_STATED' } as const;

/** A pack has its own statement, for the current content only. Any restatement restarts the period. */
const packStatements = Effect.fnUntraced(function* packStatements(
  transaction: ScopedTransaction,
  tenantId: string,
  ids: string[],
  now: Date,
) {
  const definitions = yield* transaction
    .select({
      packageDefinitionId: packageDefinitions.packageDefinitionId,
      productId: packageDefinitions.productId,
      variantId: packageDefinitions.variantId,
    })
    .from(packageDefinitions)
    .where(and(eq(packageDefinitions.tenantId, tenantId), inArray(packageDefinitions.packageDefinitionId, ids)));
  const known = definitions.map(({ packageDefinitionId }) => packageDefinitionId);
  const contents = yield* transaction
    .select({
      effectiveAt: packageContentRevisions.effectiveAt,
      packageDefinitionId: packageContentRevisions.packageDefinitionId,
      revision: packageContentRevisions.revision,
    })
    .from(packageContentRevisions)
    .where(
      and(eq(packageContentRevisions.tenantId, tenantId), inArray(packageContentRevisions.packageDefinitionId, known)),
    );
  const history = yield* transaction
    .select({
      category: packageOptionTaxCategoryRevisions.category,
      contentRevision: packageOptionTaxCategoryRevisions.contentRevision,
      packageDefinitionId: packageOptionTaxCategoryRevisions.packageDefinitionId,
      recordedAt: packageOptionTaxCategoryRevisions.recordedAt,
      revision: packageOptionTaxCategoryRevisions.revision,
    })
    .from(packageOptionTaxCategoryRevisions)
    .where(
      and(
        eq(packageOptionTaxCategoryRevisions.tenantId, tenantId),
        inArray(packageOptionTaxCategoryRevisions.packageDefinitionId, [
          ...new Set(contents.map(({ packageDefinitionId }) => packageDefinitionId)),
        ]),
      ),
    )
    .orderBy(desc(packageOptionTaxCategoryRevisions.revision));
  return ({ packageDefinitionId, productId, variantId }: CatalogTaxCategoryQuestion): Statement | undefined => {
    if (
      !definitions.some(
        (row) =>
          row.productId === productId && row.variantId === variantId && row.packageDefinitionId === packageDefinitionId,
      )
    ) {
      return undefined;
    }
    const effective = resolveEffectiveRevision(
      contents.filter((row) => row.packageDefinitionId === packageDefinitionId),
      now,
    );
    if (!('revision' in effective)) {
      return undefined;
    }
    const records = history.filter((row) => row.packageDefinitionId === packageDefinitionId);
    const current = records.find((row) => row.contentRevision === effective.revision);
    if (current === undefined) {
      return undefined;
    }
    let { recordedAt } = current;
    for (const row of records) {
      if (row.recordedAt > recordedAt) {
        ({ recordedAt } = row);
      }
    }
    return {
      category: current.category,
      factRef: `commerce.catalog.package-option-tax-category:${packageDefinitionId}`,
      recordedAt,
      revision: current.revision,
    };
  };
});

/** A change to a different supplementary fact does not restart this category's continuous history. */
const sourceStatements = Effect.fnUntraced(function* sourceStatements(
  transaction: ScopedTransaction,
  tenantId: string,
  questions: readonly CatalogTaxCategoryQuestion[],
) {
  const variants = yield* transaction
    .select({
      category: productSupplementaryFacts.taxCategory,
      productId: productVariants.productId,
      variantId: productVariants.variantId,
    })
    .from(productVariants)
    .innerJoin(
      productSupplementaryFacts,
      and(
        eq(productVariants.tenantId, productSupplementaryFacts.tenantId),
        eq(productVariants.productId, productSupplementaryFacts.productId),
      ),
    )
    .where(
      and(
        eq(productVariants.tenantId, tenantId),
        inArray(
          productVariants.variantId,
          questions.map(({ variantId }) => variantId),
        ),
      ),
    );
  const ids = [...new Set(variants.flatMap(({ category, productId }) => (category === null ? [] : [productId])))];
  const history =
    ids.length === 0
      ? []
      : yield* transaction
          .select({
            category: productSupplementaryFactRevisions.taxCategory,
            productId: productSupplementaryFactRevisions.productId,
            recordedAt: productSupplementaryFactRevisions.recordedAt,
            revision: productSupplementaryFactRevisions.revision,
          })
          .from(productSupplementaryFactRevisions)
          .where(
            and(
              eq(productSupplementaryFactRevisions.tenantId, tenantId),
              inArray(productSupplementaryFactRevisions.productId, ids),
            ),
          )
          .orderBy(desc(productSupplementaryFactRevisions.revision));
  const statements = new Map<string, Statement>();
  const ended = new Set<string>();
  for (const row of history) {
    const category = variants.find(({ productId }) => productId === row.productId)?.category;
    if (ended.has(row.productId) || category === undefined || category === null || category !== row.category) {
      ended.add(row.productId);
      continue;
    }
    statements.set(row.productId, {
      category,
      factRef: `commerce.catalog.product-tax-category:${row.productId}`,
      recordedAt: row.recordedAt,
      revision: row.revision,
    });
  }
  return ({ productId, variantId }: CatalogTaxCategoryQuestion) =>
    variants.some((row) => row.variantId === variantId && row.productId === productId)
      ? statements.get(productId)
      : undefined;
});

/** The source speaks only for its own Variants. Remaining loose selections use their effective Attribute values. */
export const readCatalogTaxCategory = Effect.fn('CatalogTaxCategory.read')(function* read(
  transaction: ScopedTransaction,
  scope: OperationalScope,
  { items }: CatalogTaxCategoryRequest,
) {
  const { tenantId } = scope;
  const now = yield* trustedNowAtEarliest;
  const observedAt = DateTime.formatIso(now);
  const answers = new Map<CatalogTaxCategoryQuestion, CatalogTaxCategoryAnswer>();
  const packs = items.flatMap(({ packageDefinitionId }) =>
    packageDefinitionId === undefined ? [] : [packageDefinitionId],
  );
  if (packs.length > 0) {
    const find = yield* packStatements(transaction, tenantId, packs, DateTime.toDateUtc(now));
    for (const question of items) {
      if (question.packageDefinitionId !== undefined) {
        const statement = find(question);
        answers.set(question, statement === undefined ? absent : stated(question, statement, observedAt));
      }
    }
  }
  const loose = items.filter(({ packageDefinitionId }) => packageDefinitionId === undefined);
  if (loose.length > 0) {
    const find = yield* sourceStatements(transaction, tenantId, loose);
    for (const question of loose) {
      const statement = find(question);
      if (statement !== undefined) {
        answers.set(question, stated(question, statement, observedAt));
      }
    }
  }
  const remaining = loose.filter((question) => !answers.has(question));
  if (remaining.length > 0) {
    const subjects = yield* Schema.decodeUnknownEffect(
      Schema.Array(Schema.Struct({ productRef: ProductRefSchema, variantRef: VariantRefSchema })),
    )(
      remaining.map(({ productId, variantId }) => ({
        productRef: catalogRef(tenantId, productId, 'commerce.catalog.product'),
        variantRef: catalogRef(tenantId, variantId, 'commerce.catalog.variant'),
      })),
    );
    const rows = yield* loadCatalogSelectionRows(
      transaction,
      scope,
      subjects.map((selection) => ({ purpose: 'PRICING', selection })),
    );
    const values = yield* readVariantTextByMeaning(transaction, scope, subjects, CATALOG_TAX_CATEGORY_MEANING, rows);
    for (const [index, question] of remaining.entries()) {
      const value = values[index];
      if (value?.status !== 'STATED') {
        answers.set(question, { outcome: value?.status ?? 'INDETERMINATE' });
        continue;
      }
      const subjectId = value.source.level === 'VARIANT' ? question.variantId : question.productId;
      answers.set(
        question,
        stated(
          question,
          {
            category: value.text,
            factRef: `commerce.catalog.attribute-value:${value.attributeDefinitionId}:${subjectId}`,
            recordedAt: value.recordedAt,
            revision: value.source.revision,
          },
          observedAt,
        ),
      );
    }
  }
  return { items: items.map((question) => answers.get(question) ?? absent) };
});

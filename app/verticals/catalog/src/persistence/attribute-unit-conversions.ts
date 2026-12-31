import type { ReadServiceFactory } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import { and, asc, eq } from 'drizzle-orm';
import { DateTime, Effect } from 'effect';

import type { UnitConversion } from '../../shared/domain/attribute-values.ts';
import type {
  CurrentUnitRevision,
  ExactRatio,
  StandardSymbolConversion,
  UnitRevisionFacts,
} from '../../shared/domain/unit-conversion.ts';
import {
  consistentUnitIndex,
  currentUnitFromHistory,
  currentUnitIndex,
  standardSymbolRatio,
  unitConversionFactor,
} from '../../shared/domain/unit-conversion.ts';
import {
  attributeDefinitions,
  configurationUnitRevisions,
  discoveryUnitBindingRevisions,
  discoveryUnitBindings,
  standardSymbolConversions,
} from '../database/schema.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];
type UnitRevisionRow = typeof configurationUnitRevisions.$inferSelect;

/** The measured definition whose canonical symbol every stored value is written in. */
export interface MeasuredDefinitionUnits {
  readonly attributeDefinitionId: string;
  readonly canonicalUnit: string | null;
  readonly measuredQuantity: string | null;
}

const factsOf = (row: UnitRevisionRow): UnitRevisionFacts => {
  const { baseDenominator, baseNumerator, baseUnitId, baseUnitRevision, dimension, revision } = row;
  return baseUnitId === null || baseUnitRevision === null || baseNumerator === null || baseDenominator === null
    ? { dimension, revision }
    : {
        base: {
          denominator: baseDenominator,
          numerator: baseNumerator,
          revision: baseUnitRevision,
          unitId: baseUnitId,
        },
        dimension,
        revision,
      };
};

/** The revision in force at `at`: the latest that started, still active and not yet ended. */
export const currentUnitRevisionOf = (history: readonly UnitRevisionRow[], at: Date): CurrentUnitRevision | null => {
  const row = history.findLast(({ effectiveFrom }) => effectiveFrom <= at);
  if (row === undefined || row.lifecycleState !== 'ACTIVE' || (row.effectiveTo !== null && at >= row.effectiveTo)) {
    return null;
  }
  return currentUnitFromHistory(row.unitId, history.map(factsOf), row.revision);
};

/** Current revisions of every measurement Unit of the Tenant, read in the caller's transaction. */
export const readCurrentUnitRevisions = Effect.fn('Catalog.readCurrentUnitRevisions')(function* readCurrentUnits(
  transaction: ScopedTransaction,
  tenantId: string,
  at: Date,
) {
  const rows = yield* transaction
    .select()
    .from(configurationUnitRevisions)
    .where(eq(configurationUnitRevisions.tenantId, tenantId))
    .orderBy(asc(configurationUnitRevisions.unitId), asc(configurationUnitRevisions.revision));
  return currentUnitIndex(
    [...Map.groupBy(rows, ({ unitId }) => unitId).values()].flatMap((history) => {
      const current = currentUnitRevisionOf(history, at);
      return current === null ? [] : [current];
    }),
  );
});

/** Catalog's recorded standard symbol facts: a few reference rows that only a migration writes. */
const readStandardSymbolConversions = Effect.fn('Catalog.readStandardSymbolConversions')(function* read(
  transaction: ScopedTransaction,
) {
  const rows: readonly StandardSymbolConversion[] = yield* transaction.select().from(standardSymbolConversions);
  return rows;
});

/** Every BOUND symbol binding of the Tenant, on any attribute, with the quantity that attribute measures. */
const readBoundUnitSymbols = Effect.fn('Catalog.readBoundUnitSymbols')(function* read(
  transaction: ScopedTransaction,
  tenantId: string,
) {
  return yield* transaction
    .select({
      attributeDefinitionId: discoveryUnitBindings.attributeDefinitionId,
      quantity: attributeDefinitions.measuredQuantity,
      symbol: discoveryUnitBindings.unitSymbol,
      unitId: discoveryUnitBindingRevisions.unitId,
      unitRevision: discoveryUnitBindingRevisions.unitRevision,
    })
    .from(discoveryUnitBindings)
    .innerJoin(
      discoveryUnitBindingRevisions,
      and(
        eq(discoveryUnitBindingRevisions.tenantId, discoveryUnitBindings.tenantId),
        eq(discoveryUnitBindingRevisions.bindingId, discoveryUnitBindings.bindingId),
        eq(discoveryUnitBindingRevisions.revision, discoveryUnitBindings.currentRevision),
      ),
    )
    .innerJoin(
      attributeDefinitions,
      and(
        eq(attributeDefinitions.tenantId, discoveryUnitBindings.tenantId),
        eq(attributeDefinitions.attributeDefinitionId, discoveryUnitBindings.attributeDefinitionId),
      ),
    )
    .where(and(eq(discoveryUnitBindings.tenantId, tenantId), eq(discoveryUnitBindingRevisions.state, 'BOUND')));
});

const conversionOf = (
  factor: ExactRatio,
  from: string,
  definition: { readonly canonicalUnit: string; readonly measuredQuantity: string },
): UnitConversion => ({
  denominator: factor.denominator.toString(),
  from,
  numerator: factor.numerator.toString(),
  quantity: definition.measuredQuantity,
  to: definition.canonicalUnit,
});

/**
 * Exact conversions from each stored symbol to the definition's canonical symbol. Catalog's recorded
 * standard fact for the pair decides first, whatever the bindings are. Otherwise the attribute's
 * BOUND bindings must name two Units of the Tenant's consistent Unit index whose recorded base
 * chains meet, the canonical one measuring the quantity. Anything else converts nothing.
 */
export const readAttributeUnitConversions = Effect.fn('Catalog.readAttributeUnitConversions')(function* read(
  transaction: ScopedTransaction,
  tenantId: string,
  definition: MeasuredDefinitionUnits,
  symbols: readonly string[],
) {
  const { attributeDefinitionId, canonicalUnit, measuredQuantity } = definition;
  const foreign = [...new Set(symbols)].filter((symbol) => symbol !== canonicalUnit);
  if (canonicalUnit === null || measuredQuantity === null || foreign.length === 0) {
    return [];
  }
  const measured = { canonicalUnit, measuredQuantity };
  const standard = yield* readStandardSymbolConversions(transaction);
  const standardFactors = foreign.flatMap((symbol) => {
    const factor = standardSymbolRatio(standard, measuredQuantity, symbol, canonicalUnit);
    return factor === null ? [] : [{ factor, symbol }];
  });
  const covered = new Set(standardFactors.map(({ symbol }) => symbol));
  const fromStandard = standardFactors.map(({ factor, symbol }) => conversionOf(factor, symbol, measured));
  const uncovered = foreign.filter((symbol) => !covered.has(symbol));
  if (uncovered.length === 0) {
    return fromStandard;
  }
  const bound = yield* readBoundUnitSymbols(transaction, tenantId);
  const own = new Map(
    bound.flatMap(({ attributeDefinitionId: definitionId, symbol, unitId, unitRevision }) =>
      definitionId === attributeDefinitionId ? [[symbol, { revision: unitRevision, unitId }] as const] : [],
    ),
  );
  const target = own.get(canonicalUnit);
  if (target === undefined || !uncovered.some((symbol) => own.has(symbol))) {
    return fromStandard;
  }
  const current = yield* readCurrentUnitRevisions(transaction, tenantId, DateTime.toDateUtc(yield* trustedNow));
  const units = consistentUnitIndex(current, bound, standard);
  if (units.get(target.unitId)?.dimension !== measuredQuantity) {
    return fromStandard;
  }
  return [
    ...fromStandard,
    ...uncovered.flatMap((symbol): UnitConversion[] => {
      const source = own.get(symbol);
      const factor = source === undefined ? null : unitConversionFactor(units, source, target);
      return factor === null ? [] : [conversionOf(factor, symbol, measured)];
    }),
  ];
});

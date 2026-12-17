import type { ReadServiceFactory } from '@app/core-runtime';
import { and, asc, eq } from 'drizzle-orm';
import { DateTime, Effect } from 'effect';

import type { UnitConversion } from '../../shared/domain/attribute-values.ts';
import type { CurrentUnitRevision, UnitRevisionFacts } from '../../shared/domain/unit-conversion.ts';
import { currentUnitFromHistory, currentUnitIndex, unitConversionFactor } from '../../shared/domain/unit-conversion.ts';
import {
  configurationUnitRevisions,
  discoveryUnitBindingRevisions,
  discoveryUnitBindings,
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

/**
 * Exact conversions from each stored symbol to the definition's canonical symbol. A symbol counts
 * only through its BOUND Unit revision; a symbol without a binding, a Unit of another dimension or
 * a pair the merchant recorded no conversion path for converts nothing.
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
  const bindings = yield* transaction
    .select({
      state: discoveryUnitBindingRevisions.state,
      unitId: discoveryUnitBindingRevisions.unitId,
      unitRevision: discoveryUnitBindingRevisions.unitRevision,
      unitSymbol: discoveryUnitBindings.unitSymbol,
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
    .where(
      and(
        eq(discoveryUnitBindings.tenantId, tenantId),
        eq(discoveryUnitBindings.attributeDefinitionId, attributeDefinitionId),
      ),
    );
  const bound = new Map(
    bindings.flatMap(({ state, unitId, unitRevision, unitSymbol }) =>
      state === 'BOUND' ? [[unitSymbol, { revision: unitRevision, unitId }] as const] : [],
    ),
  );
  const target = bound.get(canonicalUnit);
  if (target === undefined) {
    return [];
  }
  const units = yield* readCurrentUnitRevisions(transaction, tenantId, DateTime.toDateUtc(yield* DateTime.now));
  if (units.get(target.unitId)?.dimension !== measuredQuantity) {
    return [];
  }
  return foreign.flatMap((symbol): UnitConversion[] => {
    const source = bound.get(symbol);
    const factor = source === undefined ? null : unitConversionFactor(units, source, target);
    return factor === null
      ? []
      : [
          {
            denominator: factor.denominator.toString(),
            from: symbol,
            numerator: factor.numerator.toString(),
            quantity: measuredQuantity,
            to: canonicalUnit,
          },
        ];
  });
});

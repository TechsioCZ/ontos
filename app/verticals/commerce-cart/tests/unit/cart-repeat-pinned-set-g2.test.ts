import { CatalogSelectionRevisionSchema } from '@app/catalog-selection-contracts';
import { RepeatHistoricalLineSchema, RepeatRecordRefSchema } from '@app/commerce-cart-contracts/domain/cart-repeat';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { resolveRepeatLine } from '../../src/services/cart-repeat-resolution.ts';
import type { HistoricalSelectionPort } from '../../src/services/cart-handoff-ports.ts';
import type { CartOwnerPortSet } from '../../src/services/cart-owner-ports.ts';
import { occurrenceId, packagedSetSelection, readyAnswer, tenantId, unitRef } from '../support/cart-owner-fixtures.ts';

/*
 * E29 #1948 B3: the same pinned-revision rule holds when a Repeat Order is resolved for today. A repeat line resolves
 * through the same Catalog preparation check as an addition, a restore and a transfer, so a Set whose pinned composition
 * Catalog no longer confirms is a reported skip and never a silent substitution by the newest composition.
 */
const decodeRevision = Schema.decodeUnknownSync(CatalogSelectionRevisionSchema);
const pinned = packagedSetSelection(1, 5);
const pinnedPackage = pinned.packageOption?.contentRevision;
const pinnedSet = pinned.setComposition;
if (pinnedPackage === undefined || pinnedSet === undefined) {
  throw new Error('fixture must pin a package and a Set composition');
}
const sourceOrderRef = Schema.decodeUnknownSync(RepeatRecordRefSchema)({
  moduleId: 'commerce.order',
  resourceId: '88888888-8888-4888-8888-888888888888',
  resourceType: 'commerce.order.order',
  tenantId,
});
const decodeLine = Schema.decodeUnknownSync(RepeatHistoricalLineSchema);
const line = decodeLine({
  historicalSelection: { variant: 'set' },
  requestedQuantity: { amount: '1', unitRef },
  sourceLineRef: 'line-1',
  status: 'REPEATABLE',
});
const historical: HistoricalSelectionPort = {
  resolve: () => Effect.succeed({ selection: pinned, status: 'EQUIVALENT' }),
};
const ownersAt = (compositionRevision: number | undefined): Pick<CartOwnerPortSet, 'catalog'> => ({
  catalog: {
    prepare: ({ amount, selection }) =>
      Effect.succeed(
        readyAnswer(
          selection,
          amount,
          amount,
          compositionRevision === undefined
            ? {}
            : {
                packageRevision: {
                  reference: decodeRevision(pinnedPackage),
                  setComposition: decodeRevision({ ...pinnedSet, revision: compositionRevision }),
                },
              },
        ),
      ),
  },
});
const resolveAt = (compositionRevision: number | undefined) =>
  resolveRepeatLine({
    historical,
    line,
    occurrenceId: occurrenceId(100),
    owners: ownersAt(compositionRevision),
    sourceOrderRef,
    tenantId,
  });

it.effect('repeats a Set only on the composition it was pinned to and skips it on any other or none (#1948)', () =>
  Effect.gen(function* repeatedSet() {
    const same = yield* resolveAt(5);
    expect(same).toMatchObject({ kind: 'OCCURRENCE', resultingAmount: '1' });
    expect(same.kind === 'OCCURRENCE' ? same.occurrence.selection : undefined).toEqual(pinned);
    for (const other of [6, 4, undefined]) {
      const skipped = yield* resolveAt(other);
      expect(skipped).toMatchObject({
        kind: 'FIXED',
        result: { outcome: 'SKIPPED', reason: 'CURRENT_RULE_UNAVAILABLE', sourceLineRef: 'line-1' },
      });
    }
  }),
);

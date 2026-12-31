import { Layer, Effect } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';
import type { HistoricalSelectionReference } from '@app/catalog-selection-contracts/catalog-historical-selection';
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import { makeRetiredSiblingFixture, retiredSiblingTestServices } from '../support/retired-sibling-receiver.fixture.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const referenceOf = (selection: CatalogSelection): HistoricalSelectionReference => {
  const base = {
    configurationKind: 'NONE',
    productId: selection.productRef.resourceId,
    variantId: selection.variantRef.resourceId,
    variantKind: 'ATOMIC',
  } as const;
  const { packageOption } = selection;
  return packageOption === undefined
    ? base
    : {
        ...base,
        packageContentRevision: String(packageOption.contentRevision.revision),
        packageContentSourceId: packageOption.contentRevision.resourceRef.resourceId,
        packageOptionId: packageOption.optionRef.resourceId,
      };
};

it.layer(Layer.merge(retiredSiblingTestServices, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'states whether a recorded Selection is still the Selection of something sellable, on the real Catalog rows',
    () =>
      Effect.gen(function* historicalSelectionNative() {
        const { alternate, nativeHistorical, packageSelection, retire, selected } = yield* makeRetiredSiblingFixture();
        // unchanged: the very Selection that was recorded is current
        expect(yield* nativeHistorical(referenceOf(selected))).toEqual({ selection: selected, status: 'CURRENT' });
        expect(yield* nativeHistorical(referenceOf(packageSelection))).toEqual({
          selection: packageSelection,
          status: 'CURRENT',
        });
        // another revision: never upgraded to the current one. The draft before the activation was never sellable
        const current = packageSelection.packageOption?.contentRevision.revision ?? 0;
        expect(current).toBeGreaterThan(1);
        const pinnedAt = (revision: number) =>
          nativeHistorical({ ...referenceOf(packageSelection), packageContentRevision: String(revision) });
        expect(yield* pinnedAt(current - 1)).toEqual({ reason: 'SELECTION_INVALID', status: 'NOT_CURRENT' });
        // a revision Catalog never recorded is no change: nothing proves what was selected
        expect(yield* pinnedAt(current + 1)).toEqual({ reason: 'CURRENT_NOT_PROVEN', status: 'UNVERIFIABLE' });
        // replaced Variant: the retired one is gone from sale, its sibling is still current, and no name or SKU links them
        yield* retire(selected);
        expect(yield* nativeHistorical(referenceOf(selected))).toMatchObject({ status: 'NOT_CURRENT' });
        expect(yield* nativeHistorical(referenceOf(alternate))).toEqual({ selection: alternate, status: 'CURRENT' });
        // identities this Tenant does not hold (a foreign Tenant's, or none) resolve to nothing current and name nothing
        const [foreignProduct, foreignVariant] = yield* Effect.all(
          [
            SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4()),
            SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4()),
          ],
          { concurrency: 1 },
        );
        const foreign = yield* nativeHistorical({
          configurationKind: 'NONE',
          productId: foreignProduct,
          variantId: foreignVariant,
          variantKind: 'ATOMIC',
        });
        expect(foreign.status).not.toBe('CURRENT');
        expect(JSON.stringify(foreign)).not.toContain(foreignProduct);
      }),
    180_000,
  );
});

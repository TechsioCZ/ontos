import { Layer, Effect, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { assert, expect, it } from 'effect-rstest';
import { GovernVariantAllowedValuesActionConflictProblemSchema } from '../../shared/apis/govern-variant-allowed-values-action.ts';
import {
  SelectionEvidenceForbiddenProblemSchema,
  SelectionEvidenceUnavailableProblemSchema,
} from '../../shared/apis/selection-evidence.ts';
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import {
  makeProductAxisAllowanceFixture,
  productAxisAllowanceTestServices,
} from '../support/product-axis-allowance-receiver.fixture.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
it.layer(Layer.merge(productAxisAllowanceTestServices, standInDatabaseClock), { excludeTestServices: true })(
  (suite) => {
    suite.effect(
      'reassesses Product-specific axis allowance restrictions through native Current and public PRICING',
      () =>
        Effect.gen(function* productAxisAllowanceNative() {
          const {
            alternate,
            deniedAccess,
            fixture,
            nativeRead,
            observeAllowance,
            observeHistory,
            otherProduct,
            produced,
            read,
            restrict,
            selected,
          } = yield* makeProductAxisAllowanceFixture();
          const history = yield* observeHistory();
          const before = yield* read();
          expect(before.evidence).toMatchObject({ status: 'VALID' });
          expect(otherProduct.attributeDefinitionRef).toEqual(produced.attributeDefinitionRef);
          assert('basis' in before.evidence);
          expect(before.evidence.basis.find(({ role }) => role === 'VARIANT_AXIS')).toMatchObject({
            axisAllowances: [
              {
                allowanceRevision: 1,
                attributeDefinition: {
                  resourceRef: produced.attributeDefinitionRef,
                  revision: produced.definitionRevision,
                },
              },
            ],
            source: { resourceRef: selected.productRef, revision: 1 },
          });
          expect((yield* read(alternate)).evidence).toMatchObject({ status: 'VALID' });
          expect(yield* restrict(['gloss'], 1)).toMatchObject({ allowanceRevision: 2, changed: true });
          expect((yield* nativeRead()).evidence).toMatchObject({ status: 'INVALID' });
          expect((yield* read()).evidence).toMatchObject({ status: 'INVALID' });
          const surviving = yield* read(alternate);
          expect(surviving.evidence).toMatchObject({ status: 'VALID' });
          assert('basis' in surviving.evidence);
          expect(surviving.evidence.basis.find(({ role }) => role === 'VARIANT_AXIS')?.axisAllowances).toMatchObject([
            { allowanceRevision: 2, attributeDefinition: { resourceRef: produced.attributeDefinitionRef } },
          ]);
          expect((yield* read(otherProduct.selected)).evidence).toMatchObject({ status: 'VALID' });
          expect(yield* observeHistory()).toEqual(history);
          // Actual writer CAS controls must not append another allowance snapshot.
          const stored = yield* observeAllowance();
          expect(stored.events.map((event) => event.allowanceRevision)).toEqual([1, 2]);
          expect(
            Schema.is(GovernVariantAllowedValuesActionConflictProblemSchema)(
              yield* restrict(['matte'], 1).pipe(Effect.flip),
            ),
          ).toBe(true);
          expect(
            Schema.is(GovernVariantAllowedValuesActionConflictProblemSchema)(
              yield* restrict(['matte'], 2, 0).pipe(Effect.flip),
            ),
          ).toBe(true);
          expect(yield* observeAllowance()).toEqual(stored);
          expect(yield* restrict([], 2)).toMatchObject({ allowanceRevision: 3, changed: true });
          expect((yield* read()).evidence).toMatchObject({ status: 'INVALID' });
          expect((yield* read(alternate)).evidence).toMatchObject({ status: 'INVALID' });
          expect((yield* read(otherProduct.selected)).evidence).toMatchObject({ status: 'VALID' });
          expect(yield* observeHistory()).toEqual(history);
          const emptied = yield* observeAllowance();
          expect(emptied.events[0]).toEqual(stored.events[0]);
          expect(emptied.values.filter((value) => value.allowanceRevision === 1)).toEqual(
            stored.values.filter((value) => value.allowanceRevision === 1),
          );
          const foreignTenantId = yield* nextId;
          const foreignSelection = yield* Schema.decodeUnknownEffect(CatalogSelectionSchema)({
            productRef: { ...selected.productRef, tenantId: foreignTenantId },
            variantRef: { ...selected.variantRef, tenantId: foreignTenantId },
          });
          expect(
            Schema.is(SelectionEvidenceUnavailableProblemSchema)(yield* read(foreignSelection).pipe(Effect.flip)),
          ).toBe(true);
          // v2: the one access gate decides this read (O62), so the principal with no assignment is named
          // on the fixture's own per-request owner seam (the removed SpiceDB context permission no longer
          // refuses anyone).
          deniedAccess.deny(fixture.denied.principalId, 'commerce.catalog.selection-evidence.read');
          const denied = yield* read(selected, fixture.denied).pipe(Effect.flip);
          expect(Schema.is(SelectionEvidenceForbiddenProblemSchema)(denied)).toBe(true);
        }),
    );
  },
);

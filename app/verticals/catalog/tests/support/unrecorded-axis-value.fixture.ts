/*
 * One more allowed value on the single Variant Axis of a Product made by `produceCatalogSelection`, written by
 * Catalog's own persistence. No Variant is recorded for it, so the Product then allows a combination it does not have.
 */
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { Effect, Match, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { variantAxisPersistenceForScope } from '../../src/persistence/variant-axis-persistence.ts';

class UnrecordedAxisValueFailure extends Schema.TaggedError<UnrecordedAxisValueFailure>()(
  'UnrecordedAxisValueFailure',
  {
    reason: Schema.String,
  },
) {}

const fail = (reason: string) => Effect.fail(new UnrecordedAxisValueFailure({ reason }));

export const allowUnrecordedAxisValue = Effect.fn('UnrecordedAxisValue.allow')(function* allow(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  input: { readonly principalId: string; readonly productId: string },
) {
  const productRef = yield* Schema.decodeUnknownEffect(ProductRefSchema)({
    moduleId: 'commerce.catalog',
    resourceId: input.productId,
    resourceType: 'commerce.catalog.product',
    tenantId: scope.tenantId,
  });
  const axes = variantAxisPersistenceForScope(transaction, scope);
  const current = yield* axes.readCurrent(productRef);
  const [axis] = current.axes;
  const [allowed] = yield* axes.readCurrentAllowedValues(productRef, current);
  if (axis === undefined || allowed === undefined || current.axes.length !== 1) {
    return yield* fail('The Product has no single Variant Axis with allowed values');
  }
  const governed = yield* axes.governAllowedValues({
    actionInvocationId: yield* SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4()),
    attributeDefinitionId: axis.attributeDefinitionId,
    definitionRevision: axis.definitionRevision,
    evidenceRefs: ['fixture:1252:observed-matte-sample'],
    expectedAllowanceRevision: allowed.allowanceRevision,
    expectedAxisRevision: current.axisRevision,
    principalId: input.principalId,
    productRef,
    reason: 'Allow a surface finish that no recorded Variant has',
    // The replacement snapshot of the fixture's two finishes and one more.
    values: [
      { kind: 'TEXT', text: 'matte' },
      { kind: 'TEXT', text: 'gloss' },
      { kind: 'TEXT', text: 'satin' },
    ],
  });
  return yield* Match.value(governed).pipe(
    Match.tag('governed', ({ changed }) =>
      changed ? Effect.succeed({ allowedValues: allowed.valueKeys.length + 1 }) : fail('Nothing was allowed'),
    ),
    Match.orElse(() => fail('Catalog did not accept the allowed value')),
  );
});

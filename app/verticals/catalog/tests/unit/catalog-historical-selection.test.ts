import { Effect, Option, Schema } from 'effect';
import { CatalogRevisionInstantSchema } from '@app/catalog-selection-contracts/catalog-resource-reference';
import type { CatalogSelectionCurrentFacts } from '../../shared/domain/catalog-selection-assessment.ts';
import { pinnedRevisionNotCurrentReason } from '../../shared/domain/catalog-selection-assessment.ts';
import { NodeCrypto } from '@effect/platform-node';
import { expect, it } from 'effect-rstest';
import type { HistoricalSelectionReference } from '@app/catalog-selection-contracts/catalog-historical-selection';
import {
  catalogHistoricalSelectionWith,
  selectionOfHistoricalReference,
} from '../../src/persistence/catalog-historical-selection.ts';
import { historicalSelectionEquivalenceRead } from '../../src/api/historical-selection-equivalence.read.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const ids = {
  option: '22222222-2222-4222-8222-222222222222',
  product: '33333333-3333-4333-8333-333333333333',
  set: '44444444-4444-4444-8444-444444444444',
  variant: '55555555-5555-4555-8555-555555555555',
};
const base: HistoricalSelectionReference = {
  configurationKind: 'NONE',
  productId: ids.product,
  variantId: ids.variant,
  variantKind: 'ATOMIC',
};

it('names the exact Selection a reference records, in the trusted Tenant only', () => {
  const selection = selectionOfHistoricalReference(
    { ...base, packageContentRevision: '3', packageContentSourceId: ids.option, packageOptionId: ids.option },
    tenantId,
  );
  expect(Option.isSome(selection)).toBe(true);
  if (Option.isSome(selection)) {
    expect(selection.value.productRef.tenantId).toBe(tenantId);
    expect(selection.value.packageOption?.contentRevision.revision).toBe(3);
  }
});

const none = (reference: HistoricalSelectionReference) =>
  Option.isNone(selectionOfHistoricalReference(reference, tenantId));

it('never guesses a Selection it cannot name exactly', () => {
  expect(none({ ...base, configurationKind: 'CONFIGURED', configurationRevision: '1', configurationValue: '{}' })).toBe(
    true,
  );
  // package option and content are different resources, or the package is half stated
  expect(
    none({ ...base, packageContentRevision: '1', packageContentSourceId: ids.set, packageOptionId: ids.option }),
  ).toBe(true);
  expect(none({ ...base, packageOptionId: ids.option })).toBe(true);
  expect(none({ ...base, setCompositionRevision: '2' })).toBe(true);
  // an identity that is not a Catalog identity of this Tenant
  expect(none({ ...base, productId: 'a name or a SKU' })).toBe(true);
});

const facts = (status: 'INDETERMINATE' | 'INVALID'): CatalogSelectionCurrentFacts => ({
  assessedAt: Schema.decodeSync(CatalogRevisionInstantSchema)('2026-12-23T10:00:00.000Z'),
  basis: [],
  purpose: 'CART_VALIDATION',
  reason: 'because',
  selection: Option.getOrThrow(selectionOfHistoricalReference(base, tenantId)),
  source: 'CATALOG_OWNER_CURRENT_READ',
  status,
});

const superseded: CatalogSelectionCurrentFacts = {
  ...facts('INVALID'),
  reason: pinnedRevisionNotCurrentReason('PACKAGE_CONTENT'),
  status: 'INVALID',
};

const resolveWith = (current: CatalogSelectionCurrentFacts, reference: HistoricalSelectionReference) =>
  catalogHistoricalSelectionWith({ readCurrent: () => Effect.succeed(current) }, tenantId).resolve(reference);

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('says not representable for a configured record, without asking the Current basis', () =>
    Effect.gen(function* configured() {
      const answer = yield* resolveWith(facts('INVALID'), { ...base, configurationKind: 'CONFIGURED' });
      expect(answer).toEqual({ reason: 'SELECTION_NOT_REPRESENTABLE', status: 'UNVERIFIABLE' });
    }),
  );

  suite.effect('tells an invalid Selection from one Catalog cannot prove', () =>
    Effect.gen(function* classes() {
      expect(yield* resolveWith(facts('INVALID'), base)).toEqual({
        reason: 'SELECTION_INVALID',
        status: 'NOT_CURRENT',
      });
      // a package content its owner has since replaced is a change, not a Selection that never held
      expect(yield* resolveWith(superseded, base)).toEqual({
        reason: 'PINNED_REVISION_CHANGED',
        status: 'NOT_CURRENT',
      });
      expect(yield* resolveWith(facts('INDETERMINATE'), base)).toEqual({
        reason: 'CURRENT_NOT_PROVEN',
        status: 'UNVERIFIABLE',
      });
    }),
  );

  it('is admitted to the Cart alone, as the storefront workload of the request, and for no buyer in particular', () => {
    const { descriptor } = historicalSelectionEquivalenceRead;
    expect(descriptor.accessActor).toMatchObject({
      callers: ['commerce-cart'],
      subject: 'identity',
      subjectWorkloads: ['commerce.storefront-client'],
    });
    expect(descriptor.legalEntityScope).toBe('required');
  });
});

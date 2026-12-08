import { OntosStaffSearchRegistrationSchema } from '@app/core-runtime/modules/manifest';
import { admitCoreSearchStaffUnit } from '@app/core-runtime/search/foundation/contracts';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { customerGroupStaffIndexUnit } from '../../src/search/customer-group.staff-index.ts';
import { commerceCustomerContextManifest } from '../../vertical.manifest.ts';

/*
 * How Commerce Customer Context takes part in OntOS Search, read from its module manifest. Only a
 * unit whose complete staff visibility Core Access evaluates is indexed; a unit whose visibility
 * depends on the owner's own access facts (Counterparty and Retail Portal grants of the record) is
 * served only by the owner's governed exact lookup, with the reason.
 */

const OWNER_FACTS_REASON = 'Core Access does not evaluate the visibility dimension owner-access-facts';
/** The staff search registrations the module manifest publishes, as Core admits and indexes them. */
const registrations = Schema.decodeUnknownSync(
  Schema.Struct({ staffSearch: Schema.Array(OntosStaffSearchRegistrationSchema) }),
  { onExcessProperty: 'ignore' },
)(commerceCustomerContextManifest.publicSurface).staffSearch;
const adoptionOf = (resourceType: string) =>
  registrations
    .filter(({ unit }) => unit.resourceType === resourceType)
    .map(({ declaration }) => admitCoreSearchStaffUnit(declaration));

describe('Commerce Customer Context staff search registration', () => {
  it('registers every unit once, written by the module itself', () => {
    expect(registrations.map(({ unit }) => unit.resourceType).toSorted()).toStrictEqual([
      'commerce.customer-context.counterparty-purchasing-profile',
      'commerce.customer-context.customer-group',
      'commerce.customer-context.retail-customer-profile',
      'commerce.customer-context.saved-address',
    ]);
    expect(
      registrations.every(
        ({ unit }) =>
          unit.moduleId === commerceCustomerContextManifest.module.id &&
          unit.writerModuleKey === commerceCustomerContextManifest.module.id,
      ),
    ).toBe(true);
    // Every Customer Context staff read runs in one selling Legal Entity: every entry names its company.
    expect(new Set(registrations.map(({ declaration }) => declaration.legalEntityScope))).toStrictEqual(
      new Set(['required']),
    );
  });

  it('indexes Customer Groups through the generated writer of exactly that unit', () => {
    expect(adoptionOf(customerGroupStaffIndexUnit.resourceType)).toStrictEqual([{ kind: 'indexed' }]);
    expect(registrations.find(({ unit }) => unit.resourceType === customerGroupStaffIndexUnit.resourceType)).toEqual(
      expect.objectContaining({
        fields: {
          body: ['membership-criteria', 'purpose'],
          identifiers: ['business-code'],
          secondary: ['description'],
          title: 'name',
        },
        unit: customerGroupStaffIndexUnit,
      }),
    );
  });

  it('declares the profile and address units exact-lookup only with the reason Core cannot index them', () => {
    for (const resourceType of [
      'commerce.customer-context.counterparty-purchasing-profile',
      'commerce.customer-context.retail-customer-profile',
      'commerce.customer-context.saved-address',
    ]) {
      expect(adoptionOf(resourceType)).toStrictEqual([{ kind: 'exact-lookup-only', reason: OWNER_FACTS_REASON }]);
    }
  });
});

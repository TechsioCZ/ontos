import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import { admitCoreSearchStaffRegistration } from '@app/core-runtime/search/foundation/contracts';
import { describe, expect, it } from 'effect-rstest';
import { customerGroupHistoryRead } from '../../src/api/customer-group-history.read.ts';
import { commerceCustomerContextManifest } from '../../vertical.manifest.ts';

/*
 * How Commerce Customer Context takes part in OntOS Search, from the registrations exactly as the
 * deployment contract publishes them. No unit is indexed: a unit whose visibility depends on the
 * owner's own access facts (Counterparty and Retail Portal grants of the record) is served only by the
 * owner's governed exact lookup, and a Customer Group binds no governed LIST read (its history read
 * lists the memberships of one Group, never the Groups of a seller), each with the reason.
 */

const OWNER_FACTS_REASON = 'Core Access does not evaluate the visibility dimension owner-access-facts';
const CUSTOMER_GROUP = 'commerce.customer-context.customer-group';
const registrations = projectOntosStaffSearchRegistrations(commerceCustomerContextManifest) ?? [];
const adoptionOf = (resourceType: string) =>
  registrations
    .filter(({ unit }) => unit.resourceType === resourceType)
    .map((registration) => admitCoreSearchStaffRegistration(registration));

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

  it('keeps Customer Groups exact lookup only: no governed LIST read enumerates the Groups of a seller', () => {
    expect(adoptionOf(CUSTOMER_GROUP)).toStrictEqual([
      { kind: 'exact-lookup-only', reason: 'the unit binds no governed list read' },
    ]);
    expect(registrations.find(({ unit }) => unit.resourceType === CUSTOMER_GROUP)?.listRead).toBeUndefined();
    // The one Group read that lists anything lists the memberships of one Group the caller names.
    expect(customerGroupHistoryRead.descriptor.readKey).toBe('commerce.customer-context.api.customer-group-history');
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

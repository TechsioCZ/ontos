import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import { admitCoreSearchStaffRegistration } from '@app/core-runtime/search/foundation/contracts';
import { describe, expect, it } from 'effect-rstest';
import { customerGroupHistoryRead } from '../../src/api/customer-group-history.read.ts';
import { commerceCustomerContextManifest } from '../../vertical.manifest.ts';

/*
 * How Commerce Customer Context takes part in OntOS Search, from the registrations exactly as the
 * deployment contract publishes them. A Saved Address is indexed although its visibility depends on the
 * owner's own access facts (the Counterparty's or Retail Portal profile's grants): it is owner-checked,
 * so every Core candidate passes the module's batched staff visibility read, decided by the Saved
 * Address detail read's owner rule, before it is released. The profiles and the Customer Group are not
 * yet indexed, each with the reason.
 */

const OWNER_FACTS_REASON = 'Core Access does not evaluate the visibility dimension owner-access-facts';
const CUSTOMER_GROUP = 'commerce.customer-context.customer-group';
const SAVED_ADDRESS = 'commerce.customer-context.saved-address';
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

  it('indexes the Saved Address as owner-checked under its detail read and its batched visibility read', () => {
    expect(adoptionOf(SAVED_ADDRESS)).toStrictEqual([{ kind: 'indexed' }]);
    const savedAddress = registrations.find(({ unit }) => unit.resourceType === SAVED_ADDRESS);
    expect(savedAddress?.listRead?.readKey).toBe('commerce.customer-context.api.saved-address-detail');
    expect(savedAddress?.ownerVisibility).toStrictEqual({
      path: '/reads/staff-search-visibility',
      readKey: 'commerce.customer-context.api.staff-search-visibility',
    });
    // Both indexed texts are personal data: a caller denied the detail read's personal field group sees neither.
    expect(savedAddress?.listRead?.fieldGates.map(({ gates }) => gates)).toStrictEqual([
      ['commerce.customer-context.saved-address-detail.personal.read'],
      ['commerce.customer-context.saved-address-detail.personal.read'],
    ]);
  });

  it('keeps the profile units exact-lookup only until they bind a governed read', () => {
    for (const resourceType of [
      'commerce.customer-context.counterparty-purchasing-profile',
      'commerce.customer-context.retail-customer-profile',
    ]) {
      expect(adoptionOf(resourceType)).toStrictEqual([{ kind: 'exact-lookup-only', reason: OWNER_FACTS_REASON }]);
    }
  });
});

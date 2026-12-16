import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import { admitCoreSearchStaffRegistration } from '@app/core-runtime/search/foundation/contracts';
import { describe, expect, it } from 'effect-rstest';
import { commerceCustomerContextManifest } from '../../vertical.manifest.ts';

/*
 * How Commerce Customer Context takes part in OntOS Search, from the registrations exactly as the
 * deployment contract publishes them. A Saved Address is indexed although its visibility depends on the
 * owner's own access facts (the Counterparty's or Retail Portal profile's grants): it is owner-checked,
 * so every Core candidate passes the module's batched staff visibility read, decided by the Saved
 * Address detail read's owner rule, before it is released. A Customer Group is indexed under its detail
 * read, which Core decides in the group's Legal Entity. The profiles are not yet indexed, with the reason.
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

  it('indexes the Customer Group under its governed detail read, decided by Core in its Legal Entity', () => {
    expect(adoptionOf(CUSTOMER_GROUP)).toStrictEqual([{ kind: 'indexed' }]);
    const group = registrations.find(({ unit }) => unit.resourceType === CUSTOMER_GROUP);
    expect(group?.listRead?.readKey).toBe('commerce.customer-context.api.customer-group-detail');
    expect(group?.ownerVisibility).toBeUndefined();
  });

  it('indexes the Saved Address as owner-checked under its detail read and its published visibility function', () => {
    expect(adoptionOf(SAVED_ADDRESS)).toStrictEqual([{ kind: 'indexed' }]);
    const savedAddress = registrations.find(({ unit }) => unit.resourceType === SAVED_ADDRESS);
    expect(savedAddress?.listRead?.readKey).toBe('commerce.customer-context.api.saved-address-detail');
    expect(savedAddress?.ownerVisibility).toStrictEqual({
      sqlFunction: 'commerce_customer_context.staff_search_visible_saved_addresses',
    });
    // Both indexed texts are personal data: a caller denied the detail read's personal field group sees neither.
    const personal = 'commerce.customer-context.saved-address-detail.personal.read';
    expect(savedAddress?.listRead?.fieldGates).toStrictEqual([
      { field: 'address.label', gates: [personal] },
      { field: 'address.origin.postalAddress', gates: [personal] },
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

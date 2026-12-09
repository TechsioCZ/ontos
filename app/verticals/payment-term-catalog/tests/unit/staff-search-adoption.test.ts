import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import { admitCoreSearchStaffRegistration } from '@app/core-runtime/search/foundation/contracts';
import { describe, expect, it } from 'effect-rstest';

import { paymentTermCatalogRootResourceDescriptor } from '../../shared/resources/payment-term-catalog-root.ts';
import { paymentTermResourceDescriptor } from '../../shared/resources/payment-term.ts';
import { currentPaymentTermsRead } from '../../src/api/current-payment-terms.read.ts';
import { paymentTermCatalogManifest } from '../../vertical.manifest.ts';

/*
 * OntOS Search adoption of Payment Term Catalog (F-3, F-4, F-8), from the registrations exactly as the
 * deployment contract publishes them. Every Payment Term read is a detail read of one term by reference,
 * so no governed LIST read enumerates the Payment Terms of a legal entity: the Payment Term binds none and
 * is exact lookup only, and the catalog root has nothing to search.
 */

const registrations = projectOntosStaffSearchRegistrations(paymentTermCatalogManifest) ?? [];
const adoptionOf = (resourceType: string) =>
  registrations
    .filter(({ unit }) => unit.resourceType === resourceType)
    .map((registration) => admitCoreSearchStaffRegistration(registration));

describe('Payment Term Catalog OntOS Search adoption', () => {
  it('registers every resource type of the module once', () => {
    expect(registrations.map(({ unit }) => unit.resourceType).toSorted()).toStrictEqual(
      paymentTermCatalogManifest.publicSurface.resourceTypes.map(({ key }) => key).toSorted(),
    );
  });

  it('keeps the Payment Term exact lookup only, in the company scope of its exact read, with no LIST read', () => {
    const registration = registrations.find(({ unit }) => unit.resourceType === paymentTermResourceDescriptor.key);
    expect(registration?.declaration.legalEntityScope).toBe(currentPaymentTermsRead.descriptor.legalEntityScope);
    expect(currentPaymentTermsRead.descriptor.accessKind).toBe('detail');
    expect(registration?.listRead).toBeUndefined();
    expect(adoptionOf(paymentTermResourceDescriptor.key)).toStrictEqual([
      { kind: 'exact-lookup-only', reason: 'the unit binds no governed list read' },
    ]);
    expect(adoptionOf(paymentTermCatalogRootResourceDescriptor.key).map(({ kind }) => kind)).not.toContain('indexed');
  });
});

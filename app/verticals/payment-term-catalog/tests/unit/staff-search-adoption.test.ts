import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import { admitCoreSearchStaffRegistration } from '@app/core-runtime/search/foundation/contracts';
import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { paymentTermCatalogRootResourceDescriptor } from '../../shared/resources/payment-term-catalog-root.ts';
import { paymentTermResourceDescriptor } from '../../shared/resources/payment-term.ts';
import { listPaymentTermsRead } from '../../src/api/list-payment-terms.read.ts';
import { paymentTermStaffIndexEntry } from '../../src/services/payment-term-staff-index.service.ts';
import { paymentTermCatalogManifest } from '../../vertical.manifest.ts';

/*
 * OntOS Search adoption of Payment Term Catalog (F-3, F-4, F-8), from the registrations exactly as the
 * deployment contract publishes them. The Payment Term is indexed under the legal-entity scoped staff LIST
 * read `payment.term-catalog.payment-term.list`, and the catalog root has nothing to search.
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

  it('indexes the Payment Term under its legal-entity scoped staff LIST read', () => {
    const registration = registrations.find(({ unit }) => unit.resourceType === paymentTermResourceDescriptor.key);
    expect(listPaymentTermsRead.descriptor.accessKind).toBe('list');
    expect(registration?.declaration.legalEntityScope).toBe(listPaymentTermsRead.descriptor.legalEntityScope);
    expect(registration?.listRead?.accessDeclaration.key).toBe('payment.term-catalog.payment-term.list');
    expect(adoptionOf(paymentTermResourceDescriptor.key)).toStrictEqual([{ kind: 'indexed' }]);
    expect(adoptionOf(paymentTermCatalogRootResourceDescriptor.key).map(({ kind }) => kind)).not.toContain('indexed');
  });

  it('indexes what the Payment Term list shows, in the legal entity of the term', () => {
    const shown = { display: true, match: true };
    const paymentTermId = '6f9619ff-8b86-4011-b42d-00c04fc964ff';
    const legalEntityId = Schema.decodeSync(LegalEntityIdSchema)('7a9619ff-8b86-4011-b42d-00c04fc964ff');
    expect(
      paymentTermStaffIndexEntry({
        aliased: false,
        code: 'NET30',
        description: 'Splatnost 30 dní',
        legalEntityId,
        lifecycleState: 'ACTIVE',
        name: 'Třicet dní',
        paymentTermId,
        version: '3',
      }),
    ).toStrictEqual({
      fields: {
        code: [{ grants: shown, value: 'NET30' }],
        description: { grants: shown, value: 'Splatnost 30 dní' },
        name: { grants: shown, value: 'Třicet dní' },
      },
      legalEntityId,
      listAccess: { recordKey: paymentTermId },
      resourceId: paymentTermId,
      title: 'Třicet dní',
      version: '3',
    });
  });
});

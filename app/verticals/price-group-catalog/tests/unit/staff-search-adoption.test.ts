import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import { admitCoreSearchStaffRegistration } from '@app/core-runtime/search/foundation/contracts';
import { describe, expect, it } from 'effect-rstest';

import { listPriceGroupsRead } from '../../src/api/list-price-groups.read.ts';
import { priceGroupStaffIndexEntry } from '../../src/services/price-group-staff-index.service.ts';
import { priceGroupCatalogManifest } from '../../vertical.manifest.ts';

/*
 * OntOS Search adoption of Price Group Catalog (F-3, F-4, F-8), from the registrations exactly as the deployment
 * contract publishes them. The Price Group is a tenant record, indexed under the staff LIST read
 * `pricing.price-group-catalog.price-group.list`.
 */

const registrations = projectOntosStaffSearchRegistrations(priceGroupCatalogManifest) ?? [];

describe('Price Group Catalog OntOS Search adoption', () => {
  it('indexes the Price Group under its tenant-wide staff LIST read', () => {
    const registration = registrations.find(
      ({ unit }) => unit.resourceType === 'pricing.price-group-catalog.price-group',
    );
    expect(listPriceGroupsRead.descriptor.accessKind).toBe('list');
    expect(registration?.declaration.legalEntityScope).toBe(listPriceGroupsRead.descriptor.legalEntityScope);
    expect(registration?.listRead?.accessDeclaration.key).toBe('pricing.price-group-catalog.price-group.list');
    expect(registration === undefined ? undefined : admitCoreSearchStaffRegistration(registration)).toStrictEqual({
      kind: 'indexed',
    });
  });

  it('indexes what the Price Group list shows, versioned by its last catalog revision', () => {
    const shown = { display: true, match: true };
    const priceGroupId = '6f9619ff-8b86-4011-b42d-00c04fc964ff';
    expect(
      priceGroupStaffIndexEntry({
        businessCode: 'DEALER',
        classificationPurpose: 'Prodejci se smluvními cenami',
        description: 'Cenová skupina schválených prodejců',
        displayName: 'Prodejci',
        lifecycleState: 'ACTIVE',
        priceGroupId,
        version: '7',
      }),
    ).toStrictEqual({
      fields: {
        businessCode: [{ grants: shown, value: 'DEALER' }],
        classificationPurpose: { grants: shown, value: 'Prodejci se smluvními cenami' },
        description: { grants: shown, value: 'Cenová skupina schválených prodejců' },
        displayName: { grants: shown, value: 'Prodejci' },
      },
      listAccess: { recordKey: priceGroupId },
      resourceId: priceGroupId,
      title: 'Prodejci',
      version: '7',
    });
  });
});

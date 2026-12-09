import { CoreSearchStaffWritersLive } from '@app/core-runtime/search/structured/persistence-write';

import { provisionOntosSearchStaffCorpus } from '../../../../packages/core-runtime/src/search/foundation/staff-provisioning.ts';
import type { OntosSearchStaffProvisioningTransaction } from '../../../../packages/core-runtime/src/search/foundation/staff-provisioning.ts';
import { priceGroupStaffIndexUnit } from '../../src/search/price-group.staff-index.ts';
import { priceGroupCatalogManifest } from '../../vertical.manifest.ts';

/*
 * The OntOS Search staff corpus of a test Tenant whose Price Group Catalog a fixture seeds as
 * active without Core's activation path. Core provisions the corpus when the module is activated
 * for the Tenant (F-8); a fixture that writes the module state itself provisions it the same way, in
 * an administrative Core transaction, before any Price Group change writes its staff entry.
 */

/** The Core staff writers of the Price Group Catalog, as its host binds them. */
export const priceGroupStaffWritersLive = CoreSearchStaffWritersLive(priceGroupStaffIndexUnit.writerModuleKey);

/** Provisions the Tenant's staff corpus scope and the Price Group unit row, as module activation does. */
export const provisionPriceGroupStaffCorpus = (
  transaction: OntosSearchStaffProvisioningTransaction,
  tenantId: string,
) =>
  provisionOntosSearchStaffCorpus(transaction, {
    registrations: priceGroupCatalogManifest.publicSurface.staffSearch ?? [],
    tenantId,
  });

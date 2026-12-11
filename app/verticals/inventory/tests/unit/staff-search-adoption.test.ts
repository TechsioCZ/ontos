import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import { admitCoreSearchStaffRegistration } from '@app/core-runtime/search/foundation/contracts';
import { Option } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { inventoryReservationResourceDescriptor } from '../../shared/resources/inventory-reservation.ts';
import { inventorySourceConflictResourceDescriptor } from '../../shared/resources/inventory-source-conflict.ts';
import { stockLocationResourceDescriptor } from '../../shared/resources/stock-location.ts';
import { inventoryManifest } from '../../vertical.manifest.ts';

/*
 * OntOS Search adoption of Inventory (F-3, F-4, F-8), from the registrations exactly as the deployment
 * contract publishes them. Staff search covers every Inventory record a staff member may open: the
 * Reservation, the Stock Location and the Source Conflict are indexed under Inventory's governed staff
 * detail read of one record; the rest have nothing to search.
 */

const moduleId = inventoryManifest.module.id;
const registrations = projectOntosStaffSearchRegistrations(inventoryManifest) ?? [];
const registrationOf = (resourceType: string) =>
  Option.getOrThrow(Option.fromNullishOr(registrations.find(({ unit }) => unit.resourceType === resourceType)));

describe('Inventory OntOS Search adoption', () => {
  it('registers every resource type of the module, each owned and written by Inventory', () => {
    const declared = inventoryManifest.publicSurface.resourceTypes.map(({ key }) => key);
    expect(registrations.map(({ unit }) => unit.resourceType).toSorted()).toStrictEqual(declared.toSorted());
    expect(registrations.every(({ unit }) => unit.moduleId === moduleId && unit.writerModuleKey === moduleId)).toBe(
      true,
    );
  });

  it('indexes the Reservation, the Stock Location and the Source Conflict under their governed detail reads', () => {
    for (const descriptor of [
      inventoryReservationResourceDescriptor,
      inventorySourceConflictResourceDescriptor,
      stockLocationResourceDescriptor,
    ]) {
      expect(admitCoreSearchStaffRegistration(registrationOf(descriptor.key))).toStrictEqual({ kind: 'indexed' });
    }
    expect(registrationOf(stockLocationResourceDescriptor.key).listRead?.readKey).toBe(
      'commerce.inventory.api.stock-location-detail',
    );
    expect(registrationOf(inventorySourceConflictResourceDescriptor.key).listRead?.readKey).toBe(
      'commerce.inventory.api.inventory-source-conflict-detail',
    );
    const technical = registrations.filter(({ declaration }) => !declaration.searchable);
    expect(technical).toHaveLength(10);
    expect(technical.every((registration) => admitCoreSearchStaffRegistration(registration).kind !== 'indexed')).toBe(
      true,
    );
  });

  it('decides a Reservation in the selected company while its entries name no company', () => {
    const reservation = registrationOf(inventoryReservationResourceDescriptor.key);
    expect(reservation.declaration.legalEntityScope).toBe('forbidden');
    expect(reservation.declaration.dimensions).toContain('unrecorded-legal-entity');
    expect(reservation.listRead?.legalEntityScope).toBe('required');
    expect(reservation.listRead?.readKey).toBe('commerce.inventory.api.inventory-reservation-detail');
  });
});

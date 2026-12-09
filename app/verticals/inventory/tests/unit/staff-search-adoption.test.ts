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
 * contract publishes them. No unit binds a governed LIST read, so none is indexed: the Source Conflict
 * and the Reservation are exact lookup only, the Stock Location is blocked, the rest have nothing to
 * search; each keeps its reason.
 */

const moduleId = inventoryManifest.module.id;
const NOT_EVALUATED = 'Core Access does not evaluate the visibility dimension';
const registrations = projectOntosStaffSearchRegistrations(inventoryManifest) ?? [];
const adoptionOf = (resourceType: string) =>
  admitCoreSearchStaffRegistration(
    Option.getOrThrow(Option.fromNullishOr(registrations.find(({ unit }) => unit.resourceType === resourceType))),
  );

describe('Inventory OntOS Search adoption', () => {
  it('registers every resource type of the module, each owned and written by Inventory', () => {
    const declared = inventoryManifest.publicSurface.resourceTypes.map(({ key }) => key);
    expect(registrations.map(({ unit }) => unit.resourceType).toSorted()).toStrictEqual(declared.toSorted());
    expect(registrations.every(({ unit }) => unit.moduleId === moduleId && unit.writerModuleKey === moduleId)).toBe(
      true,
    );
    expect(registrations.map(({ listRead }) => listRead).filter((listRead) => listRead !== undefined)).toStrictEqual(
      [],
    );
  });

  it('keeps the Source Conflict and the Reservation to exact lookup and blocks the Stock Location, with reasons', () => {
    expect(adoptionOf(inventorySourceConflictResourceDescriptor.key)).toStrictEqual({
      kind: 'exact-lookup-only',
      reason: 'the unit binds no governed list read',
    });
    expect(adoptionOf(inventoryReservationResourceDescriptor.key)).toStrictEqual({
      kind: 'exact-lookup-only',
      reason: `${NOT_EVALUATED} unrecorded-legal-entity`,
    });
    expect(adoptionOf(stockLocationResourceDescriptor.key)).toStrictEqual({
      kind: 'blocked',
      reason: `${NOT_EVALUATED} no-staff-read`,
    });
    const technical = registrations.filter(({ declaration }) => !declaration.searchable);
    expect(technical).toHaveLength(10);
    expect(technical.every((registration) => admitCoreSearchStaffRegistration(registration).kind !== 'indexed')).toBe(
      true,
    );
  });
});

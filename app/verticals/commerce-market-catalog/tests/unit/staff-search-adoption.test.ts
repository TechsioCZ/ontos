import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import { admitCoreSearchStaffRegistration } from '@app/core-runtime/search/foundation/contracts';
import { describe, expect, it } from 'effect-rstest';

import { currentMarketCatalogRead } from '../../src/api/current-market-catalog.read.ts';
import { commerceMarketCatalogManifest } from '../../vertical.manifest.ts';

/*
 * OntOS Search adoption of Market Catalog (F-3, F-4, F-8), from the registrations exactly as the
 * deployment contract publishes them. Every Market read is a detail read in one company, so no governed
 * LIST read enumerates Markets: the Market binds none and is exact lookup only; nothing is indexed, so
 * no Market change asks for a staff writer.
 */

const MARKET = 'commerce.market-catalog.market';
const registrations = projectOntosStaffSearchRegistrations(commerceMarketCatalogManifest) ?? [];

describe('Market Catalog OntOS Search adoption', () => {
  it('registers every resource type of the module once and indexes none', () => {
    expect(registrations.map(({ unit }) => unit.resourceType).toSorted()).toStrictEqual(
      commerceMarketCatalogManifest.publicSurface.resourceTypes.map(({ key }) => key).toSorted(),
    );
    expect(registrations.map((registration) => admitCoreSearchStaffRegistration(registration).kind)).not.toContain(
      'indexed',
    );
  });

  it('keeps the Market exact lookup only: it binds no governed LIST read', () => {
    const market = registrations.find(({ unit }) => unit.resourceType === MARKET);
    expect(market?.declaration.legalEntityScope).toBe(currentMarketCatalogRead.descriptor.legalEntityScope);
    expect(currentMarketCatalogRead.descriptor.accessKind).toBe('detail');
    expect(market?.listRead).toBeUndefined();
    expect(market === undefined ? undefined : admitCoreSearchStaffRegistration(market)).toStrictEqual({
      kind: 'exact-lookup-only',
      reason: 'the unit binds no governed list read',
    });
  });
});

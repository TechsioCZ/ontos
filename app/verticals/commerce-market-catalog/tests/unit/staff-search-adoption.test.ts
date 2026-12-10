import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import { admitCoreSearchStaffRegistration } from '@app/core-runtime/search/foundation/contracts';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { ListedMarketIdSchema } from '../../shared/apis/list-markets.ts';
import { listMarketsRead } from '../../src/api/list-markets.read.ts';
import { marketStaffIndexEntry } from '../../src/services/market-staff-index.service.ts';
import { commerceMarketCatalogManifest } from '../../vertical.manifest.ts';

/*
 * OntOS Search adoption of Market Catalog (F-3, F-4, F-8), from the registrations exactly as the deployment contract
 * publishes them. The Market is indexed under the seller-scoped staff LIST read `commerce.market-catalog.market.list`;
 * the catalog root, definition revisions and storefront associations have nothing to search.
 */

const MARKET = 'commerce.market-catalog.market';
const registrations = projectOntosStaffSearchRegistrations(commerceMarketCatalogManifest) ?? [];

describe('Market Catalog OntOS Search adoption', () => {
  it('registers every resource type of the module once and indexes only the Market', () => {
    expect(registrations.map(({ unit }) => unit.resourceType).toSorted()).toStrictEqual(
      commerceMarketCatalogManifest.publicSurface.resourceTypes.map(({ key }) => key).toSorted(),
    );
    expect(
      registrations
        .filter((registration) => admitCoreSearchStaffRegistration(registration).kind === 'indexed')
        .map(({ unit }) => unit.resourceType),
    ).toStrictEqual([MARKET]);
  });

  it('indexes the Market under its seller-scoped staff LIST read', () => {
    const market = registrations.find(({ unit }) => unit.resourceType === MARKET);
    expect(listMarketsRead.descriptor.accessKind).toBe('list');
    expect(market?.declaration.legalEntityScope).toBe(listMarketsRead.descriptor.legalEntityScope);
    expect(market?.listRead?.accessDeclaration.key).toBe('commerce.market-catalog.market.list');
  });

  it('indexes what the Market list shows, in the selling legal entity', () => {
    const shown = { display: true, match: true };
    const marketId = Schema.decodeSync(ListedMarketIdSchema)('6f9619ff-8b86-4011-b42d-00c04fc964ff');
    const sellingLegalEntityId = Schema.decodeSync(LegalEntityIdSchema)('7a9619ff-8b86-4011-b42d-00c04fc964ff');
    expect(
      marketStaffIndexEntry({
        channels: ['B2C', 'B2B'],
        jurisdictions: ['CZ'],
        lifecycle: 'ACTIVE',
        marketCode: 'CZ_RETAIL',
        marketId,
        purpose: 'Český maloobchod',
        sellingLegalEntityId,
        supportedLocales: ['cs-CZ', 'en-GB'],
        version: '4',
      }),
    ).toStrictEqual({
      fields: {
        channels: { grants: shown, value: 'B2C B2B' },
        jurisdictions: { grants: shown, value: 'CZ' },
        marketCode: [{ grants: shown, value: 'CZ_RETAIL' }],
        purpose: { grants: shown, value: 'Český maloobchod' },
        supportedLocales: { grants: shown, value: 'cs-CZ en-GB' },
      },
      legalEntityId: sellingLegalEntityId,
      listAccess: { recordKey: marketId },
      resourceId: marketId,
      title: 'Český maloobchod',
      version: '4',
    });
  });
});

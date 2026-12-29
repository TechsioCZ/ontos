import { CoreSearchStaffWriter } from '@app/core-runtime/search/foundation/staff-writer';
import { upsertMarketStaffIndexEntry } from '../../src/search/market.staff-index.ts';
import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import {
  CoreSearchStaffEntryWriteSchema,
  admitCoreSearchStaffRegistration,
} from '@app/core-runtime/search/foundation/contracts';
import { Effect, Schema } from 'effect';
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

it.effect('keeps the full Market purpose searchable and projects its scheduled search expiry', () =>
  Effect.gen(function* longMarketPurpose() {
    const marketId = yield* Schema.decodeEffect(ListedMarketIdSchema)('6f9619ff-8b86-4011-b42d-00c04fc964ff');
    const sellingLegalEntityId = yield* Schema.decodeEffect(LegalEntityIdSchema)(
      '7a9619ff-8b86-4011-b42d-00c04fc964ff',
    );
    const purpose = `${'Market '.repeat(70)}needle`;
    const retirementEffectiveAtEpochMillis = Date.parse('2032-01-01T00:00:00Z');
    const entry = marketStaffIndexEntry({
      channels: ['B2C'],
      jurisdictions: ['CZ'],
      lifecycle: 'ACTIVE',
      marketCode: 'CZ_RETAIL',
      marketId,
      purpose,
      retirementEffectiveAtEpochMillis,
      sellingLegalEntityId,
      supportedLocales: ['cs-CZ'],
      version: '5',
    });
    yield* upsertMarketStaffIndexEntry(entry, {
      authContextRef: 'staff-search-market-test',
      authMethod: 'session',
      correlationId: 'staff-search-market-test',
      principalId: '20000000-0000-4000-8000-000000000001',
      tenantId: '10000000-0000-4000-8000-000000000001',
    }).pipe(
      Effect.provideService(CoreSearchStaffWriter, {
        alias: () => Effect.die('no staff alias is written here'),
        changeEpoch: () => Effect.die('Unexpected epoch change'),
        write: (input) =>
          Effect.sync(() => {
            expect(Schema.is(CoreSearchStaffEntryWriteSchema)(input)).toBe(true);
            if (input.kind !== 'upsert') {
              throw new Error('Expected upsert');
            }
            expect(input.title).toBe(`${'Market '.repeat(42).trimEnd()}…`);
            expect(input.structured.fields.find(({ role }) => role === 'title')?.text).toBe(purpose);
            expect(input.columns.expiresAtEpochMillis).toBe(retirementEffectiveAtEpochMillis);
            return { applied: true };
          }),
      }),
    );
  }),
);

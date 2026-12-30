import { expect, it } from 'effect-rstest';

import { partyRegistryManifest } from '../../vertical.manifest.ts';

const { navigation, pages } = partyRegistryManifest.publicSurface.shellContributions;

it('opens a Party on the Party identity page, the Party in its route', () => {
  const identity = pages.find(({ contributionKey }) => contributionKey === 'party.registry.page.party-identity');
  expect(identity?.routePath).toBe('/prodej/strany/:partyId');
  const party = partyRegistryManifest.publicSurface.resourceTypes.find(({ key }) => key === 'party.registry.party');
  expect(party?.recordPage).toEqual({
    page: 'party.registry.page.party-identity',
    parameter: { in: 'path', name: 'partyId' },
  });
});

it('keeps the Party identity page out of navigation, so no sidebar item is invented', () => {
  expect(navigation.map(({ pageKey }) => pageKey)).toEqual([
    'party.registry.page.contacts',
    'party.registry.page.customers',
    'party.registry.page.b2b-requests',
  ]);
  expect(navigation.some(({ pageKey }) => pageKey === 'party.registry.page.party-identity')).toBe(false);
});

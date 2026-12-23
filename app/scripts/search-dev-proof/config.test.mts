import { Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { isolationPeer, StorefrontClientFileSchema } from './config.mts';

/*
 * `--isolation-client` is the one option that names peer Storefront Clients: each check picks the peer of the scope it
 * needs, so one file list serves the settings isolation and the synonym lifecycle.
 */
const DEMO = '8ecba3b9-7ea2-4840-a58c-05a36dfac693';
const OTHER = '5d1f4f6a-0c55-4b8e-9a43-6f0f3b7b2c11';
const client = (n: number, sellingLegalEntityId: string, storefrontAppId: string) =>
  Schema.decodeUnknownSync(StorefrontClientFileSchema)({
    clientId: `4ace6e93-22c5-48ef-bae2-d57096f883d${n}`,
    marketId: '6062b373-37a2-4c50-a1fa-db60087590e6',
    secret: 'unused',
    sellingLegalEntityId,
    storefrontAppId,
    storefrontApplicationId: `14d14c1b-cd49-43c0-9c4a-c7f2558bd68${n}`,
  });
const run = client(0, DEMO, 'shop');
const config = (isolationClients: readonly (typeof run)[]) => ({
  demoTenant: { legalEntityId: DEMO, tenantId: 'demo' },
  isolationClients,
  otherTenant: { legalEntityId: OTHER, tenantId: 'other' },
});
const sameApp = client(1, DEMO, 'shop');
const sameApplication = { ...client(2, DEMO, 'outlet'), storefrontApplicationId: run.storefrontApplicationId };
const otherTenant = client(3, OTHER, 'foreign');
const outlet = client(4, DEMO, 'outlet');
const kiosk = client(5, DEMO, 'kiosk');

it('picks the first file of each scope from one repeated option', () => {
  const peers = config([run, sameApp, sameApplication, otherTenant, outlet, kiosk]);
  expect(isolationPeer(peers, run, 'storefront')).toStrictEqual(Option.some(outlet));
  expect(isolationPeer(peers, run, 'tenant')).toStrictEqual(Option.some(otherTenant));
});

it('finds no peer of a scope the files do not cover, nor the run storefront under another file', () => {
  expect(isolationPeer(config([otherTenant]), run, 'storefront')).toStrictEqual(Option.none());
  expect(isolationPeer(config([run, sameApp, sameApplication, outlet]), run, 'tenant')).toStrictEqual(Option.none());
  expect(isolationPeer(config([run, sameApp, sameApplication]), run, 'storefront')).toStrictEqual(Option.none());
});

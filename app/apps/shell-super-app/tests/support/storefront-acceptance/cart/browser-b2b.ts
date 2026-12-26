import { DateTime, Effect } from 'effect';

import { shellAuthenticationApiContract } from '../../../../shared/browser-api.ts';
import {
  commandScopeOf,
  productTarget,
  provisionLanguages,
  provisionedRevision,
  publishCommands,
  write,
} from '../addresses.ts';
import { DeploymentStartupFailure, startDeployments } from '../deployments.ts';
import type { ChildOutput, DeploymentEntry } from '../deployments.ts';
import { deploymentOf } from '../fixtures.ts';
import type { DeploymentFixture } from '../fixtures.ts';
import { terminateTls } from '../local-tls.ts';
import type { WorldClient } from '../world.ts';
import { CERTIFICATE_VARIABLE, HTTPS_B2B_HOST, ORIGIN_VARIABLE } from './browser-origin.ts';
import type { BuyerKit } from './browser-journeys-buyer.ts';
import { profileOf } from './browser-world.ts';
import type { BrowserWorld } from './browser-world.ts';

/*
 * The B2B deployment of the reference Storefront for the Counterparty Buyer's browser journeys (E29 #1906, #1998; S10): a
 * second `modern serve` of the same build with its own deployment profile (Channel B2B, the B2B application, its Market and
 * its client credentials), claimed and addressed in the Registry under its own name `b2b.ontos.test`, and served to Chromium
 * over the TLS terminator and certificate the world already has. The data of the B2B application (its Registry application,
 * Market association, Variant price, stock sharing, Assortment rules, the Buyers and their grants) is the world's seed, not
 * this file's: it takes the identifiers of what was seeded and the Buyer's session.
 *
 * Real: a second Storefront process with its BFF, Registry host claim and address publication through the staff credential,
 * TLS. Not real: the Buyer's session is still the cookie the backend keeps after the realm's own sign-in (S3).
 */

const { apiPrefix } = shellAuthenticationApiContract;
const REASON = 'E29 Cart B2B browser journeys';

/** What the world seeded for the B2B application, and the Buyer who visits it. */
export interface BuyerDeploymentSeed {
  readonly appId: string;
  /** The Registry's id of the B2B application. */
  readonly applicationUuid: string;
  /** The B2B application's storefront client: the credentials of its BFF. */
  readonly client: { readonly principalId: string; readonly secret: string };
  /** The other Buyers of the journeys, their sessions and the owner's revoke. */
  readonly kit: BuyerKit;
  readonly marketId: string;
  /** The Buyer's session cookie, as `signIn` returns it. */
  readonly session: string;
}

/** The world with its Buyer deployment: Chromium reaches `https://b2b.ontos.test`, and the `i2.buyer` journey has its port and session. */
export const startBuyerDeployment = Effect.fn('CartBrowser.startBuyerDeployment')(function* startBuyerDeployment(
  bw: BrowserWorld,
  seed: BuyerDeploymentSeed,
) {
  const { material } = bw.browser;
  if (material === undefined) {
    return yield* new DeploymentStartupFailure({ reason: 'The B2B deployment is served over the https of the world' });
  }
  const { world } = bw;
  const host = HTTPS_B2B_HOST;
  const origin = `https://${host}`;
  const { purchasable } = bw.products;
  const fixture: DeploymentFixture = {
    ...deploymentOf['dep-multi'],
    appId: seed.appId,
    hosts: [host],
    languages: [{ language: 'cs', preferredHost: host, urlSegment: 'cs' }],
  };
  const client: WorldClient = {
    appId: seed.appId,
    applicationUuid: seed.applicationUuid,
    deployment: 'dep-multi',
    marketId: seed.marketId,
    principalId: seed.client.principalId,
    secret: seed.client.secret,
    sellingLegalEntityId: world.companyA,
    tenantId: world.tenantA,
    urlManager: bw.staff,
  };
  const entry: DeploymentEntry = {
    client,
    fixture,
    identity: {
      applicationUuid: seed.applicationUuid,
      marketId: seed.marketId,
      sellingLegalEntityId: world.companyA,
      tenantId: world.tenantA,
    },
  };
  const registry = { world };
  const claimed = yield* write(registry, entry, 'claim-storefront-host', {
    host,
    reason: REASON,
    storefrontAppId: seed.appId,
    storefrontApplicationId: seed.applicationUuid,
  });
  if (claimed.status !== 200) {
    return yield* new DeploymentStartupFailure({
      reason: `Registry host claim of ${host} answered ${claimed.status}: ${claimed.text}`,
    });
  }
  yield* provisionLanguages(registry, entry);
  /*
   * `provisionLanguages` ends with a publication-settings revision that states the D25 deployment's Channel, B2C, and publishes
   * nothing to anyone: for this application it would take its Channel B2B away and leave the B2B Product reads refused
   * `STOREFRONT_CHANNEL_FORBIDDEN` (the edge serves `products.b2b-*` only to an application that states B2B allowed and public).
   * The operator's own Action revises it back to Channel B2B (publishing B2B to anyone).
   */
  const channelRevised = yield* write(registry, entry, 'revise-storefront-application', {
    allowedChannels: ['B2B'],
    allowedOrigins: [],
    effectiveInterval: { effectiveFrom: DateTime.formatIso(yield* DateTime.now) },
    expectedRevision: provisionedRevision(fixture),
    lifecycle: 'ACTIVE',
    publicPublicationChannels: ['B2B'],
    reason: REASON,
    storefrontApplicationRef: {
      moduleId: 'commerce.storefront-registry',
      resourceId: seed.applicationUuid,
      resourceType: 'commerce.storefront-registry.storefront-application',
      tenantId: world.tenantA,
    },
  });
  if (channelRevised.status !== 200) {
    return yield* new DeploymentStartupFailure({
      reason: `Registry B2B channel revision of ${host} answered ${channelRevised.status}: ${channelRevised.text}`,
    });
  }
  const published = yield* publishCommands(registry, entry, new Map<string, number>(), [
    {
      ...commandScopeOf(entry),
      host,
      idempotencyKey: 'assign:product',
      kind: 'ASSIGN' as const,
      language: 'cs',
      path: purchasable.path,
      target: productTarget(world.tenantA, purchasable.productId),
    },
  ]);
  if (published.code !== 0) {
    return yield* new DeploymentStartupFailure({
      reason: `Registry address setup of ${host} failed: ${published.output.tail()}`,
    });
  }
  const b2bProfile: ReturnType<typeof profileOf> = (fixtureOf, identity, endpoints) => {
    const base = profileOf(host, origin)(fixtureOf, identity, endpoints);
    // The Buyer's pages that no address authority decides: the Cart and the sign-in page (and the health probe).
    return { ...base, d24: { ...base.d24, channel: 'B2B' }, reservedPaths: ['/health', '/cart', '/sign-in'] };
  };
  const outputs: { id: string; output: ChildOutput }[] = [];
  const { deployments } = yield* startDeployments(
    [entry],
    {
      apiBaseUrl: `http://localhost:${new URL(bw.relay.origin).port}/commerce-storefront-api-api`,
      tokenUrl: `http://localhost:${new URL(world.shellOrigin).port}${apiPrefix}/auth/oauth2/token`,
    },
    outputs,
    b2bProfile,
  );
  const [deployment] = deployments;
  if (deployment === undefined) {
    return yield* new DeploymentStartupFailure({ reason: 'No B2B deployment started' });
  }
  const tlsPort = yield* terminateTls(material, deployment.port);
  const buyer: NonNullable<BrowserWorld['buyer']> = {
    environment: { [CERTIFICATE_VARIABLE]: material.spkiFingerprint, [ORIGIN_VARIABLE]: origin },
    kit: seed.kit,
    port: tlsPort,
    session: seed.session,
  };
  return { ...bw, buyer } satisfies BrowserWorld;
});

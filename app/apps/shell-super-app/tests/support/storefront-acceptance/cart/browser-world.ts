import { Effect } from 'effect';
import { constVoid } from 'effect/Function';

import { shellAuthenticationApiContract } from '../../../../shared/browser-api.ts';
import type { AccessAdminCase } from '../../access-admin-real-gate-fixture.ts';
import { seedStock } from '../../commerce-storefront-availability.ts';
import {
  retailGrantState,
  seedCartPopulationAuthority,
  revokeRetailCartPermission,
  seedCommerceQuantityRule,
  seedTaxCategory,
  seedTaxState,
} from '../../commerce-storefront-cart-fixtures.ts';
import { ADMISSION_CAPABILITIES } from '../../commerce-storefront-admission.ts';
import { grantPortalCapabilities } from '../../commerce-storefront-customer.ts';
import { seedDisplayPrices, unitOfVariant } from '../../commerce-storefront-price.ts';
import { assortmentPolicyOf, nameCatalogProducts, seedCatalogProducts } from '../../commerce-storefront-products.ts';
import { ComposedFixtureFailure } from '../../commerce-storefront-world.ts';
import type { ShellInterceptor, Unit, World } from '../../commerce-storefront-world.ts';
import { commandScopeOf, productTarget, provisionLanguages, publishCommands, write } from '../addresses.ts';
import { buildApplication, DeploymentStartupFailure, startDeployments } from '../deployments.ts';
import type { ChildOutput, DeploymentEntry, StartedDeployment } from '../deployments.ts';
import { deploymentOf } from '../fixtures.ts';
import type { DeploymentFixture } from '../fixtures.ts';
import { localTlsMaterial, terminateTls } from '../local-tls.ts';
import type { LocalTls } from '../local-tls.ts';
import { openOwnerRelay } from '../owner-relay.ts';
import type { OwnerRelay } from '../owner-relay.ts';
import { deploymentProfileOf } from '../profiles.ts';
import type { WorldClient } from '../world.ts';
import { HOST } from './browser-facts.ts';
import type { BuyerKit } from './browser-journeys-buyer.ts';
import { CERTIFICATE_VARIABLE, HTTPS_HOST, ORIGIN_VARIABLE } from './browser-origin.ts';

/*
 * The composed world of the Cart's browser journeys (E29 #1906, #1915): the production Shell, the real Storefront API edge
 * (D24) and the Cart's owners as real processes over one case database, and the reference Storefront Application served by
 * its own `modern serve` with its real BFF and the real credentials of the world's storefront client. Between the BFF and
 * D24 sits the harness's recording pass-through, which changes nothing but, when a journey arms it, loses one reply on
 * its way back.
 *
 * Real: Shell, D24, Customer Context, Market Catalog, Catalog, Assortment, Availability, Inventory, Pricing, Payment Term
 * Catalog, TAX, Commerce Cart, Storefront Registry (host, language and address Actions through a staff credential),
 * PostgreSQL, SpiceDB, the reference Storefront's server and BFF, Chromium. Substituted: the owner seeds the world writes by
 * SQL (stock, display price, the Quantity rule, the TAX state: see `substitutedSeeds`), and the customer's session, which
 * the browser holds as the cookie the backend keeps after the realm's own sign-in. The deployment is served to Chromium over
 * `https` (a locally made certificate on a TLS terminator of the harness, trusted by its key: `local-tls.ts`); the hop
 * from the terminator to `modern serve` and the hops from the BFF to D24 and the Shell stay plain loopback http.
 */

const { apiPrefix } = shellAuthenticationApiContract;
const REASON = 'E29 Cart browser journeys';

/** What the Shell relayed to an owner during a journey, and the fault a journey places on an owner. */
export interface OwnerTrail {
  readonly calls: { readonly body: string; readonly owner: string; readonly path: string; readonly status: number }[];
  /** Every call of `owner` answers 503 until `null`. */
  readonly failing: (owner: Unit | null) => void;
}

const recordedCall = (calls: OwnerTrail['calls'], owner: string, path: string) =>
  Effect.fn('CartBrowser.recordCall')(function* recordCall(response: Response) {
    calls.push({
      body: yield* Effect.promise(async () => await response.clone().text()),
      owner,
      path,
      status: response.status,
    });
    return response;
  });

/** Records every owner call the Shell relays, and answers 503 for the owners a journey has put out. */
const intercepting =
  (calls: OwnerTrail['calls'], out: ReadonlySet<string>): ShellInterceptor =>
  (call, forward) => {
    const owner = /module-api\/(?<owner>[^/]+)\//u.exec(call.pathname)?.groups?.['owner'];
    if (owner === undefined) {
      return forward;
    }
    const path = call.pathname.replace(/^.*module-api\/[^/]+\//u, '').replace(/^[^/]+-api\//u, '');
    if (out.has(owner)) {
      calls.push({ body: '', owner, path, status: 503 });
      return Effect.succeed(new Response(null, { status: 503 }));
    }
    return forward.pipe(Effect.flatMap(recordedCall(calls, owner, path)));
  };

const trailOf = (world: World) =>
  Effect.gen(function* trailing() {
    const calls: OwnerTrail['calls'] = [];
    const out = new Set<string>();
    yield* world.intercept(intercepting(calls, out));
    return {
      calls,
      failing: (owner) => {
        out.clear();
        if (owner !== null) {
          out.add(owner);
        }
      },
    } satisfies OwnerTrail;
  });

interface SoldProduct {
  readonly name: string;
  readonly path: string;
  readonly productId: string;
  readonly unitId: string;
  readonly variantId: string;
}

/** The two Variants of the one Product of the run. */
export interface BrowserProducts {
  /** Assortment allows its display and denies its PURCHASE. */
  readonly denied: SoldProduct;
  readonly purchasable: SoldProduct;
}

/** How Chromium reaches the deployment: over `https` on a TLS terminator of the harness, trusting its certificate by key. */
export interface BrowserAccess {
  /** The variables the Playwright project reads to map the origin to the terminator and to trust the certificate. */
  readonly environment: Readonly<Record<string, string>>;
  /** The host the deployment is claimed and approved for. */
  readonly host: string;
  /** The certificate of the world's TLS terminators, when it serves over https: a second deployment reuses it. */
  readonly material?: LocalTls | undefined;
  /** The origin a visitor's browser sends and the profile approves, e.g. `https://localhost`. */
  readonly origin: string;
  /** The loopback port of the TLS terminator in front of the deployment. */
  readonly port: number;
}

export interface BrowserWorld {
  readonly browser: BrowserAccess;
  /**
   * A Counterparty Buyer's B2B Storefront: the loopback port its deployment (Channel B2B) listens on and the Buyer's
   * session. Absent until the world seeds a B2B Storefront application, a B2B Market association and a Buyer (w45).
   */
  readonly buyer?: {
    /** What Chromium needs to reach the B2B deployment, as for `browser`. */
    readonly environment: Readonly<Record<string, string>>;
    readonly kit: BuyerKit;
    readonly port: number;
    readonly session: string;
  };
  readonly deployment: StartedDeployment;
  /** One add of a Product sent straight to D24 with the storefront's own token, as no browser would. */
  readonly directAdd: (product: SoldProduct) => Effect.Effect<{ readonly status: number; readonly text: string }>;
  readonly output: ChildOutput;
  readonly products: BrowserProducts;
  readonly relay: OwnerRelay;
  /** Whether the customer holds a stored `retail.cart.read` grant. */
  readonly retailReadGranted: Effect.Effect<boolean>;
  /** Revokes the customer's `retail.cart.read` at its owner. */
  readonly revokeRetailRead: Effect.Effect<void>;
  /** The staff Principal of the operator of the storefronts: it may claim hosts and publish addresses. */
  readonly staff: { readonly principalId: string; readonly secret: string };
  readonly trail: OwnerTrail;
  readonly world: World;
}

const REGISTRY_CAPABILITIES = [
  'commerce.storefront-registry.storefront-host.claim',
  'commerce.storefront-registry.storefront-application.revise',
  'commerce.storefront-registry.storefront-address.change',
  'commerce.storefront-registry.storefront-language.change',
];

const variantsOf = (accessCase: AccessAdminCase, productId: string) =>
  accessCase.admin
    .unsafe<{ readonly variant_id: string }>(
      `select variant_id from catalog.product_variants where product_id = '${productId}' and lifecycle_state = 'ACTIVE' and combination_key is not null order by variant_id`,
    )
    .pipe(
      Effect.orDie,
      Effect.map((rows) => rows.map(({ variant_id: variantId }) => variantId)),
    );

/** The deployment's profile: the D25 profile of a deployment, approving the origin a browser sends, with the Cart reserved. */
export const profileOf =
  (host: string, origin: string): typeof deploymentProfileOf =>
  (fixture, identity, endpoints) => ({
    ...deploymentProfileOf(fixture, identity, endpoints),
    approvedHosts: [{ host, origin }],
    contentUses: { homepage: [], product: [] },
    reservedPaths: ['/health', '/cart', '/sign-in'],
  });

const PATH = '/cs/cs-product/koupitelny-produkt';

/**
 * Boots the world of the Cart journeys on a `World` made with `cartWorldOptions`: a purchasable Product and one whose
 * PURCHASE Assortment denies, the Registry's host, language and addresses for them, and the reference Storefront serving
 * them over the real D24.
 */
export const bootBrowserWorld = Effect.fn('CartBrowser.boot')(function* bootBrowserWorld(
  accessCase: AccessAdminCase,
  world: World,
  /**
   * `https` (default) serves the deployment to Chromium over TLS on a name outside the loopback names; `http` serves
   * plain http on `localhost`, for a journey that has its own deployment on `localhost`.
   */
  scheme: 'http' | 'https' = 'https',
  /**
   * `additionalMarketIds`: further Markets the one Commerce Quantity rule state applies to (the B2B Market of the Buyer
   * journeys). `portalSignIn`: the deployment reaches the Commerce Portal Auth of Customer Context, so a visitor signs in
   * through the sign-in page. `directGrants: false`: the customer's capabilities are the roles Core assigned at its binding
   * (a world made with `realPortalRoles`), and no test role is granted on top.
   */
  options: {
    readonly additionalMarketIds?: readonly string[];
    readonly directGrants?: boolean;
    readonly portalSignIn?: boolean;
  } = {},
) {
  const host = scheme === 'https' ? HTTPS_HOST : HOST;
  const browserOrigin = `${scheme}://${host}`;
  const [first] = yield* seedCatalogProducts(accessCase, { count: 1, tenantId: world.tenantA });
  const [purchasableVariant, deniedVariant] = first === undefined ? [] : yield* variantsOf(accessCase, first.productId);
  if (first === undefined || purchasableVariant === undefined || deniedVariant === undefined) {
    return yield* new ComposedFixtureFailure({ reason: 'Catalog did not produce a Product with two Variants' });
  }
  yield* nameCatalogProducts(accessCase, {
    locales: ['cs-CZ'],
    productIds: [first.productId],
    tenantId: world.tenantA,
  }).pipe(Effect.orDie);
  const visibility = yield* assortmentPolicyOf(accessCase, {
    legalEntityId: world.companyA,
    marketId: world.marketId,
    storefrontApplicationId: world.applicationId,
    tenantId: world.tenantA,
  });
  yield* visibility({ effect: 'ALLOW' }).pipe(Effect.orDie);
  yield* seedCartPopulationAuthority(accessCase, { tenantId: world.tenantA });
  yield* seedTaxState(accessCase, {
    nonPayerCompanyId: world.siblingCompany,
    payerCompanyId: world.companyA,
    tenantId: world.tenantA,
  });
  const unitId = yield* unitOfVariant(accessCase, purchasableVariant);
  const { productId } = first;
  // Both Variants of the one Product cost the same and are in stock, so that both are offered; Assortment then denies the
  // PURCHASE of the second. The display price writes its currency policy once per world, hence one call for both.
  yield* seedTaxCategory(accessCase, { productId, tenantId: world.tenantA, variantId: purchasableVariant });
  yield* seedDisplayPrices(accessCase, {
    currencyCode: 'CZK',
    legalEntityId: world.companyA,
    marketId: world.marketId,
    tenantId: world.tenantA,
    variants: [purchasableVariant, deniedVariant].map((variantId) => ({ amount: '100', productId, unitId, variantId })),
  });
  yield* seedStock(accessCase, {
    legalEntityId: world.companyA,
    marketId: world.marketId,
    storefrontAppId: world.storefrontAppId,
    tenantId: world.tenantA,
    unitId,
    variants: [purchasableVariant, deniedVariant].map((variantId) => ({
      positions: [{ onHand: '25', shared: true }],
      productId,
      variantId,
    })),
  });
  yield* visibility({ effect: 'ALLOW', purpose: 'PURCHASE' }).pipe(Effect.orDie);
  yield* seedCommerceQuantityRule(accessCase, {
    actorPrincipalId: world.customer.principalId,
    additionalMarketIds: options.additionalMarketIds,
    legalEntityId: world.companyA,
    marketId: world.marketId,
    tenantId: world.tenantA,
    unitId,
  });
  // The second Variant is shown, and the company may not buy it.
  yield* visibility({ effect: 'DENY', purpose: 'PURCHASE', selector: { variantId: deniedVariant } }).pipe(Effect.orDie);
  const customerGrants = {
    capabilityKeys: [
      'commerce.customer-context.customer-purchasing-context.read',
      'commerce.customer-context.issue-purchase-purpose-context.read',
      ...ADMISSION_CAPABILITIES,
      'commerce.cart.current-cart.read',
      'commerce.cart.cart-item.add',
      'commerce.cart.cart-item.change',
      'commerce.cart.cart-item.withdraw',
      'commerce.pricing.decision.read',
    ],
    companies: [world.companyA],
    principalId: world.customer.principalId,
    tenantId: world.tenantA,
  } as const;
  if (options.directGrants !== false) {
    yield* grantPortalCapabilities(accessCase, customerGrants);
  }

  // The operator of the storefront: one staff Principal that may claim the host and publish the addresses.
  const staffPrincipalId = (yield* accessCase.scopeFor('member')).principalId;
  const { secret } = yield* world.bindKey(staffPrincipalId, world.tenantA);
  yield* accessCase.assignRole({ capabilityKeys: REGISTRY_CAPABILITIES, persona: 'member' });
  const fixture: DeploymentFixture = {
    ...deploymentOf['dep-multi'],
    appId: world.storefrontAppId,
    hosts: [host],
    languages: [{ language: 'cs', preferredHost: host, urlSegment: 'cs' }],
  };
  const client: WorldClient = {
    appId: world.storefrontAppId,
    applicationUuid: world.applicationId,
    deployment: 'dep-multi',
    marketId: world.marketId,
    principalId: world.storefront.principalId,
    secret: world.storefront.secret,
    sellingLegalEntityId: world.companyA,
    tenantId: world.tenantA,
    urlManager: { principalId: staffPrincipalId, secret },
  };
  const entry: DeploymentEntry = {
    client,
    environment:
      options.portalSignIn === true ? { ONTOS_STOREFRONT_PORTAL_AUTH_BASE_URL: world.portalAuthBase } : undefined,
    fixture,
    identity: {
      applicationUuid: world.applicationId,
      marketId: world.marketId,
      sellingLegalEntityId: world.companyA,
      tenantId: world.tenantA,
    },
  };
  const registry = { world };
  const claimed = yield* write(registry, entry, 'claim-storefront-host', {
    host,
    reason: REASON,
    storefrontAppId: world.storefrontAppId,
    storefrontApplicationId: world.applicationId,
  });
  if (claimed.status !== 200) {
    return yield* new DeploymentStartupFailure({
      reason: `Registry host claim answered ${claimed.status}: ${claimed.text}`,
    });
  }
  yield* provisionLanguages(registry, entry);
  const published = yield* publishCommands(registry, entry, new Map<string, number>(), [
    {
      ...commandScopeOf(entry),
      host,
      idempotencyKey: 'assign:product',
      kind: 'ASSIGN' as const,
      language: 'cs',
      path: PATH,
      target: productTarget(world.tenantA, productId),
    },
  ]);
  if (published.code !== 0) {
    return yield* new DeploymentStartupFailure({
      reason: `Registry address setup failed: ${published.output.tail()}`,
    });
  }

  yield* buildApplication();
  const relay = yield* openOwnerRelay(world.edgeOrigin, constVoid);
  const trail = yield* trailOf(world);
  const outputs: { id: string; output: ChildOutput }[] = [];
  const { deployments } = yield* startDeployments(
    [entry],
    {
      apiBaseUrl: `http://localhost:${new URL(relay.origin).port}/commerce-storefront-api-api`,
      tokenUrl: `http://localhost:${new URL(world.shellOrigin).port}${apiPrefix}/auth/oauth2/token`,
    },
    outputs,
    profileOf(host, browserOrigin),
  );
  const [deployment] = deployments;
  if (deployment === undefined) {
    return yield* new DeploymentStartupFailure({ reason: 'No deployment started' });
  }
  const tls = scheme === 'https' ? yield* localTlsMaterial() : undefined;
  const tlsPort = tls === undefined ? deployment.port : yield* terminateTls(tls, deployment.port);
  const binding = { bindingId: world.customer.bindingId, code: 'retail.cart.read' };
  return {
    browser: {
      environment:
        tls === undefined ? {} : { [CERTIFICATE_VARIABLE]: tls.spkiFingerprint, [ORIGIN_VARIABLE]: browserOrigin },
      host,
      material: tls,
      origin: browserOrigin,
      port: tlsPort,
    },
    deployment,
    directAdd: (product) =>
      Effect.gen(function* direct() {
        const bearer = yield* world.accessToken(world.storefront);
        const answer = yield* world.storefrontCall({
          bearer,
          body: {
            additions: [
              {
                productId: product.productId,
                quantity: { amount: '1', unitId: product.unitId },
                variantId: product.variantId,
              },
            ],
          },
          idempotencyKey: globalThis.crypto.randomUUID(),
          path: `carts/current/lines?marketId=${world.marketId}`,
        });
        return { status: answer.status, text: answer.text };
      }).pipe(Effect.orDie),
    output: deployment.output,
    products: {
      denied: { name: 'Fixture product 1 cs-CZ', path: PATH, productId, unitId, variantId: deniedVariant },
      purchasable: { name: 'Fixture product 1 cs-CZ', path: PATH, productId, unitId, variantId: purchasableVariant },
    },
    relay,
    retailReadGranted: retailGrantState(accessCase, binding).pipe(Effect.map((state) => state === 'GRANTED')),
    revokeRetailRead: revokeRetailCartPermission(accessCase, {
      actorPrincipalId: world.customer.principalId,
      bindingId: world.customer.bindingId,
      code: 'retail.cart.read',
      legalEntityId: world.companyA,
      tenantId: world.tenantA,
    }).pipe(Effect.asVoid),
    staff: { principalId: staffPrincipalId, secret },
    trail,
    world,
  } satisfies BrowserWorld;
});

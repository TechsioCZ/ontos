/**
 * The per-Tenant modules approved for stage:
 *
 * - `stageActivationScopes`: what the reviewed manual paths may activate: `activate-market-stage.mts` one module at a
 *   time, `symmy-akros-activate.mts` the Symmy C14 modules of the AKROS playground in one reviewed plan;
 * - `stageReleaseModuleRules`: what a release installs by itself (`release-tenant-modules.mts`, run by the app host
 *   after it publishes the composition; additive only, it never changes a state a person set). A rule names a module
 *   and the modules that require it; the Tenants are derived from Core's module states at every release, never
 *   listed here.
 *
 * `commerce.tax` is the one source of VAT rates and seller VAT regime, and Finance creates no line without it, so
 * every Tenant where one of `sellingModuleKeys` is active gets it: whoever sells (Merchandise) or invoices (Finance
 * Billing). By the repo's own seeds that is the demo tenant (both modules), N1 and the AKROS playground
 * (Merchandise); the local development (`…0010`, party, market catalogue and customer context only) and verification
 * (`…0090`, Tasks only) Tenants have neither, so the derivation leaves them alone. Any other stage Tenant that has
 * either module active gets Tax at the next release.
 */
import { Result } from 'effect';

import type { ReleaseModuleRule } from '../../packages/core-runtime/src/install/release-tenant-modules.ts';

import { demoTenantId } from './fixture-ids.mts';
import { N1_TENANT_ID } from './n1-stage-grants.mts';

export const taxModuleKey = 'commerce.tax';
/** Content (Tenant level): the AKROS blog articles the storefront renders at `/blog/<slug>`. */
export const contentModuleKey = 'commerce.content';
/** Delivery offers and tariffs, and the stock answer with the purchase rules it asks. */
export const commerceOfferModuleKeys = ['commerce.delivery', 'commerce.assortment', 'commerce.availability'] as const;
/** Payment methods, collection and provider notifications; without an enabled provider account it offers no method. */
export const paymentModuleKey = 'payment.core';
const marketCatalogModuleKey = 'commerce.market-catalog';
export const stageMarketModuleKeys = [
  contentModuleKey,
  marketCatalogModuleKey,
  'commerce.storefront-registry',
  taxModuleKey,
  'projects.core',
  'work.tasks',
] as const;
export type StageMarketModuleKey = (typeof stageMarketModuleKeys)[number];

/**
 * Symmy C14 on the AKROS playground: `integration.symmy` and the native owners the agreed routes call. The seven POST
 * routes and job polling call the owner operations the Symmy manifest requires (`requirements.operations` providers);
 * the four GET routes call the owner reads the Shell ingress requires (`apps/shell-super-app/api/symmy`), which add
 * `commerce.market-catalog` for the regions read. Tax and Assortment imports (`commerce.tax`, `commerce.assortment`)
 * are never part of it. None of these modules declares an intrinsic dependency, so Core activates each on its own; the
 * owners come first so Symmy never runs without them. The test derives this list from the manifest and the Shell.
 */
export const symmyModuleKey = 'integration.symmy';
export const symmyAkrosModuleKeys = [
  'commerce.catalog',
  'commerce.customer-context',
  'commerce.inventory',
  marketCatalogModuleKey,
  'commerce.pricing',
  'party.registry',
  'pricing.price-group-catalog',
  'privacy.core',
  symmyModuleKey,
] as const;
export type SymmyAkrosModuleKey = (typeof symmyAkrosModuleKeys)[number];
export type StageModuleKey = StageMarketModuleKey | SymmyAkrosModuleKey;

/** The AKROS playground Tenant on stage (its storefront sells for its one company). */
export const AKROS_PLAYGROUND_TENANT_ID = 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9';

/** The modules approved to be active tenant-wide, per Tenant; nothing else is installed by either path. */
export const stageActivationScopes: readonly {
  readonly moduleKeys: readonly StageModuleKey[];
  readonly tenantId: string;
}[] = [
  // The e-shop market modules, Projekty and the tax module of the six demo companies.
  {
    moduleKeys: [marketCatalogModuleKey, 'commerce.storefront-registry', taxModuleKey, 'projects.core'],
    tenantId: demoTenantId,
  },
  // The N1 storefront files every contact and product inquiry as a Task, and sells through its catalogue.
  { moduleKeys: [taxModuleKey, 'work.tasks'], tenantId: N1_TENANT_ID },
  // The AKROS playground storefront sells for its one company, which Symmy C14 feeds, and shows its blog from Content.
  {
    moduleKeys: [taxModuleKey, ...symmyAkrosModuleKeys, contentModuleKey],
    tenantId: AKROS_PLAYGROUND_TENANT_ID,
  },
];
export const stageActivationTenantIds = [demoTenantId, N1_TENANT_ID, AKROS_PLAYGROUND_TENANT_ID] as const;

/** Modules whose Tenant must already sell or invoice: any one of these modules active. */
export const sellingModuleKeys = ['demo.merchandise', 'finance.billing'] as const;
export const sellingPrerequisite: ReadonlySet<StageMarketModuleKey> = new Set([taxModuleKey]);

/**
 * The selling modules a plan records for one activation, or why it is refused. A module that needs a selling
 * Tenant is refused unless the Tenant already has merchandise or billing active; other modules record none.
 */
export const activationSellingEvidence = (
  moduleKey: StageMarketModuleKey,
  activeModuleKeys: readonly string[],
): Result.Result<readonly (typeof sellingModuleKeys)[number][], string> => {
  if (!sellingPrerequisite.has(moduleKey)) {
    return Result.succeed([]);
  }
  const active = new Set(activeModuleKeys);
  const selling = sellingModuleKeys.filter((key) => active.has(key));
  return selling.length > 0
    ? Result.succeed(selling)
    : Result.fail(
        `${moduleKey} is installed only where the Tenant sells or invoices: neither ${sellingModuleKeys.join(' nor ')} is active`,
      );
};

/**
 * The release's own rules: `commerce.tax` wherever a Tenant sells or invoices; `commerce.content` wherever Symmy C14
 * feeds the AKROS playground (`integration.symmy` is active only there, by the reviewed activation), so the blog
 * reads Content after a deploy alone. Delivery and Availability follow the same Tenant, whose Catalog, Pricing and
 * Inventory Symmy fills. Assortment comes with them: Availability asks it whether a Variant may be bought. Payment
 * follows it too, so its provider accounts can be set up there.
 */
export const stageReleaseModuleRules: readonly ReleaseModuleRule[] = [
  { moduleKey: taxModuleKey, whereActive: sellingModuleKeys },
  { moduleKey: contentModuleKey, whereActive: [symmyModuleKey] },
  ...commerceOfferModuleKeys.map((moduleKey) => ({ moduleKey, whereActive: [symmyModuleKey] })),
  { moduleKey: paymentModuleKey, whereActive: [symmyModuleKey] },
];

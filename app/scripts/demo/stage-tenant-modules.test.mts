import { expect, it } from 'effect-rstest';

import { tenantServesPeople } from '../../packages/core-runtime/src/auth/module-credentials.ts';
import { releaseModulesEnvironment } from '../zerops/app-host.mts';
import { marketActivationScopeAllowed } from './activate-market-stage.mts';
import { demoTenantId } from './fixture-ids.mts';
import { N1_TENANT_ID } from './n1-stage-grants.mts';
import { reportProblems } from './release-tenant-modules.mts';
import { financeBillingManifest } from '../../verticals/finance-billing/vertical.manifest.ts';
import { merchandiseManifest } from '../../verticals/merchandise/vertical.manifest.ts';
import { symmyIntegrationManifest } from '../../verticals/symmy-integration/vertical.manifest.ts';
import { AKROS_CUSTOMER_TARGET } from './prepare-akros-customer.mts';
import {
  AKROS_PLAYGROUND_TENANT_ID,
  commerceOfferModuleKeys,
  contentModuleKey,
  paymentModuleKey,
  sellingModuleKeys,
  stageActivationScopes,
  stageReleaseModuleRules,
  symmyModuleKey,
  symmyAkrosModuleKeys,
  taxModuleKey,
} from './stage-tenant-modules.mts';

const tax = 'commerce.tax';
const assortment = 'commerce.assortment';
const selling = ['demo.merchandise', 'finance.billing'];
it('the release derives its Tenants from a rule, never from a list: Tax wherever a Tenant sells or invoices, Content, Delivery, Assortment, Availability and Payment wherever Symmy feeds the AKROS playground', () => {
  expect(stageReleaseModuleRules).toEqual([
    { moduleKey: tax, whereActive: selling },
    { moduleKey: contentModuleKey, whereActive: [symmyModuleKey] },
    { moduleKey: 'commerce.delivery', whereActive: [symmyModuleKey] },
    { moduleKey: assortment, whereActive: [symmyModuleKey] },
    { moduleKey: 'commerce.availability', whereActive: [symmyModuleKey] },
    { moduleKey: 'payment.core', whereActive: [symmyModuleKey] },
  ]);
  expect([...sellingModuleKeys]).toEqual(selling);
  expect(stageReleaseModuleRules.map(({ moduleKey }) => moduleKey)).toEqual([
    taxModuleKey,
    contentModuleKey,
    ...commerceOfferModuleKeys,
    paymentModuleKey,
  ]);
});

it('Finance Billing and Merchandise install Tax with them, exactly the modules the release rule names', () => {
  const owners: readonly {
    readonly activation: { readonly installsWith?: readonly string[] };
    readonly module: { readonly id: string };
  }[] = [financeBillingManifest, merchandiseManifest];
  const installingTax = owners
    .filter(({ activation }) => activation.installsWith?.includes(tax) === true)
    .map(({ module }) => module.id)
    .toSorted();
  expect(installingTax).toEqual(selling);
  expect(financeBillingManifest.activation.installsWith).toEqual([tax]);
  expect(merchandiseManifest.activation.installsWith).toEqual([tax]);
});

it('the manual activation list still names Tax only beside the selling Tenants it was reviewed for', () => {
  const manual = stageActivationScopes.filter(({ moduleKeys }) => moduleKeys.includes(tax));
  expect(manual.map(({ tenantId }) => tenantId)).toEqual([demoTenantId, N1_TENANT_ID, AKROS_PLAYGROUND_TENANT_ID]);
  for (const tenantId of [demoTenantId, N1_TENANT_ID, AKROS_PLAYGROUND_TENANT_ID]) {
    expect(marketActivationScopeAllowed(tenantId, tax, 'session')).toBe(true);
    expect(tenantServesPeople(tenantId)).toBe(true);
  }
});

const marketCatalog = 'commerce.market-catalog';
const scopeOf = (tenantId: string) =>
  stageActivationScopes.filter((scope) => scope.tenantId === tenantId).flatMap(({ moduleKeys }) => moduleKeys);

it('the AKROS playground activates exactly Symmy and the native owners its agreed routes call, never Tax or Assortment imports', () => {
  const symmy = 'integration.symmy';
  const notActivated = [assortment, tax];
  const writeOwners = symmyIntegrationManifest.requirements?.operations.map(({ provider }) => provider.moduleId) ?? [];
  // The Tax and Assortment imports are declared by the manifest, and are exactly what this list leaves out.
  expect(notActivated.every((moduleId) => writeOwners.includes(moduleId))).toBe(true);
  const derived = new Set([symmy, ...writeOwners, marketCatalog].filter((key) => !notActivated.includes(key)));
  expect([...symmyAkrosModuleKeys].toSorted()).toEqual([...derived].toSorted());
  expect(new Set(symmyAkrosModuleKeys).size).toBe(symmyAkrosModuleKeys.length);
  // The regions read is the one owner no write route calls.
  expect(writeOwners).not.toContain(marketCatalog);
  // Owners first: Symmy is activated last, so its worker never runs without them.
  expect(symmyAkrosModuleKeys.at(-1)).toBe(symmy);
  // The exact AKROS Tenant whose seller the Symmy routes pin.
  expect(AKROS_CUSTOMER_TARGET).toMatchObject({
    legalEntityId: 'c0c78a3e-6e2a-57e0-9d0d-86253499fee7',
    tenantId: AKROS_PLAYGROUND_TENANT_ID,
  });
  expect(AKROS_PLAYGROUND_TENANT_ID).toBe('bceaa540-13eb-5508-9ac0-9ed7e40a2ee9');
});

it('only the AKROS playground scope grows: Tax, the Symmy modules and Content, and every other Tenant keeps its reviewed list', () => {
  expect(scopeOf(AKROS_PLAYGROUND_TENANT_ID)).toEqual([tax, ...symmyAkrosModuleKeys, contentModuleKey]);
  expect(scopeOf(AKROS_PLAYGROUND_TENANT_ID)).not.toContain(assortment);
  expect(scopeOf(demoTenantId)).toEqual([marketCatalog, 'commerce.storefront-registry', tax, 'projects.core']);
  expect(scopeOf(N1_TENANT_ID)).toEqual([tax, 'work.tasks']);
  // Activating Symmy itself is a reviewed operator step, never a release rule.
  expect(stageReleaseModuleRules.map(({ moduleKey }) => moduleKey)).not.toContain(symmyModuleKey);
});

it('fails only on a module it could not install or project', () => {
  const report = {
    modules: [
      {
        detail: 'installed active by the release',
        moduleKey: tax,
        outcome: 'installed' as const,
        tenantId: demoTenantId,
      },
      { detail: 'active', moduleKey: tax, outcome: 'already_active' as const, tenantId: N1_TENANT_ID },
      {
        detail: 'a person set it inactive; a release never changes that',
        moduleKey: 'work.tasks',
        outcome: 'left_as_set' as const,
        tenantId: N1_TENANT_ID,
      },
    ],
    reconciles: [{ deletions: 0, tenantId: demoTenantId, touches: 12 }],
  };
  expect(reportProblems(report)).toEqual([]);
  const failed = {
    modules: [{ detail: 'boom', moduleKey: tax, outcome: 'failed' as const, tenantId: demoTenantId }],
    reconciles: [{ deletions: 0, failure: 'engine down', tenantId: N1_TENANT_ID, touches: 0 }],
  };
  expect(reportProblems(failed)).toHaveLength(2);
  expect(reportProblems({ ...failed, reconciles: [] })).toHaveLength(1);
  expect(reportProblems({ ...failed, modules: [] })).toHaveLength(1);
});

it('starts the release step with only the settings it reads, never the supervisor secrets', () => {
  const container = new Map([
    ['COMMERCE_PORTAL_AUTH_DATABASE_ADMIN_URL', 'postgresql://portal-admin'],
    ['DATABASE_ADMIN_URL', 'postgresql://admin'],
    ['DATABASE_URL', 'postgresql://runtime'],
    ['ONTOS_OWNER_SECRETS_JSON', '{"secret":"x"}'],
    ['PATH', '/usr/bin'],
    ['SPICEDB_DATABASE_PASSWORD', 'p'],
    ['SPICEDB_ENDPOINT', 'spicedb:50051'],
    ['SPICEDB_PRESHARED_KEY', 'k'],
    ['ULTRAMODERN_DEPLOYMENT_ENVIRONMENT', 'stage'],
  ]);
  const environment = releaseModulesEnvironment(container, {
    BETTER_AUTH_URL: 'https://ontos',
    ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: 'http://127.0.0.1:3000/_host/composition',
  });
  expect(environment).toEqual({
    DATABASE_URL: 'postgresql://runtime',
    ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: 'http://127.0.0.1:3000/_host/composition',
    PATH: '/usr/bin',
    SPICEDB_ENDPOINT: 'spicedb:50051',
    SPICEDB_PRESHARED_KEY: 'k',
    ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'stage',
  });
});

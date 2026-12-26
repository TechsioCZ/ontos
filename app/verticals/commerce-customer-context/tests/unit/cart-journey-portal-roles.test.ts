import { readFileSync } from 'node:fs';

import { AccessCatalogModulesSchema, buildAccessCatalogRelease } from '@app/core-runtime/access/catalog';
import { ModuleKeySchema } from '@app/core-runtime/access/ids';
import { compilePortalRole, portalRoleRelease } from '@app/core-runtime/access/portal';
import { DateTime, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { CART_JOURNEY_OWNER_ROLES } from '../../src/portal-access/retail-binding-portal-access.ts';

/*
 * The roles that let a signed-in Retail customer or Counterparty Buyer run the Cart (E29, #1906): each capability must be
 * a declared operation of the role's own module, a customer one (a read or a run-only Action, never an administration),
 * and the roles must not carry the owners' staff or service operations.
 */
const { modules } = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ modules: AccessCatalogModulesSchema })),
)(readFileSync(new URL('../../../../topology/authorization-catalog.json', import.meta.url), 'utf-8'));
const declared = new Map(
  modules
    .flatMap(({ descriptors }) => descriptors)
    .map((entry) => [String(entry.accessDeclaration.key), entry] as const),
);

describe('Cart journey portal roles', () => {
  it('names one role per owner and only operations the owner declares in the authorization catalog', () => {
    expect(CART_JOURNEY_OWNER_ROLES.map(({ key }) => key)).toEqual([
      'commerce.cart.customer',
      'commerce.assortment.purchase-admission',
      'commerce.availability.purchase-admission',
      'commerce.pricing.purchase-admission',
      'commerce.tax.purchase-admission',
      'commerce.promotion.purchase-admission',
    ]);
    for (const role of CART_JOURNEY_OWNER_ROLES) {
      for (const capability of role.capabilities) {
        const entry = declared.get(capability);
        expect(entry, `${capability} is not in the authorization catalog`).toBeDefined();
        expect(entry?.entrypoint.moduleKey).toBe(role.moduleKey);
      }
    }
  });

  it('opens only customer operations: reads and run-only Actions, never an administration, proposal or approval', () => {
    for (const capability of CART_JOURNEY_OWNER_ROLES.flatMap((role) => role.capabilities)) {
      const { kind, modes } = declared.get(capability)?.accessDeclaration ?? { kind: 'missing', modes: [] };
      expect(['read', 'action'], capability).toContain(kind);
      expect(modes, capability).toEqual(['run']);
    }
  });

  it('opens the Cart read apart from its changes and leaves the staff operations out', () => {
    const [cart, ...admissions] = CART_JOURNEY_OWNER_ROLES;
    expect(cart?.capabilities).toContain('commerce.cart.current-cart.read');
    expect(cart?.capabilities).toEqual(
      expect.arrayContaining([
        'commerce.cart.cart-item.add',
        'commerce.cart.cart-item.change',
        'commerce.cart.cart-item.withdraw',
      ]),
    );
    for (const staff of [
      'commerce.cart.cart-diagnostics.read',
      'commerce.cart.inactive-carts.sweep',
      'commerce.cart.population-authority.initialize',
      'commerce.cart.cart-draft.create',
      'commerce.cart.final-cart-candidate.finalize',
    ]) {
      expect(cart?.capabilities).not.toContain(staff);
    }
    expect(admissions.flatMap((role) => role.capabilities)).toEqual([
      'commerce.assortment.admit-purchase-candidate.read',
      'commerce.availability.admit-purchase-candidate.read',
      'commerce.pricing.admit-purchase-candidate.read',
      'commerce.tax.admit-purchase-candidate.read',
      'commerce.promotion.admit-purchase-candidate.read',
    ]);
  });
});

describe('Cart journey portal roles in Core', () => {
  it('compiles each role against a release of its own module into one run cell per capability', () => {
    for (const role of CART_JOURNEY_OWNER_ROLES) {
      const moduleKey = ModuleKeySchema.make(role.moduleKey);
      const owner = modules.find(({ moduleId }) => moduleId === moduleKey);
      expect(owner, role.moduleKey).toBeDefined();
      const release = Result.getOrThrow(
        buildAccessCatalogRelease({
          installedModuleKeys: [moduleKey],
          modules: owner === undefined ? [] : [owner],
          publishedAt: DateTime.toDateUtc(DateTime.makeUnsafe('2026-12-23T09:00:00Z')),
        }),
      );
      const rows = release.entries
        .filter((entry) => role.capabilities.includes(entry.key))
        .map((entry) => ({
          catalogSnapshotId: release.id,
          digest: release.digest,
          entryJson: entry,
          publishedAt: release.publishedAt,
        }));
      const cells = Result.getOrThrow(compilePortalRole(role, Result.getOrThrow(portalRoleRelease(role, rows))));
      expect(new Set(cells.map(({ capabilityKey }) => capabilityKey))).toEqual(new Set(role.capabilities));
      expect(cells.every(({ mode }) => mode === 'run')).toBe(true);
    }
  });
});

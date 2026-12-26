import { readFileSync } from 'node:fs';

import { CART_AUTHORITY_PERMISSIONS } from '@app/commerce-customer-context-contracts/domain/cart-authority';
import { describe, expect, it } from 'effect-rstest';

import {
  COUNTERPARTY_AUTHORITY_GROUPS,
  COUNTERPARTY_PERMISSION_CATALOG,
  COUNTERPARTY_PERMISSION_CODES,
} from '../../shared/domain/permission-catalog.ts';
import {
  RETAIL_PORTAL_PERMISSION_CATALOG,
  RETAIL_PORTAL_PERMISSION_CATALOG_REVISION,
  RETAIL_PORTAL_SELF_SERVICE_BASELINE,
  RETAIL_PORTAL_SELF_SERVICE_BASELINE_V1,
} from '../../shared/domain/profile-contracts.ts';

const migration = readFileSync(
  new URL('../../drizzle/20261221090600_retail-cart-permission-codes/migration.sql', import.meta.url),
  'utf-8',
);

describe('Cart permission catalog entries (#1932, #1933)', () => {
  it('publishes the codes the Cart authority rule names, in the owner catalogs', () => {
    expect(RETAIL_PORTAL_PERMISSION_CATALOG.map(({ code }) => code)).toEqual(
      expect.arrayContaining([CART_AUTHORITY_PERMISSIONS.RETAIL.READ, CART_AUTHORITY_PERMISSIONS.RETAIL.PREPARE]),
    );
    expect(COUNTERPARTY_PERMISSION_CODES).toEqual(
      expect.arrayContaining([
        CART_AUTHORITY_PERMISSIONS.COUNTERPARTY.READ,
        CART_AUTHORITY_PERMISSIONS.COUNTERPARTY.PREPARE,
      ]),
    );
  });

  it('keeps the existing meaning of counterparty.purchase.prepare and adds read as its own atomic permission', () => {
    expect(COUNTERPARTY_PERMISSION_CATALOG['counterparty.purchase.prepare'].meaning).toBe(
      'Create and modify a Cart in the Counterparty context.',
    );
    expect(COUNTERPARTY_PERMISSION_CATALOG['counterparty.cart.read']).toMatchObject({
      allowedScopes: ['counterparty', 'storefront'],
      customerDelegable: true,
      owningCapability: 'commerce.cart',
    });
    // Reviewed Buyer group: read is part of it, submit and every administration right stay separate.
    expect(COUNTERPARTY_AUTHORITY_GROUPS.COUNTERPARTY_BUYER).toContain('counterparty.cart.read');
    expect(COUNTERPARTY_AUTHORITY_GROUPS.COUNTERPARTY_ACCESS_ADMINISTRATOR).not.toContain('counterparty.cart.read');
    expect(COUNTERPARTY_AUTHORITY_GROUPS.COUNTERPARTY_APPROVER).not.toContain('counterparty.cart.read');
  });

  it('adds the Retail Cart codes in a new catalog revision and leaves the earlier Self-Service set unchanged', () => {
    expect(RETAIL_PORTAL_PERMISSION_CATALOG_REVISION).toBe('retail-portal-permission-catalog.v2');
    expect(RETAIL_PORTAL_SELF_SERVICE_BASELINE.toSorted()).toEqual(
      [...RETAIL_PORTAL_SELF_SERVICE_BASELINE_V1, 'retail.cart.prepare', 'retail.cart.read'].toSorted(),
    );
    expect(RETAIL_PORTAL_SELF_SERVICE_BASELINE_V1).not.toContain('retail.cart.read');
    expect(RETAIL_PORTAL_SELF_SERVICE_BASELINE_V1).not.toContain('retail.cart.prepare');
  });

  it('writes no grant for an existing Binding: its migration only widens the code check and the bootstrap', () => {
    // Only the enrollment trigger function inserts, and only for the Binding it fires on.
    const insertions = migration.match(/INSERT INTO/gu) ?? [];
    expect(insertions).toHaveLength(1);
    expect(migration.indexOf('INSERT INTO')).toBeGreaterThan(
      migration.indexOf(
        'CREATE OR REPLACE FUNCTION "commerce_customer_context"."expand_retail_portal_enrollment_grants"',
      ),
    );
    expect(migration).not.toMatch(/\b(?:UPDATE|DELETE\s+FROM)\b/u);
    expect(migration).toContain("'retail-portal-permission-catalog.v2'");
    expect(migration).not.toContain("'retail-portal-permission-catalog.v1'");
    expect(migration).toContain("'retail.cart.read'");
    expect(migration).toContain("'retail.cart.prepare'");
  });
});

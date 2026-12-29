import { readFileSync } from 'node:fs';

import { CHECKOUT_SUBMIT_PERMISSIONS } from '@app/commerce-customer-context-contracts/domain/cart-authority';
import { describe, expect, it } from 'effect-rstest';

import {
  RETAIL_PORTAL_PERMISSION_CATALOG,
  RETAIL_PORTAL_PERMISSION_CATALOG_REVISION,
  RETAIL_PORTAL_PERMISSION_CODES,
  RETAIL_PORTAL_SELF_SERVICE_BASELINE,
  RETAIL_PORTAL_SELF_SERVICE_BASELINE_V2,
} from '../../shared/domain/profile-contracts.ts';

const migration = readFileSync(
  new URL('../../drizzle/20261226151123_retail-purchase-submit-permission-code/migration.sql', import.meta.url),
  'utf-8',
);

/** The quoted codes of one SQL list, in their written order. */
const quotedCodes = (sqlText: string): string[] =>
  Array.from(sqlText.matchAll(/'(?<code>retail\.[a-z_.]+)'/gu), (match) => match.groups?.['code'] ?? '');

describe('Retail submit permission of Checkout, catalog v3 (#2113)', () => {
  it('publishes retail.purchase.submit as its own Checkout code, apart from the Cart read and prepare codes', () => {
    expect(CHECKOUT_SUBMIT_PERMISSIONS.RETAIL).toBe('retail.purchase.submit');
    expect(RETAIL_PORTAL_PERMISSION_CATALOG.find(({ code }) => code === 'retail.purchase.submit')).toMatchObject({
      evidenceSensitivity: 'critical',
      launchBaseline: true,
      optionalCapability: null,
      owningCapability: 'commerce.checkout',
    });
  });

  it('adds it in a new revision of the Self-Service set and leaves the v2 set unchanged', () => {
    expect(RETAIL_PORTAL_PERMISSION_CATALOG_REVISION).toBe('retail-portal-permission-catalog.v3');
    expect(RETAIL_PORTAL_SELF_SERVICE_BASELINE.toSorted()).toEqual(
      [...RETAIL_PORTAL_SELF_SERVICE_BASELINE_V2, 'retail.purchase.submit'].toSorted(),
    );
    expect(RETAIL_PORTAL_SELF_SERVICE_BASELINE_V2).not.toContain('retail.purchase.submit');
    expect(RETAIL_PORTAL_SELF_SERVICE_BASELINE_V2).toContain('retail.cart.read');
    expect(RETAIL_PORTAL_SELF_SERVICE_BASELINE_V2).toContain('retail.cart.prepare');
  });

  it('widens the code check to the whole catalog and the bootstrap to the v3 Self-Service set', () => {
    const [constraint, codesFunction] = [
      migration.slice(0, migration.indexOf('--> statement-breakpoint')),
      migration.slice(
        migration.indexOf('"retail_portal_self_service_codes"()'),
        migration.indexOf('"expand_retail_portal_enrollment_grants"()'),
      ),
    ];
    expect(quotedCodes(constraint)).toStrictEqual([...RETAIL_PORTAL_PERMISSION_CODES]);
    expect(quotedCodes(codesFunction)).toStrictEqual(RETAIL_PORTAL_SELF_SERVICE_BASELINE.toSorted());
  });

  it('writes no grant for an existing Binding: only the enrollment trigger inserts, recording revision v3', () => {
    const insertions = migration.match(/INSERT INTO/gu) ?? [];
    expect(insertions).toHaveLength(1);
    expect(migration.indexOf('INSERT INTO')).toBeGreaterThan(
      migration.indexOf(
        'CREATE OR REPLACE FUNCTION "commerce_customer_context"."expand_retail_portal_enrollment_grants"',
      ),
    );
    expect(migration).not.toMatch(/\b(?:UPDATE|DELETE\s+FROM)\b/u);
    expect(migration).toContain("'retail-portal-permission-catalog.v3'");
    expect(migration).not.toContain("'retail-portal-permission-catalog.v2'");
    // A successor Binding inherits only codes its retired predecessor still held: an explicit revocation stays.
    expect(migration).toContain(") IS DISTINCT FROM 'GRANTED'");
  });
});

import { describe, expect, it } from 'effect-rstest';

import { COUNTERPARTY_PERMISSION_CATALOG } from '../../shared/domain/permission-catalog.ts';
import { RETAIL_PORTAL_PERMISSION_CATALOG } from '../../shared/domain/profile-contracts.ts';
import { probeRequestedPermission, publishedOwnerFacts, registeredEntrypoints } from '../support/owner-facts-probe.ts';

const scope = {
  authMethod: 'session' as const,
  correlationId: 'permission-catalog-conformance',
  principalId: '50000000-0000-4000-8000-000000000001',
  tenantId: '20000000-0000-4000-8000-000000000001',
};

/** Entrypoints that name a Counterparty but have no catalog Permission: the owner rule denies them all. */
const UNMAPPED_COUNTERPARTY_ENTRYPOINTS = ['commerce.customer-context.api.customer-record-visibility'];

describe('Counterparty Permission catalog conformance (#328)', () => {
  const published = [...publishedOwnerFacts('COUNTERPARTY', scope, 'storefront-one')].flatMap(([entrypoint, facts]) =>
    facts['counterpartyId'] === undefined ? [] : [entrypoint],
  );
  const catalogued = Object.values(COUNTERPARTY_PERMISSION_CATALOG).flatMap(
    ({ protectedEntrypoints }) => protectedEntrypoints,
  );

  it('names every Counterparty-governed entrypoint under exactly one Permission', () => {
    expect(new Set(catalogued).size).toBe(catalogued.length);
    expect(published.filter((entrypoint) => !catalogued.includes(entrypoint))).toEqual(
      UNMAPPED_COUNTERPARTY_ENTRYPOINTS,
    );
  });

  it('names no entrypoint of this module that it does not register', () => {
    expect(
      catalogued.filter(
        (entrypoint) => entrypoint.startsWith('commerce.customer-context.') && !registeredEntrypoints.has(entrypoint),
      ),
    ).toEqual([]);
  });
});

/**
 * Entrypoints that name no record and so publish no owner fact: their owner query applies the code to each row it
 * answers (proven on PostgreSQL by `retail-portal-permission-grant-postgres.test.ts`).
 */
const ROW_ENFORCED_RETAIL_ENTRYPOINTS = [
  { code: 'retail.profile.read', entrypoint: 'commerce.customer-context.api.portal-access-subjects' },
] as const;

describe('Retail Portal Permission catalog conformance (#332)', () => {
  const published = [...publishedOwnerFacts('RETAIL', scope, 'storefront-one')];

  it('lists exactly the entrypoints that require each code', () => {
    for (const { code, protectedEntrypoints } of RETAIL_PORTAL_PERMISSION_CATALOG) {
      const rowEnforced: readonly string[] = ROW_ENFORCED_RETAIL_ENTRYPOINTS.flatMap((enforcement) =>
        enforcement.code === code ? [enforcement.entrypoint] : [],
      );
      expect(
        rowEnforced.filter((entrypoint) => !registeredEntrypoints.has(entrypoint)),
        code,
      ).toEqual([]);
      const enforced = [
        ...rowEnforced,
        ...published.flatMap(([entrypoint, facts]) => (facts['retailPermission'] === code ? [entrypoint] : [])),
      ];
      expect(new Set<string>(protectedEntrypoints), code).toEqual(new Set(enforced));
      expect(protectedEntrypoints, code).toHaveLength(enforced.length);
    }
  });

  it('requires no code outside the catalog', () => {
    const codes = new Set<string>(RETAIL_PORTAL_PERMISSION_CATALOG.map(({ code }) => code));
    const required = published.flatMap(([, facts]) =>
      facts['retailPermission'] === undefined ? [] : [facts['retailPermission']],
    );
    expect(required.filter((code) => !codes.has(code) && code !== probeRequestedPermission)).toEqual([]);
  });

  it('declares an owning capability and evidence sensitivity for every code', () => {
    expect(
      RETAIL_PORTAL_PERMISSION_CATALOG.map(({ code, evidenceSensitivity, owningCapability }) => [
        code,
        owningCapability,
        evidenceSensitivity,
      ]).toSorted(([a], [b]) => String(a).localeCompare(String(b))),
    ).toEqual(
      [
        ['retail.profile.read', 'commerce.customer-context.profile', 'sensitive'],
        [
          'retail.settings.payment_term_preference.manage',
          'commerce.customer-context.customer-payment-terms',
          'sensitive',
        ],
        ['retail.address_book.use', 'commerce.customer-context.address-book', 'standard'],
        ['retail.address_book.manage', 'commerce.customer-context.address-book', 'sensitive'],
        ['retail.history.read', 'commerce.customer-context.history', 'sensitive'],
        ['retail.repeat_order', 'commerce.cart', 'standard'],
        ['retail.cart.read', 'commerce.cart', 'sensitive'],
        ['retail.cart.prepare', 'commerce.cart', 'standard'],
        ['retail.purchase.submit', 'commerce.checkout', 'critical'],
        ['retail.aftercare.read', 'commerce.claims', 'sensitive'],
        ['retail.claim.create', 'commerce.claims', 'sensitive'],
        ['retail.consent.manage', 'privacy.core', 'critical'],
        ['retail.notifications.manage', 'communications.core', 'standard'],
      ].toSorted(([a], [b]) => String(a).localeCompare(String(b))),
    );
  });

  it('leaves exactly the codes without an operation of this module unprotected', () => {
    expect(
      RETAIL_PORTAL_PERMISSION_CATALOG.flatMap(({ code, protectedEntrypoints }) =>
        protectedEntrypoints.length === 0 ? [code] : [],
      ).toSorted(),
    ).toEqual([
      'retail.aftercare.read',
      'retail.cart.prepare',
      'retail.cart.read',
      'retail.claim.create',
      'retail.notifications.manage',
      'retail.purchase.submit',
    ]);
  });
});

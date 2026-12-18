// @effect-diagnostics nodeBuiltinImport:off -- Migration contract reads checked-in Storefront Registry SQL; expires: 2027-03-31.
import { readFileSync } from 'node:fs';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'effect-rstest';
import {
  gatewayAssertionRedemptions,
  STOREFRONT_REGISTRY_SCHEMA_NAME,
  STOREFRONT_REGISTRY_TABLE_INVENTORY,
  STOREFRONT_REGISTRY_TABLES,
  storefrontAddressRevisions,
  storefrontApplicationRevisions,
  storefrontApplications,
  storefrontClientBindingRevisions,
  storefrontClientBindings,
  storefrontHostReservations,
  storefrontHostRevisions,
} from '../../src/database/schema.ts';

const GLOBAL_TABLE_NAMES = new Set(
  [gatewayAssertionRedemptions, storefrontHostReservations, storefrontHostRevisions].map(
    (table) => getTableConfig(table).name,
  ),
);
const isGlobalTable = (table: (typeof STOREFRONT_REGISTRY_TABLES)[number]) =>
  GLOBAL_TABLE_NAMES.has(getTableConfig(table).name);

describe('Storefront Registry database contract', () => {
  it('owns only the tenant application identity, immutable revisions, and owner generation', () => {
    const qualified = STOREFRONT_REGISTRY_TABLES.map((table) => {
      const config = getTableConfig(table);
      return `${config.schema}.${config.name}`;
    }).toSorted();
    expect(STOREFRONT_REGISTRY_SCHEMA_NAME).toBe('storefront_registry');
    expect(qualified).toEqual(
      STOREFRONT_REGISTRY_TABLE_INVENTORY.map((name) => `storefront_registry.${name}`).toSorted(),
    );
    // The replay-identity table is global pre-authentication state and intentionally has no Tenant column or RLS. The
    // host reservations are unique across every Tenant, so they too sit outside RLS and are reachable only through the
    // owner routines.
    for (const table of STOREFRONT_REGISTRY_TABLES.filter((candidate) => !isGlobalTable(candidate))) {
      const config = getTableConfig(table);
      expect(config.enableRLS).toBe(true);
      expect(config.columns.some(({ name, notNull }) => name === 'tenant_id' && notNull)).toBe(true);
    }
  });

  // The realized unique identity and the exact runtime grants are asserted against a migrated
  // database in tests/integration/gateway-assertion-redemption-postgres.test.ts, which also catches
  // a later migration that re-grants UPDATE. Only the declared global shape is left here.
  it('keeps gateway assertion replay identities global pre-authentication state', () => {
    const config = getTableConfig(gatewayAssertionRedemptions);
    expect(config.enableRLS).toBe(false);
    expect(config.columns.some(({ name }) => name === 'tenant_id')).toBe(false);
  });

  it('holds each host once across every Tenant and keeps its history append-only', () => {
    const reservation = getTableConfig(storefrontHostReservations);
    const revision = getTableConfig(storefrontHostRevisions);
    expect(reservation.enableRLS).toBe(false);
    expect(revision.enableRLS).toBe(false);
    expect(reservation.columns.find(({ name }) => name === 'host')?.primary).toBe(true);
    expect(revision.uniqueConstraints.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'storefront_registry_host_revisions_number_uk',
        'storefront_registry_host_revisions_invocation_uk',
      ]),
    );
  });

  it('enforces tenant application identity, immutable revision numbering, lifecycle, channels, and intervals', () => {
    const application = getTableConfig(storefrontApplications);
    const revision = getTableConfig(storefrontApplicationRevisions);
    expect(application.uniqueConstraints.map(({ name }) => name)).toContain(
      'storefront_registry_applications_app_id_uk',
    );
    expect(revision.uniqueConstraints.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'storefront_registry_revisions_number_uk',
        'storefront_registry_revisions_invocation_uk',
      ]),
    );
    expect(revision.checks.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'storefront_registry_revisions_channels_ck',
        'storefront_registry_revisions_lifecycle_ck',
        'storefront_registry_revisions_period_ck',
      ]),
    );
    expect(revision.foreignKeys.map((key) => key.getName())).toContain('storefront_registry_revisions_application_fk');
  });

  it('keeps one final client binding per Principal and one active client per application', () => {
    const binding = getTableConfig(storefrontClientBindings);
    const revision = getTableConfig(storefrontClientBindingRevisions);
    expect(binding.uniqueConstraints.map(({ name }) => name)).toContain(
      'storefront_registry_client_bindings_principal_uk',
    );
    expect(binding.indexes.map(({ config }) => config.name)).toContain(
      'storefront_registry_client_bindings_active_application_uk',
    );
    expect(binding.foreignKeys.map((key) => key.getName())).toContain(
      'storefront_registry_client_bindings_application_fk',
    );
    expect(binding.enableRLS).toBe(true);
    expect(revision.uniqueConstraints.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'storefront_registry_client_binding_revisions_number_uk',
        'storefront_registry_client_binding_revisions_invocation_uk',
      ]),
    );
    expect(revision.checks.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'storefront_registry_client_binding_revisions_lifecycle_ck',
        'storefront_registry_client_binding_revisions_entities_ck',
      ]),
    );
    expect(revision.enableRLS).toBe(true);
  });

  it('stores the scoped address journal without per-application consumer endpoints', () => {
    const journal = getTableConfig(storefrontAddressRevisions);
    expect(journal.foreignKeys.map((key) => key.getName())).toContain('storefront_address_application_fk');
    expect(journal.uniqueConstraints.map(({ name }) => name)).toContain('storefront_address_path_revision_uk');
    expect(journal.enableRLS).toBe(true);
    expect(STOREFRONT_REGISTRY_TABLE_INVENTORY).not.toContain('storefront_consumer_endpoints');
    expect(STOREFRONT_REGISTRY_TABLE_INVENTORY).not.toContain('storefront_consumer_endpoint_revisions');
  });

  it('publishes the client binding routines as least-privilege security definers over append-only history', () => {
    const migration = readFileSync(
      new URL('../../drizzle/20261202173656_storefront_client_binding_routines/migration.sql', import.meta.url),
      'utf-8',
    );
    for (const routine of [
      'register_storefront_client_binding',
      'revoke_storefront_client_binding',
      'read_storefront_client_binding',
    ]) {
      expect(migration).toContain(
        `grant execute on function storefront_registry.${routine}(uuid, jsonb) to ontos_runtime`,
      );
    }
    expect(migration).toContain('Storefront client binding revision history is append-only');
    expect(migration).toContain("'_tag', 'revision_conflict'");
    expect(migration).toContain("'_tag', 'principal_already_bound'");
    expect(migration).toContain("'_tag', 'application_already_bound'");
    expect(migration).toContain("'_tag', 'binding_revoked'");
    expect(migration).toContain('security definer');
    expect(migration).not.toMatch(/grant\s+(?:select|insert|update|delete)\s+on/iu);
  });

  it('publishes one least-privilege currentness routine over append-only history', () => {
    const migration = readFileSync(
      new URL('../../drizzle/20260922090000_storefront_registry_owner/migration.sql', import.meta.url),
      'utf-8',
    );
    expect(migration.match(/force row level security/gu)).toHaveLength(3);
    expect(migration).toContain('Storefront application revision history is append-only');
    expect(migration).toContain('storefront_registry.read_current_storefront_application');
    expect(migration).toContain('storefront_registry.register_storefront_application');
    expect(migration).toContain('storefront_registry.revise_storefront_application');
    expect(migration).toContain('for update');
    expect(migration).toContain("'_tag', 'revision_conflict'");
    expect(migration).toContain("v_current.lifecycle = 'RETIRED'");
    expect(migration).toContain(
      "p_tenant_id is distinct from nullif(current_setting('ontos.tenant_id', true), '')::uuid",
    );
    expect(migration).toContain('revoke all on all tables in schema storefront_registry from ontos_runtime');
    expect(migration).toContain(
      'grant execute on function storefront_registry.read_current_storefront_application(uuid, jsonb) to ontos_runtime',
    );
    expect(migration).toContain(
      'grant execute on function storefront_registry.register_storefront_application(uuid, jsonb) to ontos_runtime',
    );
    expect(migration).toContain(
      'grant execute on function storefront_registry.revise_storefront_application(uuid, jsonb) to ontos_runtime',
    );
    expect(migration).not.toMatch(/grant\s+(?:select|insert|update|delete)\s+on/iu);
  });

  it('publishes the Tenant registration list as one tenant-guarded, least-privilege owner routine', () => {
    const migration = readFileSync(
      new URL('../../drizzle/20261101175417_storefront-applications-read/migration.sql', import.meta.url),
      'utf-8',
    );
    expect(migration).toContain('create or replace function storefront_registry.read_storefront_applications(');
    expect(migration).toContain('security definer');
    expect(migration).toContain('set search_path = pg_catalog, pg_temp');
    expect(migration).toContain(
      "p_tenant_id is distinct from nullif(current_setting('ontos.tenant_id', true), '')::uuid",
    );
    expect(migration).toContain('revision.revision_number = application.current_revision');
    expect(migration).toContain('\'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"\'');
    expect(migration).toContain(
      'revoke all on function storefront_registry.read_storefront_applications(uuid, jsonb) from public',
    );
    expect(migration).toContain(
      'grant execute on function storefront_registry.read_storefront_applications(uuid, jsonb) to ontos_runtime',
    );
    expect(migration).not.toMatch(/grant\s+(?:select|insert|update|delete)\s+on/iu);
  });
});

import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { CoreDatabase } from '../../src/db/client.ts';
import { DatabaseIdentityEnrollmentContext } from '../../src/db/database-identities.ts';
import {
  reconcileReleaseStaffSearch,
  releaseStaffSearchFailures,
  releaseStaffSearchLines,
} from '../../src/install/release-staff-search.ts';
import { makeTestDatabase } from '../support/database.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';

/*
 * The release step of OntOS Search staff units on a scripted connection: every active Tenant with a module state is
 * reconciled with the release's composition in its own transaction under a system scope, one report per Tenant. A
 * Tenant that cannot be reconciled is reported as failed without stopping the others, and the step's failures name
 * it, so the deploy fails loudly.
 */

const reconciled = '10000000-0000-4000-8000-0000000000b1';
const vanished = '10000000-0000-4000-8000-0000000000b2';
const RELEASE_TENANTS = 'select distinct "core"."tenant_module_states"."tenant_id"';
const TENANT_LOCK = 'from "core"."tenants"';

const scriptedRelease = Effect.gen(function* scriptedRelease() {
  let settingTenant = '';
  const executor = yield* makeTestDatabase((statement, params) => {
    if (statement.startsWith(RELEASE_TENANTS)) {
      return Effect.succeed([{ tenantId: reconciled }, { tenantId: vanished }]);
    }
    if (statement.includes('set_config')) {
      settingTenant = String(params[0]);
      return Effect.succeed([{ legal_entity_id: '', role: 'ontos_runtime', tenant_id: settingTenant }]);
    }
    if (statement.includes("current_setting('ontos.tenant_id'")) {
      return Effect.succeed([{ legal_entity_id: '', role: 'ontos_runtime', tenant_id: settingTenant }]);
    }
    if (statement.includes(TENANT_LOCK) && statement.includes('for update')) {
      // The second Tenant was removed after the states were read: its reconciliation refuses it.
      return Effect.succeed(settingTenant === reconciled ? [{ tenantId: reconciled }] : []);
    }
    return Effect.succeed([]);
  });
  return { executor };
});

it.effect('reconciles each active Tenant in its own transaction and reports one line per Tenant', () =>
  Effect.gen(function* releaseReport() {
    const database = yield* scriptedRelease;
    const run = reconcileReleaseStaffSearch({ contracts: [] }).pipe(
      Effect.provideService(CoreDatabase, database),
      Effect.provideService(DatabaseIdentityEnrollmentContext, FIXTURE_DATABASE_IDENTITY_ENROLLMENT),
    );
    const report = yield* run;
    expect(report).toEqual([
      { tenantId: reconciled, unbuilt: 0 },
      { failure: 'TenantModuleStateTenantMissingError', tenantId: vanished, unbuilt: 0 },
    ]);
    expect(releaseStaffSearchLines(report)).toEqual([
      `[release-staff-search] tenant ${reconciled}: staff search units reconciled, 0 left to their first build`,
      `[release-staff-search] tenant ${vanished}: STAFF SEARCH RECONCILE FAILED (TenantModuleStateTenantMissingError)`,
    ]);
    expect(releaseStaffSearchFailures(report)).toEqual([vanished]);
    // Idempotent: a second run of the same release reports the same.
    expect(yield* run).toEqual(report);
  }),
);

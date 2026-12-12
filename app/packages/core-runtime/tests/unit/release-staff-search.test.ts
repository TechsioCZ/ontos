import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { CoreDatabase } from '../../src/db/client.ts';
import { DatabaseIdentityEnrollmentContext } from '../../src/db/database-identities.ts';
import {
  buildReleaseStaffSearch,
  reconcileReleaseStaffSearch,
  releaseStaffSearchFailures,
  releaseStaffSearchLines,
} from '../../src/install/release-staff-search.ts';
import type { ReleaseStaffSearchTenant } from '../../src/install/release-staff-search.ts';
import {
  STAFF_SEARCH_COMPOSITION_ARTIFACT_PATH,
  StaffSearchCompositionArtifactSchema,
  staffSearchCompositionOf,
} from '../../src/install/staff-search-composition-artifact.ts';
import { makeTestDatabase } from '../support/database.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';

/*
 * The release step of OntOS Search staff units on a scripted connection: every active Tenant with a module state is
 * reconciled with the release's composition in its own transaction under a system scope, one report per Tenant. A
 * Tenant that cannot be reconciled is reported as failed without stopping the others, and the step's failures name
 * it, so the deploy fails loudly. An owner without a process of its own has the units the reconciliation left unbuilt
 * built right after, Tenant by Tenant, and only those.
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
      { built: [], tenantId: reconciled, unbuilt: [] },
      { built: [], failure: 'TenantModuleStateTenantMissingError', tenantId: vanished, unbuilt: [] },
    ]);
    expect(releaseStaffSearchLines(report)).toEqual([
      `[release-staff-search] tenant ${reconciled}: staff search units reconciled, built none, 0 left to their owners' first builds`,
      `[release-staff-search] tenant ${vanished}: STAFF SEARCH RELEASE FAILED (TenantModuleStateTenantMissingError)`,
    ]);
    expect(releaseStaffSearchFailures(report)).toEqual([vanished]);
    // Idempotent: a second run of the same release reports the same.
    expect(yield* run).toEqual(report);
  }),
);

class BuildRefused extends Schema.TaggedError<BuildRefused>()('BuildRefused', {}) {}

it.effect('builds only the modules a Tenant left unbuilt and reports a failed build as that Tenant failing', () =>
  Effect.gen(function* releaseFirstBuilds() {
    const unbuiltTenant = '10000000-0000-4000-8000-0000000000c1';
    const builtTenant = '10000000-0000-4000-8000-0000000000c2';
    const refusedTenant = '10000000-0000-4000-8000-0000000000c3';
    const assortment = 'commerce.assortment';
    const reconciledReport: readonly ReleaseStaffSearchTenant[] = [
      { built: [], tenantId: unbuiltTenant, unbuilt: [assortment, assortment, 'party.registry'] },
      { built: [], tenantId: builtTenant, unbuilt: ['party.registry'] },
      { built: [], tenantId: refusedTenant, unbuilt: [assortment] },
      { built: [], failure: 'TenantModuleStateTenantMissingError', tenantId: vanished, unbuilt: [] },
    ];
    const builds: string[] = [];
    const report = yield* buildReleaseStaffSearch(reconciledReport, [
      {
        build: (tenantId) =>
          Effect.sync(() => builds.push(tenantId)).pipe(
            Effect.flatMap(() => (tenantId === refusedTenant ? Effect.fail(new BuildRefused()) : Effect.void)),
          ),
        moduleKey: assortment,
      },
    ]);
    expect(builds).toEqual([unbuiltTenant, refusedTenant]);
    expect(report).toEqual([
      { built: [assortment], tenantId: unbuiltTenant, unbuilt: ['party.registry'] },
      { built: [], tenantId: builtTenant, unbuilt: ['party.registry'] },
      {
        built: [],
        failure: 'commerce.assortment first build: BuildRefused',
        tenantId: refusedTenant,
        unbuilt: [assortment],
      },
      { built: [], failure: 'TenantModuleStateTenantMissingError', tenantId: vanished, unbuilt: [] },
    ]);
    expect(releaseStaffSearchLines(report)[0]).toBe(
      `[release-staff-search] tenant ${unbuiltTenant}: staff search units reconciled, built commerce.assortment, 1 left to their owners' first builds`,
    );
    expect(releaseStaffSearchFailures(report)).toEqual([refusedTenant, vanished]);
  }),
);

it.layer(NodeServices.layer)('the shipped staff search composition', (suite) => {
  suite.effect('decodes into the composition the release step reconciles with', () =>
    Effect.gen(function* shippedComposition() {
      const fileSystem = yield* FileSystem.FileSystem;
      const source = yield* fileSystem.readFileString(
        new URL(`../../../../${STAFF_SEARCH_COMPOSITION_ARTIFACT_PATH}`, import.meta.url).pathname,
      );
      const artifact = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(StaffSearchCompositionArtifactSchema))(
        source,
      );
      const modules = staffSearchCompositionOf(artifact).contracts.map(({ manifest }) => manifest.module.id);
      expect(modules).toContain('commerce.assortment');
      expect(modules).toContain('party.registry');
    }),
  );
});

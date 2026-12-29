import { Cause, Effect, Exit, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { STRUCTURED_CORPUS_KINDS } from '../../src/db/schema.ts';
import { decodeOntosModuleDeploymentContract } from '../../src/modules/manifest.ts';
import type { OntosStaffSearchRegistrationSchema } from '../../src/modules/manifest.ts';
import type { TenantModuleState } from '../../src/modules/tenant-module-state-service.ts';
import { reconcileTenantStaffSearch } from '../../src/modules/tenant-module-state-service.ts';
import { TenantModuleStateTenantMissingError } from '../../src/modules/tenant-module-state-errors.ts';
import { coreSearchStaffRegistrationFingerprint } from '../../src/search/foundation/contracts.ts';
import { ontosSearchCorpusDeployment } from '../../src/search/foundation/staff-corpus.ts';
import { makeModuleContractFixture } from '../../src/testing/module-contract.ts';
import { makeTestDatabase } from '../support/database.ts';

/**
 * The governed side of decision 3 on a scripted connection: the install and release reconciliation takes
 * the tenant lock first, reads the tenant's module states, and reconciles every module that has a state or
 * registers staff search: an active module with its complete installed registrations, every other module
 * (inactive, or a former contributor without a state) with none, so its units are withdrawn.
 */

const tenantId = '10000000-0000-4000-8000-0000000000a1';
const [, STAFF_CORPUS] = STRUCTURED_CORPUS_KINDS;
const TENANT_LOCK = 'from "core"."tenants"';
const MODULE_STATES = 'from "core"."tenant_module_states"';
const SCOPES = 'from "core"."search_structured_scopes"';
const UNITS = 'from "core"."search_structured_units"';

/** The governed LIST read binding of a staff search unit, as a deployment contract publishes it. */
type PublishedListRead = NonNullable<(typeof OntosStaffSearchRegistrationSchema.Encoded)['listRead']>;

/** A contributing module whose one unit binds no list read (never admitted as indexed), or the given one. */
const contributor = (moduleId: string, listRead?: PublishedListRead) => {
  const fixture = makeModuleContractFixture({ appId: moduleId.replaceAll('.', '-'), moduleId });
  const registration = {
    declaration: {
      dimensions: [],
      exactLookup: true,
      fieldGrantsInexpressible: false,
      legalEntityScope: 'forbidden',
      searchable: true,
    },
    fields: { body: [], identifiers: [], secondary: [], title: 'name' },
    unit: { moduleId, resourceType: `${moduleId}.record`, writerModuleKey: moduleId },
  };
  return decodeOntosModuleDeploymentContract({
    ...fixture,
    manifest: {
      ...fixture.manifest,
      publicSurface: {
        ...fixture.manifest.publicSurface,
        resourceTypes: [
          {
            capabilities: {
              graphVisible: false,
              linkable: false,
              mediaAttachable: false,
              searchable: true,
              timelineVisible: false,
            },
            description: 'A record',
            key: `${moduleId}.record`,
            label: 'Record',
            owningModuleId: moduleId,
          },
        ],
        staffSearch: [listRead === undefined ? registration : Object.assign(registration, { listRead })],
      },
    },
  });
};

const composition = { contracts: [contributor('billing.invoice'), contributor('property.registry')] };

const scriptedTenant = (tenantExists: boolean) =>
  Effect.gen(function* makeScriptedTenant() {
    const { binding, generationKey } = yield* ontosSearchCorpusDeployment(tenantId);
    const statements: { readonly params: readonly unknown[]; readonly statement: string }[] = [];
    const executor = yield* makeTestDatabase((statement, params) => {
      statements.push({ params, statement });
      if (statement.includes(TENANT_LOCK)) {
        return Effect.succeed(tenantExists ? [{ tenantId }] : []);
      }
      if (statement.includes(MODULE_STATES)) {
        return Effect.succeed([
          { moduleKey: 'core.shell', state: 'active' },
          { moduleKey: 'property.registry', state: 'active' },
          { moduleKey: 'projects.core', state: 'inactive' },
        ]);
      }
      if (statement.includes(SCOPES)) {
        return Effect.succeed([
          { corpusKind: STAFF_CORPUS, generationKey, profileFingerprint: binding.fingerprint, scopeId: '7' },
        ]);
      }
      return Effect.succeed([]);
    });
    return { executor, statements };
  });

it.effect('reconciles every module with a state or a registration, under the tenant lock taken first', () =>
  Effect.gen(function* reconcileEveryModule() {
    const { executor, statements } = yield* scriptedTenant(true);
    const rebuild = yield* executor.transaction((transaction) =>
      reconcileTenantStaffSearch(transaction, { composition, tenantId }),
    );
    expect(rebuild).toEqual([]);
    const [lock, states] = statements.filter(({ statement }) => !/^(?:begin|commit)/iu.test(statement));
    expect(lock?.statement).toContain(TENANT_LOCK);
    expect(lock?.statement).toMatch(/for update/iu);
    expect(states?.statement).toContain(MODULE_STATES);
    // One reconciliation per module, in module order: the states and the registered former contributor.
    const reconciled = statements
      .filter(({ statement }) => statement.includes(UNITS))
      .map(({ params }) => params.find((value) => Schema.is(Schema.String)(value) && value.includes('.')));
    expect(reconciled).toEqual(['billing.invoice', 'core.shell', 'projects.core', 'property.registry']);
    // No unit is admitted (no list read binds them), so nothing is provisioned as indexed.
    expect(statements.some(({ statement }) => /^insert into "core"."search_structured_units"/iu.test(statement))).toBe(
      false,
    );
  }),
);

it.effect('refuses a tenant that does not exist before reading a module state or a unit', () =>
  Effect.gen(function* refuseMissingTenant() {
    const { executor, statements } = yield* scriptedTenant(false);
    const exit = yield* Effect.exit(
      executor.transaction((transaction) => reconcileTenantStaffSearch(transaction, { composition, tenantId })),
    );
    expect(Exit.isFailure(exit) && exit.cause.pipe(Cause.squash, Schema.is(TenantModuleStateTenantMissingError))).toBe(
      true,
    );
    expect(statements.some(({ statement }) => statement.includes(MODULE_STATES) || statement.includes(UNITS))).toBe(
      false,
    );
  }),
);

/** The one unit of an indexed contributor, bound to its own governed LIST read of the record. */
const indexedContributor = contributor('property.registry', {
  accessDeclaration: {
    key: 'property.registry.record.list',
    kind: 'read',
    modes: ['run'],
    placement: { group: 'property', level: 'basic' },
    risk: 'routine',
    selectors: [],
  },
  accessFieldGroups: [],
  fieldGates: [{ field: 'name', gates: [] }],
  readKey: 'property.registry.api.records',
});

const DELETE_UNIT = /^delete from "core"."search_structured_units"/iu;
const INSERT_UNIT = /^insert into "core"."search_structured_units"/iu;

/** A tenant whose indexed Property Registry unit is served, with the module in `state`. */
const servedTenant = (state: TenantModuleState) =>
  Effect.gen(function* makeServedTenant() {
    const { binding, generationKey } = yield* ontosSearchCorpusDeployment(tenantId);
    const [registration] = indexedContributor.manifest.publicSurface.staffSearch ?? [];
    const registrationFingerprint =
      registration === undefined ? '' : coreSearchStaffRegistrationFingerprint(registration, binding.fingerprint);
    const statements: string[] = [];
    const executor = yield* makeTestDatabase((statement) => {
      statements.push(statement);
      if (statement.includes(TENANT_LOCK)) {
        return Effect.succeed([{ tenantId }]);
      }
      if (statement.includes(MODULE_STATES)) {
        return Effect.succeed([{ moduleKey: 'property.registry', state }]);
      }
      if (statement.includes(SCOPES)) {
        return Effect.succeed([
          { corpusKind: STAFF_CORPUS, generationKey, profileFingerprint: binding.fingerprint, scopeId: '7' },
        ]);
      }
      if (/^select/iu.test(statement) && statement.includes(UNITS)) {
        return Effect.succeed([
          {
            registrationFingerprint,
            servingEpoch: '3',
            sourceResourceType: 'property.registry.record',
            unitId: '11',
            writerModuleKey: 'property.registry',
          },
        ]);
      }
      return Effect.succeed([]);
    });
    const rebuild = yield* executor.transaction((transaction) =>
      reconcileTenantStaffSearch(transaction, { composition: { contracts: [indexedContributor] }, tenantId }),
    );
    return { rebuild, statements };
  });

it.effect('keeps a served unit with its epochs while the module state admits reads, and withdraws it otherwise', () =>
  Effect.gen(function* readAdmittingStatesKeepUnits() {
    // Active, then read only or deprecated, then active again: the unit and its serving epoch stay.
    for (const state of ['active', 'read_only', 'deprecated'] as const) {
      const { rebuild, statements } = yield* servedTenant(state);
      expect(statements.some((statement) => DELETE_UNIT.test(statement) || INSERT_UNIT.test(statement))).toBe(false);
      expect(rebuild).toEqual([]);
    }
    // A state that denies reads withdraws the unit: nothing of it is written or served.
    for (const state of ['inactive', 'suspended', 'quarantined'] as const) {
      const { statements } = yield* servedTenant(state);
      expect(statements.some((statement) => DELETE_UNIT.test(statement))).toBe(true);
      expect(statements.some((statement) => INSERT_UNIT.test(statement))).toBe(false);
    }
  }),
);

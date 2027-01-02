import { fileURLToPath } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import { Effect, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { compileFullAccessRole } from '@app/core-runtime/access/bootstrap';
import { buildAccessCatalogRelease } from '@app/core-runtime/access/catalog';
import { ModuleKeySchema, RoleTemplateKeySchema } from '@app/core-runtime/access/ids';

import { bootstrapDemoPermissionContexts } from '../demo/reset-permissions.mts';
import { akrosDemoLegalEntityId, demoId, demoLegalEntityId, demoTenantId } from '../demo/fixture-ids.mts';

import { readAccessCatalogArtifact } from '../authorization-catalog-artifact.mts';
import { policyReleaseEntries, policyRoleCellRows } from '../demo/access-policy.mts';
import {
  akrosSeoRole,
  crmAssignCapability,
  crmDemoRoles,
  crmReadCapability,
  crmWriteCapability,
  demoModuleIds,
  demoShellRoutingRole,
  demoShellRoutingRoleKey,
  demoTenantMemberships,
  eshopDemoRoles,
  facilityPersonalAgendaCapability,
  pipelineEntrustCapability,
  pipelineReadCapability,
  pipelineSearchCapability,
  pipelineWriteCapability,
  partyHumanReaderKeys,
  tenantModuleTargetCapability,
  reviewedDemoAssignments,
  siamparkRentalPersonas,
  tenantAdministratorCrmRole,
  tenantAdministratorPipelineRole,
} from '../demo/permissions.mts';

const releaseEntries = Effect.gen(function* demoReleaseEntries() {
  const modules = yield* readAccessCatalogArtifact(fileURLToPath(new URL('../..', import.meta.url)));
  const release = policyReleaseEntries(modules, demoModuleIds);
  expect(Result.isSuccess(release)).toBe(true);
  return yield* Effect.fromResult(release);
});
const retiredPurposeKeys = new Set([
  'party.registry.crm-client-party.create',
  'party.registry.crm-client-intake-review.read',
]);

const routingBootstrapFixtureCase = Effect.gen(function* routingBootstrapFixture() {
  const modules = yield* readAccessCatalogArtifact(fileURLToPath(new URL('../..', import.meta.url)));
  let sawDemo = false;
  yield* bootstrapDemoPermissionContexts(modules, (context) =>
    Effect.sync(() => {
      for (const role of context.access.roles) {
        expect(role.cells.some(({ capabilityKey }) => retiredPurposeKeys.has(capabilityKey))).toBe(false);
      }
      if (context.tenant.tenantId !== demoTenantId) {
        return;
      }
      for (const assignment of context.access.assignments) {
        expect(Schema.is(RoleTemplateKeySchema)(assignment.roleKey), assignment.roleKey).toBe(true);
        if (assignment.legalEntityId === undefined) {
          expect(assignment).not.toHaveProperty('legalEntityId');
        }
        expect(
          context.access.memberships.some(
            ({ legalEntityId, principalId }) =>
              principalId === assignment.principalId && legalEntityId === assignment.legalEntityId,
          ),
          assignment.roleKey,
        ).toBe(true);
      }
      sawDemo = true;
      const role = context.access.roles.find(({ key }) => key === demoShellRoutingRoleKey);
      expect(role?.legalEntityId).toBeUndefined();
      expect(role?.cells).toEqual([{ capabilityKey: tenantModuleTargetCapability, mode: 'run', selector: 'all' }]);
      for (const { principalId } of demoTenantMemberships) {
        expect(context.access.assignments).toContainEqual({ principalId, roleKey: demoShellRoutingRoleKey });
        expect(context.access.memberships).toContainEqual({ kind: 'member', principalId });
      }
      expect(context.accounts.some(({ authUserId }) => authUserId.startsWith('demo-warmup-'))).toBe(false);
    }),
  );
  expect(sawDemo).toBe(true);
});

const localBootstrapFixtureCase = Effect.gen(function* localBootstrapFixture() {
  const modules = yield* readAccessCatalogArtifact(fileURLToPath(new URL('../..', import.meta.url)));
  const baseline = yield* bootstrapDemoPermissionContexts(modules, () => Effect.void);
  const principalId = demoId('local-demo.principal', 'operator');
  let active: readonly string[] = [];
  const local = yield* bootstrapDemoPermissionContexts(
    modules,
    (context) =>
      Effect.sync(() => {
        if (context.tenant.tenantId === demoTenantId) {
          active = context.modules.map(({ moduleId }) => moduleId);
        }
      }),
    ['commerce.catalog', 'commerce.availability'],
  );
  expect(active).toEqual(expect.arrayContaining(['commerce.catalog', 'commerce.availability']));
  expect(local.roles.filter(({ key }) => !key.startsWith('local-demo-'))).toEqual(baseline.roles);
  expect(local.workloads).toEqual(baseline.workloads);
  expect(local.memberships).toContainEqual({
    kind: 'access_admin',
    legalEntityId: akrosDemoLegalEntityId,
    principalId,
  });
  const assignment = local.assignments.find(
    (row) => row.principalId === principalId && row.legalEntityId === akrosDemoLegalEntityId,
  );
  expect(local.roles.find(({ key }) => key === assignment?.roleKey)?.cells).toContainEqual({
    capabilityKey: 'commerce.catalog.product.create',
    mode: 'run',
    selector: 'all',
  });
});

it.layer(NodeServices.layer)((suite) => {
  suite.effect(
    'lets AKROS staff manage company invitations without giving the shop role internal bootstrap authority',
    () =>
      Effect.gen(function* companyAccessCells() {
        const modules = yield* readAccessCatalogArtifact(fileURLToPath(new URL('../..', import.meta.url)));
        const release = yield* Effect.fromResult(
          buildAccessCatalogRelease({
            installedModuleKeys: modules.map(({ moduleId }) => ModuleKeySchema.make(moduleId)),
            modules,
            publishedAt: new Date(0),
          }),
        );
        const owner = yield* Effect.fromResult(compileFullAccessRole(release));
        const shop = yield* Effect.fromResult(policyRoleCellRows(eshopDemoRoles.akrosAdmin, release.entries));
        for (const cells of [
          shop,
          owner.cells.map(({ capabilityKey, mode, selector }) => ({ capabilityKey, mode, selector: selector._tag })),
        ]) {
          const runnable = cells.filter(({ mode, selector }) => mode === 'run' && selector === 'all');
          expect(runnable.map(({ capabilityKey }) => capabilityKey)).toEqual(
            expect.arrayContaining([
              'commerce.customer-context.counterparty-purchasing-profile.create',
              'commerce.customer-context.counterparty-commerce-access.list',
              'commerce.customer-context.counterparty-commerce-access.revoke',
              'commerce.customer-context.counterparty-access-invitation.create',
              'party.registry.contact-point.read',
              'party.registry.contact-point-value.read',
            ]),
          );
        }
        expect(shop.map(({ capabilityKey }) => capabilityKey)).not.toContain(
          'commerce.customer-context.counterparty-access-administrator.bootstrap',
        );
      }),
  );

  suite.effect('AKROS SEO publishes content without order, customer, payment or access authority', () =>
    Effect.gen(function* seoCells() {
      const modules = yield* readAccessCatalogArtifact(fileURLToPath(new URL('../..', import.meta.url)));
      const catalog = yield* Effect.fromResult(
        policyReleaseEntries(modules, [...demoModuleIds, ...Object.keys(akrosSeoRole.modules)]),
      );
      const cells = yield* Effect.fromResult(policyRoleCellRows(akrosSeoRole, catalog));
      expect(cells.every(({ mode, selector }) => mode === 'run' && selector === 'all')).toBe(true);
      const keys = cells.map(({ capabilityKey }) => capabilityKey);
      expect(keys).toContain('commerce.content.publication.publish');
      expect(keys).toContain('commerce.content.article-image.read');
      expect(keys).toContain('commerce.catalog.product-detail.read');
      for (const key of keys) {
        expect(key).not.toMatch(/order|customer|payment|access-admin/u);
        expect(
          key.startsWith('commerce.content.') ||
            key === tenantModuleTargetCapability ||
            (key.startsWith('commerce.catalog.') && (key.endsWith('.read') || key.endsWith('.view'))),
        ).toBe(true);
      }
    }),
  );

  suite.effect('compiles every reviewed demo assignment against the actual generated catalog', () =>
    Effect.gen(function* compiledAssignments() {
      const catalog = yield* releaseEntries;
      for (const { role, roleKey } of reviewedDemoAssignments()) {
        const compiled = policyRoleCellRows(role, catalog, role.actorKind ?? 'human');
        expect(
          Result.isSuccess(compiled),
          Result.isFailure(compiled) ? `${roleKey}: ${compiled.failure}` : roleKey,
        ).toBe(true);
      }
    }),
  );

  suite.effect('pins exact CRM cells without unioning broader module grants', () =>
    Effect.gen(function* exactCrmCells() {
      const catalog = yield* releaseEntries;
      for (const [role, selector, write, assign] of [
        [crmDemoRoles.crmAdmin, 'all', true, true],
        [crmDemoRoles.crmManager, 'all', true, true],
        [tenantAdministratorCrmRole, 'all', true, true],
        [crmDemoRoles.crmRep, 'assigned', true, false],
        [siamparkRentalPersonas[3].role, 'entrusted', false, false],
      ] as const) {
        const cells = yield* Effect.fromResult(policyRoleCellRows(role, catalog));
        expect(cells.filter(({ capabilityKey }) => capabilityKey === crmReadCapability)).toEqual([
          { capabilityKey: crmReadCapability, mode: 'run', selector },
        ]);
        expect(cells.some(({ capabilityKey }) => capabilityKey === crmWriteCapability)).toBe(write);
        expect(cells.some(({ capabilityKey }) => capabilityKey === crmAssignCapability)).toBe(assign);
        expect(cells.some(({ capabilityKey }) => capabilityKey === 'demo.crm.navigation-clients.read')).toBe(true);
        expect(cells.some(({ capabilityKey }) => capabilityKey === 'demo.crm.page-clients.read')).toBe(true);
      }
    }),
  );

  suite.effect('keeps facility restricted reads out of the external operational role', () =>
    Effect.gen(function* exactFacilityCells() {
      const catalog = yield* releaseEntries;
      expect(catalog.find(({ key }) => key === facilityPersonalAgendaCapability)?.modes).toEqual(['run', 'propose']);
      for (const [index, persona] of siamparkRentalPersonas.entries()) {
        const cells = yield* Effect.fromResult(policyRoleCellRows(persona.role, catalog));
        const keys = cells.map(({ capabilityKey }) => capabilityKey);
        expect(keys).toContain('facility.operations.api-records.read');
        expect(keys).toContain('facility.operations.navigation-agenda.read');
        expect(keys.includes('facility.operations.records-restricted.read')).toBe(index !== 3);
        expect(keys.includes('facility.operations.apply-command.write')).toBe(index !== 3);
        if (index === 3) {
          expect(cells.filter(({ capabilityKey }) => capabilityKey === facilityPersonalAgendaCapability)).toEqual([
            { capabilityKey: facilityPersonalAgendaCapability, mode: 'run', selector: 'all' },
          ]);
          expect(cells.some(({ mode }) => mode === 'approve')).toBe(false);
        }
      }
    }),
  );

  suite.effect('pins pipeline ENTRUSTED reads and keeps entrustment assignment off ordinary writers', () =>
    Effect.gen(function* exactPipelineCells() {
      const catalog = yield* releaseEntries;
      for (const [role, selector, write, assign] of [
        [siamparkRentalPersonas[0].role, 'all', true, true],
        [siamparkRentalPersonas[1].role, 'all', true, false],
        [siamparkRentalPersonas[4].role, 'all', true, false],
        [siamparkRentalPersonas[3].role, 'entrusted', false, false],
        [tenantAdministratorPipelineRole, 'all', true, true],
      ] as const) {
        const cells = yield* Effect.fromResult(policyRoleCellRows(role, catalog));
        expect(cells.filter(({ capabilityKey }) => capabilityKey === pipelineReadCapability)).toEqual([
          { capabilityKey: pipelineReadCapability, mode: 'run', selector },
        ]);
        expect(cells.some(({ capabilityKey }) => capabilityKey === pipelineWriteCapability)).toBe(write);
        expect(cells.some(({ capabilityKey }) => capabilityKey === pipelineEntrustCapability)).toBe(assign);
        if (selector === 'entrusted') {
          expect(cells.some(({ capabilityKey }) => capabilityKey === pipelineSearchCapability)).toBe(false);
        }
      }
    }),
  );

  suite.effect('does not turn purpose-only intake into a human or machine Role in the published catalog', () =>
    Effect.gen(function* noIntakeRoleCells() {
      const catalog = yield* releaseEntries;
      expect(catalog.some(({ key }) => retiredPurposeKeys.has(key))).toBe(false);
      const workloadOnlyKeys = new Set(['demo.crm.api.pending-client-intake', 'demo.crm.intake-client-party']);
      expect(catalog.some(({ key }) => workloadOnlyKeys.has(key))).toBe(false);
      for (const { role } of reviewedDemoAssignments()) {
        const cells = yield* Effect.fromResult(policyRoleCellRows(role, catalog));
        expect(
          cells.some(
            ({ capabilityKey }) => retiredPurposeKeys.has(capabilityKey) || workloadOnlyKeys.has(capabilityKey),
          ),
        ).toBe(false);
        if (role.modules['party.registry'] === 'read') {
          const partyCells = cells.filter(({ capabilityKey }) => capabilityKey.startsWith('party.registry.'));
          expect(partyCells.map(({ capabilityKey }) => capabilityKey).toSorted()).toEqual(
            [...partyHumanReaderKeys].toSorted(),
          );
          expect(partyCells.every(({ mode }) => mode === 'run')).toBe(true);
        }
      }
    }),
  );

  suite.effect('keeps generic Party Create but no retired purpose cells in the unchanged full-owner compiler', () =>
    Effect.gen(function* actualFullOwnerCatalog() {
      const modules = yield* readAccessCatalogArtifact(fileURLToPath(new URL('../..', import.meta.url)));
      const release = yield* Effect.fromResult(
        buildAccessCatalogRelease({
          installedModuleKeys: modules.map(({ moduleId }) => ModuleKeySchema.make(moduleId)),
          modules,
          publishedAt: new Date(0),
        }),
      );
      expect(release.entries.some(({ key }) => retiredPurposeKeys.has(key))).toBe(false);
      const owner = yield* Effect.fromResult(compileFullAccessRole(release));
      expect(owner.cells.some(({ capabilityKey }) => retiredPurposeKeys.has(capabilityKey))).toBe(false);
      expect(owner.cells.some(({ capabilityKey }) => capabilityKey === 'party.registry.party.create')).toBe(true);
    }),
  );

  suite.effect('gives the right to act as a customer to no full owner and no demo role', () =>
    Effect.gen(function* actAsCustomerCells() {
      const key = 'commerce.customer-context.customer-session.act-as-customer';
      const modules = yield* readAccessCatalogArtifact(fileURLToPath(new URL('../..', import.meta.url)));
      const release = yield* Effect.fromResult(
        buildAccessCatalogRelease({
          installedModuleKeys: modules.map(({ moduleId }) => ModuleKeySchema.make(moduleId)),
          modules,
          publishedAt: new Date(0),
        }),
      );
      expect(release.entries.find((entry) => entry.key === key)).toMatchObject({
        explicitGrantOnly: true,
        kind: 'action',
        risk: 'critical',
      });
      const owner = yield* Effect.fromResult(compileFullAccessRole(release));
      expect(owner.cells.map(({ capabilityKey }) => capabilityKey)).not.toContain(key);
      const roles: { readonly cells: readonly { readonly capabilityKey: string }[] }[] = [];
      yield* bootstrapDemoPermissionContexts(modules, ({ access }) => Effect.sync(() => roles.push(...access.roles)));
      const granted = roles.flatMap(({ cells }) => cells.map(({ capabilityKey }) => capabilityKey));
      // Some demo roles write the whole module, so the key would be among theirs without the exclusion.
      expect(granted).toContain('commerce.customer-context.customer-profile.archive');
      expect(granted).not.toContain(key);
    }),
  );

  suite.effect('lets the accountant read and work the Tasks assigned to her in Obchodní firma', () =>
    Effect.gen(function* accountantTaskCells() {
      const catalog = yield* releaseEntries;
      const accounting = reviewedDemoAssignments().filter(({ roleKey }) => roleKey === 'accounting');
      expect(accounting.map(({ legalEntityId }) => legalEntityId)).toEqual([demoLegalEntityId]);
      for (const { role } of accounting) {
        const cells = yield* Effect.fromResult(policyRoleCellRows(role, catalog));
        for (const capabilityKey of ['work.tasks.api-records.read', 'work.tasks.apply-command.write']) {
          expect(cells).toContainEqual({ capabilityKey, mode: 'run', selector: 'all' });
        }
      }
    }),
  );

  suite.effect('grants the exact Shell routing cell in tenant scope to every reviewed demo person', () =>
    Effect.gen(function* tenantRoutingCells() {
      const catalog = yield* releaseEntries;
      expect(yield* Effect.fromResult(policyRoleCellRows(demoShellRoutingRole, catalog))).toEqual([
        { capabilityKey: tenantModuleTargetCapability, mode: 'run', selector: 'all' },
      ]);
      const assignments = reviewedDemoAssignments().filter(({ roleKey }) => roleKey === demoShellRoutingRoleKey);
      expect(new Set(assignments.map(({ principalId }) => principalId))).toEqual(
        new Set(demoTenantMemberships.map(({ principalId }) => principalId)),
      );
      expect(assignments.every(({ legalEntityId }) => legalEntityId === undefined)).toBe(true);
    }),
  );

  suite.effect(
    'carries routing Roles, tenant memberships and assignments through the production demo fixture port',
    () => routingBootstrapFixtureCase,
  );

  suite.effect(
    'installs API-only owners and grants catalog writes to the local operator without widening reviewed roles',
    () => localBootstrapFixtureCase,
  );
});

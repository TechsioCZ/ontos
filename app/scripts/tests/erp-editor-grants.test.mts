import { fileURLToPath } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import { ConfigProvider, Effect, Exit, Layer, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { buildAccessCatalogRelease } from '../../packages/core-runtime/src/access/catalog/release.ts';
import type { ScopeProjectionIntent } from '../../packages/core-runtime/src/access/compiler/intent.ts';
import {
  assignmentObjectId,
  capabilityObjectId,
  grantObjectId,
  installationObjectId,
  roleBindingObjectId,
} from '../../packages/core-runtime/src/access/compiler/object-id.ts';
import { planAccessProjection } from '../../packages/core-runtime/src/access/compiler/plan.ts';
import {
  AccessOperationIdSchema,
  AccessScopeIdSchema,
  CommandDigestSchema,
  LegalEntityIdSchema,
  ModuleKeySchema,
  PrincipalIdSchema,
  TenantIdSchema,
} from '../../packages/core-runtime/src/access/ids.ts';
import type {
  AccessChangesState,
  CatalogSnapshot,
  RoleCellEdit,
} from '../../packages/core-runtime/src/access/changes/role-revision.ts';
import { AccessChangesStore } from '../../packages/core-runtime/src/access/changes/role-revision.ts';
import { AccessProjectionWriter } from '../../packages/core-runtime/src/access/intent/projection-writer.ts';
import { TenantIntentLoader } from '../../packages/core-runtime/src/access/intent/tenant-intent-loader.ts';
import { accessPortalRoleId } from '../../packages/core-runtime/src/access/portal/portal-access.ts';
import { RETAIL_CUSTOMER_PORTAL_ROLE } from '../../verticals/commerce-customer-context/src/portal-access/portal-roles.ts';
import { AccessMembershipSchema } from '../../packages/core-runtime/src/access/intent/memberships.ts';
import { AssignmentSchema, RoleRevisionSchema, RoleSchema } from '../../packages/core-runtime/src/access/model.ts';
import { readAccessCatalogArtifact } from '../authorization-catalog-artifact.mts';
import {
  AKROS_SHOP_OPERATOR_ADDED_CAPABILITIES,
  AKROS_SHOP_OPERATOR_ROLE_NAME,
  CUSTOMER_REGISTER_TENANT_CAPABILITIES,
  ERP_EDITOR_ADMISSIONS,
  ERP_EDITOR_COMPANY_CAPABILITIES,
  ERP_EDITOR_LOGINS,
  ERP_EDITOR_ROLE_NAME,
  ERP_EDITOR_TENANT_CAPABILITIES,
  erpEditorCells,
  ErpEditorGrantsDryRun,
  extendAkrosShopOperatorRole,
  extendRetailCustomerRole,
  planAdmission,
  planRetirement,
  RETAIL_CUSTOMER_ADDED_CAPABILITIES,
  RETAIL_CUSTOMER_ROLE_KEY,
  RETIRED_ERP_AUTHORITY,
  STABLE_ZEROPS_PROJECT_ID,
} from '../demo/erp-editor-grants.mts';
import type { DirectoryEntry, ErpEditorGrantsFailure } from '../demo/erp-editor-grants.mts';

const id = (n: number) => `90000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const AKROS = {
  legalEntityId: 'c0c78a3e-6e2a-57e0-9d0d-86253499fee7',
  tenantId: 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9',
};
const ESHOP_EMAIL = 'eshop@akros.demo';
const OTHER_COMPANY = id(50);
const AT = new Date('2026-11-27T02:00:00.000Z');
const BEFORE = new Date('2026-11-20T12:00:00.000Z');
const ESHOP = id(11);
const OTHER_PERSON = id(12);
const OWNER = id(1);
const TENANT_SCOPE = AccessScopeIdSchema.make(id(101));
const COMPANY_SCOPE = AccessScopeIdSchema.make(id(102));
const ESHOP_OPERATOR = { email: ESHOP_EMAIL, principalId: ESHOP };

const member = (principalId: string, scopeId: string, n: number, status = 'active') =>
  Schema.decodeUnknownSync(AccessMembershipSchema)({
    createdAt: BEFORE,
    holder: { _tag: 'Principal', principalId },
    id: id(200 + n),
    kind: 'member',
    recordedBy: OWNER,
    scopeId,
    status,
    tenantId: AKROS.tenantId,
    validFrom: BEFORE,
  });

const admissionView = (memberships: readonly ReturnType<typeof member>[]) => ({
  at: AT,
  memberships,
  scopes: [
    { scopeId: TENANT_SCOPE },
    { legalEntityId: LegalEntityIdSchema.make(AKROS.legalEntityId), scopeId: COMPANY_SCOPE },
  ],
  tenantScopeId: TENANT_SCOPE,
});

const admit = (memberships: readonly ReturnType<typeof member>[], directory?: DirectoryEntry) =>
  planAdmission(admissionView(memberships), ESHOP, AKROS.legalEntityId, directory, ESHOP_EMAIL);

// The release the access catalog publication builds from the committed declarations (#2249).
const deploymentCatalog = Effect.gen(function* deploymentCatalog() {
  const modules = yield* readAccessCatalogArtifact(fileURLToPath(new URL('../..', import.meta.url)));
  return yield* Effect.fromResult(buildAccessCatalogRelease({ modules, publishedAt: BEFORE, retired: [] }));
});

it.layer(NodeServices.layer)((suite) => {
  suite.effect('every cell the step grants is a run capability this release publishes, so no boot fails on one', () =>
    Effect.gen(function* publishedRunCells() {
      const catalog = yield* deploymentCatalog;
      const granted = yield* erpEditorCells(catalog, [
        ...ERP_EDITOR_TENANT_CAPABILITIES,
        ...ERP_EDITOR_COMPANY_CAPABILITIES,
        ...CUSTOMER_REGISTER_TENANT_CAPABILITIES,
        ...AKROS_SHOP_OPERATOR_ADDED_CAPABILITIES,
      ]);
      const published = new Set(catalog.entries.filter(({ modes }) => modes.includes('run')).map(({ key }) => key));
      expect(granted.filter(({ capabilityKey }) => !published.has(capabilityKey))).toEqual([]);
    }),
  );
});

it('the AKROS shop operator role gains no right to sign in as a customer', () => {
  for (const key of [
    'commerce.customer-context.customer-portal-accounts.read',
    'commerce.customer-context.customer-session.act-as-customer',
  ]) {
    expect(AKROS_SHOP_OPERATOR_ADDED_CAPABILITIES).not.toContain(key);
  }
});

it('the AKROS login the stage bootstrap only attaches is admitted to the AKROS seller', () => {
  expect(ERP_EDITOR_ADMISSIONS).toEqual([{ email: ESHOP_EMAIL, ...AKROS }]);
  expect(ERP_EDITOR_ADMISSIONS.every(({ email }) => ERP_EDITOR_LOGINS.includes(email))).toBe(true);
});

it.effect('a fresh stage plans the company directory membership, then admit-member', () =>
  Effect.gen(function* freshStage() {
    const plan = yield* admit([]);
    expect(plan.admit).toBe(true);
    expect(plan.companyScopeId).toBe(COMPANY_SCOPE);
    expect(Option.getOrUndefined(plan.directory)).toEqual({ affiliation: 'employee', expectedRevision: 0 });
  }),
);

it.effect('an invited directory row is activated at its revision; an active one is left for admit-member', () =>
  Effect.gen(function* directoryStates() {
    const invited = yield* admit([], { affiliation: 'external', revision: 3, status: 'invited' });
    expect(Option.getOrUndefined(invited.directory)).toEqual({ affiliation: 'external', expectedRevision: 3 });
    const active = yield* admit([], { affiliation: 'employee', revision: 2, status: 'active' });
    expect(active.admit).toBe(true);
    expect(Option.isNone(active.directory)).toBe(true);
  }),
);

it.effect('a live member of the tenant and the company plans nothing, so a later boot writes nothing', () =>
  Effect.gen(function* alreadyMember() {
    const plan = yield* admit([member(ESHOP, TENANT_SCOPE, 1), member(ESHOP, COMPANY_SCOPE, 2)], {
      affiliation: 'employee',
      revision: 1,
      status: 'active',
    });
    expect(plan.admit).toBe(false);
    expect(Option.isNone(plan.directory)).toBe(true);
  }),
);

it.effect('ended directory rows, company-only access and an unknown company are refused, never revived', () =>
  Effect.gen(function* refusals() {
    const departed = yield* Effect.exit(admit([], { affiliation: 'employee', revision: 4, status: 'departed' }));
    expect(Exit.isFailure(departed)).toBe(true);
    const companyOnly = yield* Effect.exit(admit([member(ESHOP, COMPANY_SCOPE, 1)]));
    expect(Exit.isFailure(companyOnly)).toBe(true);
    const revokedTenant = yield* admit([
      member(ESHOP, TENANT_SCOPE, 1, 'revoked'),
      member(OTHER_PERSON, COMPANY_SCOPE, 2),
    ]);
    expect(revokedTenant.admit).toBe(true);
    const unknown = yield* Effect.exit(planAdmission(admissionView([]), ESHOP, OTHER_COMPANY, undefined, ESHOP_EMAIL));
    expect(Exit.isFailure(unknown)).toBe(true);
  }),
);

const role = (n: number, name: string, keys: readonly string[], legalEntityId?: string) => {
  const identity = { createdAt: BEFORE, createdBy: OWNER, id: id(500 + n), name, tenantId: AKROS.tenantId };
  return {
    revision: Schema.decodeUnknownSync(RoleRevisionSchema)({
      catalogSnapshotId: id(900),
      cells: keys.map((capabilityKey) => ({ capabilityKey, mode: 'run', selector: { _tag: 'all' } })),
      createdAt: BEFORE,
      createdBy: OWNER,
      id: id(600 + n),
      provenance: 'manual',
      revision: 1,
      roleId: id(500 + n),
      tenantId: AKROS.tenantId,
    }),
    role: Schema.decodeUnknownSync(RoleSchema)(legalEntityId === undefined ? identity : { ...identity, legalEntityId }),
  };
};
const assignment = (n: number, roleN: number, principalId: string, status = 'active', scopeId = TENANT_SCOPE) =>
  Schema.decodeUnknownSync(AssignmentSchema)({
    assignedAt: BEFORE,
    assignedBy: OWNER,
    holder: { _tag: 'Principal', principalId },
    incarnationId: id(700 + n),
    roleId: id(500 + roleN),
    roleRevisionId: id(600 + roleN),
    scopeId,
    status,
    tenantId: AKROS.tenantId,
    validFrom: BEFORE,
  });

it.layer(NodeServices.layer)((suite) => {
  suite.effect('projects receipt, issue and their exact outcome Read for the ERP editor only in its company', () =>
    Effect.gen(function* companyStockRecovery() {
      const catalog = yield* deploymentCatalog;
      const tenantId = TenantIdSchema.make(AKROS.tenantId);
      const legalEntityId = LegalEntityIdSchema.make(AKROS.legalEntityId);
      const otherCompany = LegalEntityIdSchema.make(OTHER_COMPANY);
      const otherScope = AccessScopeIdSchema.make(id(103));
      const inventoryModule = ModuleKeySchema.make('commerce.inventory');
      const tenantCells = yield* erpEditorCells(catalog, ERP_EDITOR_TENANT_CAPABILITIES);
      const companyCells = yield* erpEditorCells(catalog, ERP_EDITOR_COMPANY_CAPABILITIES);
      const customerCells = yield* erpEditorCells(catalog, CUSTOMER_REGISTER_TENANT_CAPABILITIES);
      const tenantRole = role(1, ERP_EDITOR_ROLE_NAME, []).revision;
      const companyRole = role(2, ERP_EDITOR_ROLE_NAME, [], legalEntityId).revision;
      const companyAssignment = assignment(2, 2, ESHOP, 'active', COMPANY_SCOPE);
      const operator = { holder: companyAssignment.holder };
      const admin = { holder: member(OTHER_PERSON, TENANT_SCOPE, 3).holder };
      const scope = (record: ScopeProjectionIntent['scope']): ScopeProjectionIntent => ({
        assignments: [],
        connections: [],
        delegations: [],
        installations: [{ moduleKey: inventoryModule }],
        roleRevisions: [],
        scope: record,
      });
      const plan = yield* Effect.fromResult(
        planAccessProjection({
          tenants: [
            {
              catalogEntries: catalog.entries,
              coverage: 'complete',
              legalEntities: [
                {
                  accessAdmins: [PrincipalIdSchema.make(OTHER_PERSON)],
                  legalEntityId,
                  members: [operator, admin],
                  suspended: [],
                },
                { accessAdmins: [], legalEntityId: otherCompany, members: [operator], suspended: [] },
              ],
              members: [operator, admin],
              owners: [PrincipalIdSchema.make(OWNER)],
              principals: [ESHOP, OTHER_PERSON, OWNER].map((principalId) => ({ kind: 'human', principalId })),
              scopes: [
                {
                  ...scope({ id: TENANT_SCOPE, scope: { _tag: 'TenantContext', tenantId } }),
                  assignments: [assignment(1, 1, ESHOP)],
                  roleRevisions: [{ ...tenantRole, catalogSnapshotId: catalog.id, cells: tenantCells }],
                },
                {
                  ...scope({ id: COMPANY_SCOPE, scope: { _tag: 'LegalEntity', legalEntityId, tenantId } }),
                  assignments: [companyAssignment],
                  roleRevisions: [{ ...companyRole, catalogSnapshotId: catalog.id, cells: companyCells }],
                },
                scope({ id: otherScope, scope: { _tag: 'LegalEntity', legalEntityId: otherCompany, tenantId } }),
              ],
              suspended: [],
              tenantId,
            },
          ],
        }),
      );
      const relationships = plan.units.flatMap(({ relationships: rows }) => rows);
      const stockKeys = [
        'commerce.inventory.catalog-variant-on-hand-page.read',
        'commerce.inventory.stock-position.receive',
        'commerce.inventory.stock-position.issue',
        'commerce.inventory.inventory-effect.read-outcome',
        // The stock of the homepage sections' preview (#2466).
        'commerce.inventory.stock-position.list-relevant',
        'commerce.inventory.stock-position.read-availability-evidence',
        'commerce.inventory.stock-sharing-eligibility.resolve',
      ];
      expect(companyCells.filter(({ capabilityKey }) => capabilityKey.startsWith('commerce.inventory.'))).toEqual(
        stockKeys.map((capabilityKey) => ({ capabilityKey, mode: 'run', selector: { _tag: 'all' } })),
      );
      const binding = roleBindingObjectId(tenantId, COMPANY_SCOPE, companyRole.roleId);
      const assignmentId = assignmentObjectId(tenantId, COMPANY_SCOPE, companyAssignment.incarnationId);
      expect(
        relationships.filter(({ relation, resourceId }) => resourceId === binding && relation === 'member'),
      ).toEqual([
        expect.objectContaining({
          subject: { objectId: assignmentId, objectType: 'access_assignment', relation: 'holder' },
        }),
      ]);
      expect(
        relationships.filter(({ relation, resourceId }) => resourceId === assignmentId && relation === 'holder'),
      ).toEqual([expect.objectContaining({ subject: { objectId: ESHOP, objectType: 'access_human' } })]);
      for (const cell of companyCells.filter(({ capabilityKey }) => stockKeys.includes(capabilityKey))) {
        const capability = capabilityObjectId(tenantId, COMPANY_SCOPE, cell.capabilityKey);
        const grant = grantObjectId(tenantId, COMPANY_SCOPE, companyRole.roleId, cell);
        expect(relationships).toContainEqual(
          expect.objectContaining({
            relation: 'run_all_grant',
            resourceId: capability,
            subject: { objectId: grant, objectType: 'access_grant' },
          }),
        );
        expect(relationships).toContainEqual(
          expect.objectContaining({
            relation: 'binding',
            resourceId: grant,
            subject: { objectId: binding, objectType: 'access_role_binding' },
          }),
        );
        expect(relationships).toContainEqual(
          expect.objectContaining({
            relation: 'installation',
            resourceId: capability,
            subject: {
              objectId: installationObjectId(tenantId, COMPANY_SCOPE, inventoryModule),
              objectType: 'access_installation',
            },
          }),
        );
        for (const scopeId of [TENANT_SCOPE, otherScope]) {
          const outsideCompany = capabilityObjectId(tenantId, scopeId, cell.capabilityKey);
          expect(relationships.some(({ resourceId }) => resourceId === outsideCompany)).toBe(false);
        }
      }
      expect(customerCells.some(({ capabilityKey }) => stockKeys.includes(capabilityKey))).toBe(false);
      expect(
        relationships
          .filter(({ relation }) => relation === 'owner' || relation === 'access_admin')
          .map(({ subject }) => subject.objectId),
      ).toEqual([OWNER, OTHER_PERSON]);
    }),
  );
});

const ERP_CELLS = [
  'commerce.catalog.product.update',
  'commerce.inventory.stock-position.receive',
  'commerce.pricing.price.revise',
  'pricing.price-group-catalog.price-group.read.definition',
];
const SHOP_CELLS = ['demo.merchandise.page-products.read', 'demo.merchandise.product.update', 'work.tasks.task.read'];
const HAND = 'AKROS ERP katalog, ceny a sklad';
const SHOP_ADMIN = 'Správce e-shopu';
const akrosRetired = Effect.fromNullishOr(RETIRED_ERP_AUTHORITY.find(({ tenantId }) => tenantId === AKROS.tenantId));

it.effect('the hand-made ERP role is unassigned and only the ERP modules leave Správce e-shopu', () =>
  Effect.gen(function* retires() {
    const retired = yield* akrosRetired;
    const view = {
      assignments: [
        assignment(1, 1, ESHOP),
        assignment(2, 1, ESHOP, 'revoked'),
        assignment(3, 1, OTHER_PERSON),
        assignment(4, 2, ESHOP),
        assignment(5, 4, ESHOP),
      ],
      at: AT,
      roles: [
        role(1, HAND, ERP_CELLS),
        role(2, SHOP_ADMIN, [...ERP_CELLS, ...SHOP_CELLS], AKROS.legalEntityId),
        // Another company's role of the same name and the code-owned editor roles keep every cell.
        role(3, SHOP_ADMIN, ERP_CELLS, OTHER_COMPANY),
        role(4, 'Úpravy produktů z ERP', ERP_CELLS),
        role(5, 'Úpravy produktů z ERP', ERP_CELLS, AKROS.legalEntityId),
      ],
    };
    const plan = yield* planRetirement(view, retired, [ESHOP_OPERATOR]);
    expect(
      plan.unassignments.map(({ assignment: held, email, roleName }) => [held.incarnationId, email, roleName]),
    ).toEqual([[id(701), ESHOP_EMAIL, HAND]]);
    expect(
      plan.revisions.map(({ cells, role: revised }) => [
        revised.role.id,
        cells.map(({ capabilityKey }) => capabilityKey),
      ]),
    ).toEqual([[id(502), SHOP_CELLS]]);
  }),
);

it.effect('once retired nothing is planned, and an ambiguous company role is refused', () =>
  Effect.gen(function* converges() {
    const retired = yield* akrosRetired;
    const done = yield* planRetirement(
      {
        assignments: [assignment(1, 1, ESHOP, 'revoked'), assignment(4, 2, ESHOP)],
        at: AT,
        roles: [role(1, HAND, ERP_CELLS), role(2, SHOP_ADMIN, SHOP_CELLS, AKROS.legalEntityId)],
      },
      retired,
      [ESHOP_OPERATOR],
    );
    expect(done).toEqual({ revisions: [], unassignments: [] });
    const ambiguous = yield* Effect.exit(
      planRetirement(
        {
          assignments: [],
          at: AT,
          roles: [
            role(2, SHOP_ADMIN, SHOP_CELLS, AKROS.legalEntityId),
            role(6, SHOP_ADMIN, ERP_CELLS, AKROS.legalEntityId),
          ],
        },
        retired,
        [ESHOP_OPERATOR],
      ),
    );
    expect(Exit.isFailure(ambiguous)).toBe(true);
  }),
);

const RETAIL_ROLE_ID = accessPortalRoleId(TenantIdSchema.make(AKROS.tenantId), RETAIL_CUSTOMER_ROLE_KEY);
const OLD_RETAIL_KEYS = RETAIL_CUSTOMER_PORTAL_ROLE.capabilities.filter(
  (key) => !RETAIL_CUSTOMER_ADDED_CAPABILITIES.includes(key),
);

const retailRole = (keys: readonly string[], templateKey: string = RETAIL_CUSTOMER_ROLE_KEY) => {
  const base = role(20, 'Zákazník e-shopu', keys);
  return {
    revision: Schema.decodeUnknownSync(RoleRevisionSchema)({
      ...base.revision,
      provenance: 'template',
      roleId: RETAIL_ROLE_ID,
      templateKey,
    }),
    role: { ...base.role, id: RETAIL_ROLE_ID },
  };
};

type HeldRole = AccessChangesState['roles'][number];

/** The tenant's roles after Core's store recorded this edit; every other role stays as it was. */
const revisedBy = (roles: readonly HeldRole[], edit: RoleCellEdit): readonly HeldRole[] =>
  roles.map((held) =>
    held.role.id === edit.roleId
      ? {
          ...held,
          revision: {
            ...held.revision,
            cells: edit.cells,
            id: edit.targetRevisionId,
            provenance: 'customer_changed',
            revision: held.revision.revision + 1,
          },
        }
      : held,
  );

/** What the STABLE release's access step exports. */
const STABLE_SETTINGS = { ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'stage', ZEROPS_PROJECT_ID: STABLE_ZEROPS_PROJECT_ID };

/** Core's own role writer over a tenant held in memory: what it records is what the next run reads. */
const stableTenant = (
  roles: AccessChangesState['roles'],
  operation: (
    catalog: CatalogSnapshot,
  ) => Effect.Effect<unknown, ErpEditorGrantsFailure, AccessChangesStore | TenantIntentLoader | AccessProjectionWriter>,
  settings: Readonly<Record<string, string>> = STABLE_SETTINGS,
) =>
  Effect.gen(function* tenantInMemory() {
    const catalog = yield* deploymentCatalog;
    const tenantId = TenantIdSchema.make(AKROS.tenantId);
    let current = roles;
    let recorded = 0;
    let reconciled = 0;
    const services = yield* Layer.build(
      Layer.mergeAll(
        Layer.mock(AccessChangesStore, {
          loadPublishedCatalog: () => Effect.succeedSome(catalog),
          loadTenantChanges: () => Effect.succeed({ decisions: [], items: [], revisions: [], roles: current }),
          recordRoleRevision: ({ edit }) =>
            Effect.sync(() => {
              recorded += 1;
              current = revisedBy(current, edit);
            }),
        }),
        Layer.mock(TenantIntentLoader, {
          loadConfigureBases: () => Effect.succeed([{ _tag: 'Owner' as const }]),
          loadProjection: () =>
            Effect.succeed({
              catalogEntries: catalog.entries,
              coverage: 'complete' as const,
              legalEntities: [],
              members: [],
              owners: [PrincipalIdSchema.make(OWNER)],
              principals: [{ kind: 'human' as const, principalId: PrincipalIdSchema.make(OWNER) }],
              scopes: [
                {
                  assignments: [],
                  connections: [],
                  delegations: [],
                  installations: [],
                  roleRevisions: [],
                  scope: { id: TENANT_SCOPE, scope: { _tag: 'TenantContext' as const, tenantId } },
                },
              ],
              suspended: [],
              tenantId,
            }),
        }),
        Layer.mock(AccessProjectionWriter, {
          reconcileTenant: () =>
            Effect.sync(() => {
              reconciled += 1;
              return {
                deletions: 0,
                digest: CommandDigestSchema.make('0'.repeat(64)),
                operationId: AccessOperationIdSchema.make(id(902)),
                projectionToken: 'token',
                resumed: false,
                scopeId: TENANT_SCOPE,
                touches: 1,
                units: [],
                verified: true,
              };
            }),
        }),
      ),
    );
    return {
      keys: (roleId: string) =>
        current.find((held) => held.role.id === roleId)?.revision.cells.map(({ capabilityKey }) => capabilityKey),
      run: operation(catalog).pipe(
        Effect.provideContext(services),
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(settings)),
      ),
      writes: () => ({ reconciled, recorded }),
    };
  });

const retailTenant = (
  roles: AccessChangesState['roles'],
  settings: Readonly<Record<string, string>> = STABLE_SETTINGS,
) => stableTenant(roles, (catalog) => extendRetailCustomerRole(AKROS.tenantId, ESHOP, catalog), settings);

const shopOperatorTenant = (
  roles: AccessChangesState['roles'],
  settings: Readonly<Record<string, string>> = STABLE_SETTINGS,
) => stableTenant(roles, (catalog) => extendAkrosShopOperatorRole(AKROS.tenantId, ESHOP, catalog), settings);

it.layer(NodeServices.layer)((suite) => {
  suite.effect('adds exactly the three declared reads to an older Retail role, and a second run writes nothing', () =>
    Effect.gen(function* extendsOnce() {
      expect(RETAIL_CUSTOMER_ROLE_KEY).toBe(RETAIL_CUSTOMER_PORTAL_ROLE.key);
      expect(OLD_RETAIL_KEYS).toHaveLength(RETAIL_CUSTOMER_PORTAL_ROLE.capabilities.length - 3);
      const other = role(21, SHOP_ADMIN, SHOP_CELLS);
      const tenant = yield* retailTenant([retailRole(OLD_RETAIL_KEYS), other]);
      yield* tenant.run.pipe(Effect.provideService(ErpEditorGrantsDryRun, true));
      expect(tenant.writes()).toEqual({ reconciled: 0, recorded: 0 });
      yield* tenant.run;
      expect(tenant.writes()).toEqual({ reconciled: 1, recorded: 1 });
      expect(new Set(tenant.keys(RETAIL_ROLE_ID))).toEqual(
        new Set([...OLD_RETAIL_KEYS, ...RETAIL_CUSTOMER_ADDED_CAPABILITIES]),
      );
      expect(tenant.keys(other.role.id)).toEqual(SHOP_CELLS);
      yield* tenant.run;
      expect(tenant.writes()).toEqual({ reconciled: 1, recorded: 1 });
    }),
  );

  suite.effect('DEV, production and a missing or unknown project write nothing', () =>
    Effect.gen(function* stableOnly() {
      const elsewhere: readonly Readonly<Record<string, string>>[] = [
        { ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'stage', ZEROPS_PROJECT_ID: 'TMULOfPyTFWAKabzFcvANQ' },
        { ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'stage' },
        { ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'stage', ZEROPS_PROJECT_ID: '' },
        { ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'stage', ZEROPS_PROJECT_ID: 'unknown' },
        { ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'production' },
        {},
      ];
      for (const settings of elsewhere) {
        const tenant = yield* retailTenant([retailRole(OLD_RETAIL_KEYS)], settings);
        yield* tenant.run;
        expect(tenant.writes()).toEqual({ reconciled: 0, recorded: 0 });
        expect(tenant.keys(RETAIL_ROLE_ID)).toEqual(OLD_RETAIL_KEYS);
      }
    }),
  );

  suite.effect('leaves other missing capabilities alone and adds only the absent ones of the three', () =>
    Effect.gen(function* addsOnlyMissing() {
      const [kept] = OLD_RETAIL_KEYS;
      const [first] = RETAIL_CUSTOMER_ADDED_CAPABILITIES;
      const held = [kept, first].flatMap((key) => (key === undefined ? [] : [key]));
      const tenant = yield* retailTenant([retailRole(held)]);
      yield* tenant.run;
      expect(new Set(tenant.keys(RETAIL_ROLE_ID))).toEqual(new Set([...held, ...RETAIL_CUSTOMER_ADDED_CAPABILITIES]));
    }),
  );

  suite.effect('refuses a role that is not the built-in one and writes nothing where the role is absent', () =>
    Effect.gen(function* refusesForeign() {
      const foreign = yield* retailTenant([retailRole(OLD_RETAIL_KEYS, 'commerce.customer-context.other')]);
      expect(Exit.isFailure(yield* Effect.exit(foreign.run))).toBe(true);
      const builtIn = retailRole(OLD_RETAIL_KEYS);
      const company = yield* retailTenant([
        { ...builtIn, role: { ...builtIn.role, legalEntityId: LegalEntityIdSchema.make(AKROS.legalEntityId) } },
      ]);
      expect(Exit.isFailure(yield* Effect.exit(company.run))).toBe(true);
      const absent = yield* retailTenant([role(21, SHOP_ADMIN, SHOP_CELLS)]);
      yield* absent.run;
      expect([foreign, company, absent].map(({ writes }) => writes().recorded)).toEqual([0, 0, 0]);
    }),
  );

  suite.effect(
    'adds only missing B2B capabilities to AKROS Správce e-shopu and leaves other cells and companies alone',
    () =>
      Effect.gen(function* extendsShopOperator() {
        const [first] = AKROS_SHOP_OPERATOR_ADDED_CAPABILITIES;
        const existing = ['demo.merchandise.page-products.read', ...(first === undefined ? [] : [first])];
        const shop = role(32, AKROS_SHOP_OPERATOR_ROLE_NAME, existing, AKROS.legalEntityId);
        const otherCompany = role(33, AKROS_SHOP_OPERATOR_ROLE_NAME, SHOP_CELLS, OTHER_COMPANY);
        const tenant = yield* shopOperatorTenant([shop, otherCompany]);
        yield* tenant.run.pipe(Effect.provideService(ErpEditorGrantsDryRun, true));
        expect(tenant.writes()).toEqual({ reconciled: 0, recorded: 0 });
        yield* tenant.run;
        expect(tenant.writes()).toEqual({ reconciled: 1, recorded: 1 });
        expect(new Set(tenant.keys(shop.role.id))).toEqual(
          new Set([...existing, ...AKROS_SHOP_OPERATOR_ADDED_CAPABILITIES]),
        );
        expect(tenant.keys(otherCompany.role.id)).toEqual(SHOP_CELLS);
        yield* tenant.run;
        expect(tenant.writes()).toEqual({ reconciled: 1, recorded: 1 });
      }),
  );

  suite.effect(
    'the shop operator extension runs only on STABLE, skips an absent role and refuses an ambiguous one',
    () =>
      Effect.gen(function* shopOperatorGuards() {
        const elsewhere: readonly Readonly<Record<string, string>>[] = [
          { ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'stage', ZEROPS_PROJECT_ID: 'TMULOfPyTFWAKabzFcvANQ' },
          { ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'production' },
          {},
        ];
        for (const settings of elsewhere) {
          const shop = role(34, AKROS_SHOP_OPERATOR_ROLE_NAME, SHOP_CELLS, AKROS.legalEntityId);
          const tenant = yield* shopOperatorTenant([shop], settings);
          yield* tenant.run;
          expect(tenant.writes()).toEqual({ reconciled: 0, recorded: 0 });
          expect(tenant.keys(shop.role.id)).toEqual(SHOP_CELLS);
        }
        const absent = yield* shopOperatorTenant([role(35, 'Jiná role', [], AKROS.legalEntityId)]);
        yield* absent.run;
        expect(absent.writes().recorded).toBe(0);
        const ambiguous = yield* shopOperatorTenant([
          role(36, AKROS_SHOP_OPERATOR_ROLE_NAME, [], AKROS.legalEntityId),
          role(37, AKROS_SHOP_OPERATOR_ROLE_NAME, [], AKROS.legalEntityId),
        ]);
        expect(Exit.isFailure(yield* Effect.exit(ambiguous.run))).toBe(true);
        expect(ambiguous.writes().recorded).toBe(0);
      }),
  );
});

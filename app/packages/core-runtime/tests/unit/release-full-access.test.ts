import { Context, Effect, Fiber, Option, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import { catalogReleaseDigest, catalogReleaseId } from '../../src/access/catalog/release.ts';
import { AccessReleasePublicationStore } from '../../src/access/changes/persistence/publication-store.ts';
import { publishAccessCatalogRelease } from '../../src/access/changes/release-publication.ts';
import { followedFullAccessCells, planReleaseRoles, releaseFollowOf } from '../../src/access/changes/release-roles.ts';
import { FULL_ACCESS_ROLE_TEMPLATE_KEY, compileFullAccessRole } from '../../src/access/bootstrap/full-access-role.ts';
import type { AccessChangesStoreService, RecordRoleRevisionInput } from '../../src/access/changes/persistence/store.ts';
import { AccessChangesStore } from '../../src/access/changes/persistence/store.ts';
import type { RoleWithRevision } from '../../src/access/changes/role-edits.ts';
import type { TenantProjectionIntent } from '../../src/access/compiler/intent.ts';
import {
  AccessOperationIdSchema,
  AccessScopeIdSchema,
  CommandDigestSchema,
  ModuleKeySchema,
  PrincipalIdSchema,
  TenantIdSchema,
} from '../../src/access/ids.ts';
import { AccessProjectionWriter } from '../../src/access/intent/projection-writer.ts';
import type { TenantProjectionWrite } from '../../src/access/intent/projection-writer.ts';
import { AccessProjectionError } from '../../src/access/compiler/projection-error.ts';
import { projectionWriteRefusal, projectionWriteViolation } from '../../src/access/intent/projection-write-error.ts';
import { TenantIntentLoader } from '../../src/access/intent/tenant-intent-loader.ts';
import type { TenantIntentLoaderService } from '../../src/access/intent/tenant-intent-loader.ts';
import type { CatalogSnapshot, CatalogSnapshotEntry } from '../../src/access/model.ts';
import { CatalogSnapshotSchema, RoleRevisionSchema, RoleSchema } from '../../src/access/model.ts';
import { CoreDatabase } from '../../src/db/client.ts';
import { DatabaseIdentityEnrollmentContext } from '../../src/db/database-identities.ts';
import {
  RELEASE_ACTOR_WORKLOAD_KEY,
  ReleaseFullAccessError,
  followReleaseFullAccess,
  releaseActorId,
  releaseFullAccessLines,
} from '../../src/install/release-full-access.ts';
import { makeTestDatabase } from '../support/database.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';
import {
  CAP_NOTE,
  CAP_PAY,
  DELEGATION,
  MODULE,
  ROLE,
  TENANT as delegatedTenantId,
  UNTIL,
  assignment,
  catalogEntry,
  delegation,
  revision as makeRevision,
  scopeIntent,
  tenantIntent,
} from './access-compiler-fixtures.ts';
import {
  changeItem,
  decodeWith,
  entry,
  fixedId,
  instant,
  role as makeRole,
  TENANT,
  tenantScopeRecord,
} from './access-changes-fixtures.ts';

/*
 * The release step of "Plný přístup" (guarantee 2 and its one exception). A role that still is the full-access
 * template gains exactly the capabilities a newer release adds for the modules the Tenant has installed, in one
 * additions-only revision of the Tenant's release actor that stays `template`; a role a person changed and every other
 * role gain nothing. A stale publication must never drive a follow.
 */

const installed = 'test.access';
const OLD_KEY = 'test.access.invoice.read';
const NEW_KEY = 'test.access.invoice.export';
const NOT_INSTALLED_KEY = 'test.other.report.read';

const release = (entries: readonly CatalogSnapshotEntry[], index: number): CatalogSnapshot => {
  const digest = catalogReleaseDigest(entries);
  return decodeWith('catalog snapshot', CatalogSnapshotSchema, {
    digest,
    entries,
    id: catalogReleaseId(digest),
    publishedAt: instant(index),
  });
};

const previous = release([entry({ key: OLD_KEY, moduleKey: installed })], 1);
const newest = release(
  [
    entry({ key: NEW_KEY, moduleKey: installed, selectors: ['assigned', 'all'] }),
    entry({ key: OLD_KEY, moduleKey: installed }),
    entry({ key: NOT_INSTALLED_KEY, moduleKey: 'test.other' }),
  ],
  2,
);

const fullAccessCells = (catalog: CatalogSnapshot) => {
  const compiled = compileFullAccessRole(catalog);
  if (Result.isFailure(compiled)) {
    throw new Error('the full-access fixture does not compile');
  }
  return compiled.success.cells;
};

/** The stored revision of role `index`: only a template-derived one names the full-access template. */
const revisionInput = (index: number, provenance: 'customer_changed' | 'manual' | 'template') => {
  const base = {
    catalogSnapshotId: previous.id,
    cells: fullAccessCells(previous),
    createdAt: instant(0),
    createdBy: fixedId(4),
    id: fixedId(40 + index),
    provenance,
    revision: 1,
    roleId: fixedId(20 + index),
    tenantId: TENANT,
  };
  if (provenance === 'manual') {
    return base;
  }
  return { ...base, templateKey: FULL_ACCESS_ROLE_TEMPLATE_KEY };
};

/** A role whose current revision is pinned to `previous` with `provenance` and the full-access cells of it. */
const roleOf = (index: number, provenance: 'customer_changed' | 'manual' | 'template'): RoleWithRevision => {
  const roleId = fixedId(20 + index);
  return {
    revision: decodeWith('role revision', RoleRevisionSchema, revisionInput(index, provenance)),
    role: decodeWith('role', RoleSchema, {
      createdAt: instant(0),
      createdBy: fixedId(4),
      id: roleId,
      name: 'Plný přístup',
      tenantId: TENANT,
    }),
  };
};

const fullAccess = roleOf(0, 'template');
const changedByPerson = roleOf(1, 'customer_changed');
const manual = roleOf(2, 'manual');

const intent: TenantProjectionIntent = {
  catalogEntries: [],
  coverage: 'complete',
  legalEntities: [],
  members: [],
  owners: [],
  principals: [],
  scopes: [
    {
      assignments: [],
      connections: [],
      delegations: [],
      installations: [{ moduleKey: ModuleKeySchema.make(installed) }],
      roleRevisions: [],
      scope: tenantScopeRecord(),
    },
  ],
  suspended: [],
  tenantId: TenantIdSchema.make(TENANT),
};

const projected: TenantProjectionWrite = {
  deletions: 0,
  digest: CommandDigestSchema.make('c'.repeat(64)),
  operationId: AccessOperationIdSchema.make(fixedId(90)),
  projectionToken: 'projected:1',
  resumed: false,
  scopeId: AccessScopeIdSchema.make(fixedId(2)),
  touches: 1,
  units: ['tenant'],
  verified: true,
};

const unused = () => Effect.die('the release step never calls this method');

/** The store keeps the successor `template`, so the next release finds the role unchanged. */
const withFollowedRevision = (
  roles: readonly RoleWithRevision[],
  input: RecordRoleRevisionInput,
): readonly RoleWithRevision[] =>
  roles.map((role) =>
    role.role.id === input.edit.roleId
      ? {
          ...role,
          revision: { ...role.revision, catalogSnapshotId: input.catalogSnapshotId, cells: input.edit.cells },
        }
      : role,
  );

const harnessWith = (storedWorkload: string | null) =>
  Effect.gen(function* harness() {
    const revisions: RecordRoleRevisionInput[] = [];
    const reconciled: string[] = [];
    let roles: readonly RoleWithRevision[] = [fullAccess, changedByPerson, manual];
    let settingTenant = '';
    const executor = yield* makeTestDatabase((statement, params) => {
      if (statement.includes('set_config')) {
        settingTenant = String(params[0]);
        // The shared runtime installs its scope and reads it back in the same statement.
        return Effect.succeed([{ legal_entity_id: '', role: 'ontos_runtime', tenant_id: settingTenant }]);
      }
      if (statement.includes("current_setting('ontos.tenant_id'")) {
        return Effect.succeed([{ legal_entity_id: '', role: 'ontos_runtime', tenant_id: settingTenant }]);
      }
      if (statement.startsWith('select') && statement.includes('"core"."principals"')) {
        return Effect.succeed([
          { kind: 'system', platformRole: 'access_release_actor', status: 'active', workload: storedWorkload },
        ]);
      }
      return Effect.succeed([]);
    });
    const store: AccessChangesStoreService = {
      loadPublishedCatalog: () => Effect.succeed(Option.some(newest)),
      loadReleaseHistory: () => Effect.succeed([previous, newest]),
      loadTenantChanges: () => Effect.sync(() => ({ decisions: [], items: [], revisions: [], roles })),
      publishCatalog: unused,
      publishSuccessor: unused,
      recordAdoption: unused,
      recordChangeItems: unused,
      recordDecline: unused,
      recordRole: unused,
      recordRoleRevision: (input) =>
        Effect.sync(() => {
          revisions.push(input);
          roles = withFollowedRevision(roles, input);
        }),
      recordUndo: unused,
    };
    const loader: TenantIntentLoaderService = {
      loadAuthorityCells: unused,
      loadAuthorityCellsMany: unused,
      loadCompanyOwnership: unused,
      loadConfigureBases: unused,
      loadConnection: unused,
      loadProjection: () => Effect.succeed(intent),
      loadScope: unused,
      loadTeamIds: unused,
      loadTenantContextScopeId: unused,
    };
    const context = Context.make(AccessChangesStore, store).pipe(
      Context.add(TenantIntentLoader, loader),
      Context.add(AccessProjectionWriter, {
        reconcileTenant: ({ scope }) => Effect.sync(() => reconciled.push(scope.tenantId)).pipe(Effect.as(projected)),
      }),
      Context.add(CoreDatabase, { executor }),
      Context.add(DatabaseIdentityEnrollmentContext, FIXTURE_DATABASE_IDENTITY_ENROLLMENT),
    );
    return { context, reconciled, revisions };
  });
const harness = harnessWith(RELEASE_ACTOR_WORKLOAD_KEY);

it.effect('follows two distinct tenants at a time and reports failures in tenant order', () =>
  Effect.gen(function* independentTenants() {
    const { context } = yield* harness;
    const second = fixedId(702);
    const third = fixedId(703);
    const completed: string[] = [];
    const services = context.pipe(
      Context.add(AccessChangesStore, {
        ...Context.get(context, AccessChangesStore),
        loadTenantChanges: () => Effect.succeed({ decisions: [], items: [], revisions: [], roles: [] }),
      }),
      Context.add(TenantIntentLoader, {
        ...Context.get(context, TenantIntentLoader),
        loadProjection: ({ tenantId }) =>
          Effect.succeed({ ...intent, scopes: [], tenantId: TenantIdSchema.make(tenantId) }),
      }),
      Context.add(AccessProjectionWriter, {
        reconcileTenant: ({ scope: { tenantId } }) =>
          Effect.gen(function* writeProjection() {
            yield* Effect.sleep(tenantId === TENANT ? 30 : 10);
            completed.push(tenantId);
            if (tenantId === second) {
              return yield* projectionWriteRefusal('access_projection_write_fence_refused', 'busy');
            }
            if (tenantId === third) {
              return yield* projectionWriteViolation(
                'access_projection_write_unavailable',
                ['private detail'],
                new AccessProjectionError({
                  code: 'access_projection_unavailable',
                  grpcStatus: 'DEADLINE_EXCEEDED',
                  operation: 'ReadRelationships',
                  reason: 'internal details',
                }),
              );
            }
            return projected;
          }),
      }),
    );
    const follow = yield* followReleaseFullAccess(newest.id, [TENANT, TENANT, second, third]).pipe(
      Effect.provideContext(services),
      Effect.forkChild,
    );
    yield* TestClock.adjust(10);
    expect(completed).toEqual([second]);
    yield* TestClock.adjust(20);
    const { report } = yield* Fiber.join(follow);
    expect(completed).toEqual([second, third, TENANT]);
    expect(report).toEqual([
      { followed: 0, retired: 0, tenantId: TENANT },
      {
        failure: 'AccessProjectionWriteError: access_projection_write_fence_refused',
        followed: 0,
        retired: 0,
        tenantId: second,
      },
      {
        failure:
          'AccessProjectionWriteError: access_projection_write_unavailable access_projection_unavailable ReadRelationships DEADLINE_EXCEEDED',
        followed: 0,
        retired: 0,
        tenantId: third,
      },
    ]);
  }),
);

it.effect('gives the unchanged full-access role exactly the installed new capabilities, as the release actor', () =>
  Effect.gen(function* fullAccessFollows() {
    const { context, reconciled, revisions } = yield* harness;
    const follow = followReleaseFullAccess(newest.id, [TENANT]).pipe(
      Effect.provideContext(context),
      Effect.map(({ report }) => report),
    );
    const report = yield* follow;

    expect(report).toEqual([{ followed: 1, retired: 0, tenantId: TENANT }]);
    expect(revisions).toHaveLength(1);
    const [revision] = revisions;
    expect(revision?.edit.roleId).toBe(fullAccess.role.id);
    expect(revision?.followsTemplate).toBe(true);
    expect(revision?.catalogSnapshotId).toBe(newest.id);
    // Additions only: the new capability of the installed module, never the module the Tenant does not have.
    expect(revision?.edit.removedCells).toEqual([]);
    expect(revision?.edit.addedCells.map(({ capabilityKey }) => capabilityKey)).toEqual([NEW_KEY]);
    // Audited as the Tenant's release actor, never a person.
    expect(revision?.scope.principalId).toBe(PrincipalIdSchema.make(releaseActorId(TENANT)));
    expect(revision?.scope.authMethod).toBe('system');
    expect(reconciled).toEqual([TENANT]);
    expect(releaseFullAccessLines(newest, report)).toEqual([
      `[release-full-access] tenant ${TENANT}: release ${newest.id}, 1 full-access role(s) gained capabilities, 0 other role(s) lost retired capabilities, access projection reconciled`,
    ]);

    // Idempotent: the role already holds the release's cells, so a second run writes no revision.
    expect(yield* follow).toEqual([{ followed: 0, retired: 0, tenantId: TENANT }]);
    expect(revisions).toHaveLength(1);
    expect(reconciled).toEqual([TENANT, TENANT]);
  }),
);

it('extends the same release after another module install without reusing the first revision ID', () => {
  const first = Result.getOrThrow(planReleaseRoles(newest, [fullAccess], intent)).follows.at(0)?.edit;
  if (first === undefined) {
    throw new Error('expected the first follow');
  }
  const current = {
    ...fullAccess,
    revision: decodeWith('first follow', RoleRevisionSchema, {
      ...fullAccess.revision,
      catalogSnapshotId: newest.id,
      cells: first.cells,
      createdBy: releaseActorId(TENANT),
      id: first.targetRevisionId,
      revision: 2,
    }),
  };
  const expanded = {
    ...intent,
    scopes: intent.scopes.map((scope) => ({
      ...scope,
      installations: [...scope.installations, { moduleKey: ModuleKeySchema.make('test.other') }],
    })),
  };
  const plan = () => Result.getOrThrow(planReleaseRoles(newest, [current, manual, changedByPerson], expanded));
  const second = plan().follows.at(0)?.edit;
  expect(plan().follows).toHaveLength(1);
  expect(second?.sourceRevisionId).toBe(first.targetRevisionId);
  expect(second?.targetRevisionId).not.toBe(first.targetRevisionId);
  expect(plan().follows.at(0)?.edit.targetRevisionId).toBe(second?.targetRevisionId);
  expect(second?.addedCells.map(({ capabilityKey }) => capabilityKey)).toEqual([NOT_INSTALLED_KEY]);
  expect(second?.removedCells).toEqual([]);
});

it('follows the template of installed modules only', () => {
  const keys = Result.getOrThrow(followedFullAccessCells(newest, intent)).map(({ capabilityKey }) => capabilityKey);
  expect(keys).toContain(NEW_KEY);
  expect(keys).toContain(OLD_KEY);
  expect(keys).not.toContain(NOT_INSTALLED_KEY);
});

it('names unchanged Full access pending for a new capability until the release step followed it, and never a module the Tenant lacks', () => {
  const added = changeItem({ capabilityKey: NEW_KEY });
  const cells = Result.getOrThrow(followedFullAccessCells(newest, intent));
  expect(releaseFollowOf(added, cells, [fullAccess, changedByPerson, manual])).toEqual({
    automaticPendingRoleIds: [fullAccess.role.id],
    automaticRoleIds: [],
  });
  const edit = Result.getOrThrow(planReleaseRoles(newest, [fullAccess], intent)).follows[0]?.edit;
  if (edit === undefined) {
    throw new Error('expected the release to follow Full access');
  }
  const followed = { ...fullAccess, revision: { ...fullAccess.revision, cells: edit.cells } };
  expect(releaseFollowOf(added, cells, [followed, changedByPerson, manual])).toEqual({
    automaticPendingRoleIds: [],
    automaticRoleIds: [fullAccess.role.id],
  });
  expect(releaseFollowOf(changeItem({ capabilityKey: NOT_INSTALLED_KEY }), cells, [followed])).toEqual({
    automaticPendingRoleIds: [],
    automaticRoleIds: [],
  });
});

it('claims a changed declaration only once the role holds its new modes, and never claims a removal', () => {
  const widened = release(
    [entry({ key: OLD_KEY, modes: ['run', 'propose'], moduleKey: installed, risk: 'sensitive' })],
    3,
  );
  const changed = changeItem({ capabilityKey: OLD_KEY, kind: 'declaration_changed' });
  const cells = Result.getOrThrow(followedFullAccessCells(widened, intent));
  expect(releaseFollowOf(changed, cells, [fullAccess])).toEqual({
    automaticPendingRoleIds: [fullAccess.role.id],
    automaticRoleIds: [],
  });
  const edit = Result.getOrThrow(planReleaseRoles(widened, [fullAccess], intent)).follows[0]?.edit;
  if (edit === undefined) {
    throw new Error('expected the release to follow Full access');
  }
  const followed = { ...fullAccess, revision: { ...fullAccess.revision, cells: edit.cells } };
  expect(releaseFollowOf(changed, cells, [followed])).toEqual({
    automaticPendingRoleIds: [],
    automaticRoleIds: [fullAccess.role.id],
  });
  expect(
    releaseFollowOf(
      changeItem({ capabilityKey: OLD_KEY, kind: 'removed', suggestedRoleIds: [fullAccess.role.id] }),
      Result.getOrThrow(followedFullAccessCells(newest, intent)),
      [fullAccess],
    ),
  ).toEqual({ automaticPendingRoleIds: [], automaticRoleIds: [] });
});

it.effect('refuses a stale publication before writing a role or reconciling', () =>
  Effect.gen(function* stalePublication() {
    const { context, reconciled, revisions } = yield* harness;
    const error = yield* followReleaseFullAccess(previous.id, [TENANT]).pipe(
      Effect.provideContext(context),
      Effect.flip,
    );
    expect(Schema.is(ReleaseFullAccessError)(error)).toBe(true);
    expect(revisions).toEqual([]);
    expect(reconciled).toEqual([]);
  }),
);

it.effect('refuses a release actor row that records no job or another job, and writes nothing', () =>
  Effect.gen(function* foreignActor() {
    for (const storedWorkload of [null, 'core.media.integrity']) {
      const { context, reconciled, revisions } = yield* harnessWith(storedWorkload);
      const { report } = yield* followReleaseFullAccess(newest.id, [TENANT]).pipe(Effect.provideContext(context));
      expect(report).toEqual([
        {
          failure: expect.stringMatching(/\S/u),
          followed: 0,
          retired: 0,
          tenantId: TENANT,
        },
      ]);
      expect(revisions).toEqual([]);
      expect(reconciled).toEqual([]);
    }
  }),
);

it('rejects a release that both declares and retires a key', () => {
  expect(() =>
    decodeWith('catalog snapshot', CatalogSnapshotSchema, {
      digest: 'f'.repeat(64),
      entries: [entry({ key: OLD_KEY, moduleKey: installed })],
      id: fixedId(906),
      publishedAt: instant(6),
      retired: [{ key: OLD_KEY, moduleKey: installed, reason: 'Both at once', retiredIn: 'test' }],
    }),
  ).toThrow();
});

it('pins retirement-only custom edits to the old release while the template follows the new one', () => {
  const retiring = decodeWith('retiring release', CatalogSnapshotSchema, {
    ...newest,
    entries: newest.entries.filter(({ key }) => key !== OLD_KEY),
    retired: [{ key: OLD_KEY, moduleKey: installed, reason: 'Removed', retiredIn: 'test' }],
  });
  const plan = Result.getOrThrow(planReleaseRoles(retiring, [fullAccess, manual], intent));
  expect(plan.follows[0]?.catalogSnapshotId).toBe(retiring.id);
  expect(plan.follows[0]?.edit.cells.map(({ capabilityKey }) => capabilityKey)).toEqual([NEW_KEY]);
  expect(plan.retirements[0]?.catalogSnapshotId).toBe(previous.id);
  expect(plan.retirements[0]?.edit.cells).toEqual([]);
});

it.effect('reports and refuses template growth that freezes an active delegated tenant on kept retries', () =>
  Effect.gen(function* keptRetry() {
    const { context } = yield* harness;
    const baseline = release([catalogEntry({ key: CAP_PAY })], 1);
    const current = release([...baseline.entries, catalogEntry({ key: CAP_NOTE })], 2);
    const revision = makeRevision({
      catalogSnapshotId: baseline.id,
      provenance: 'template',
      templateKey: FULL_ACCESS_ROLE_TEMPLATE_KEY,
    });
    const projection = tenantIntent({
      scopes: [
        scopeIntent({
          assignments: [
            assignment({
              delegated: { capabilityKeys: [CAP_PAY], delegationId: DELEGATION, until: UNTIL },
              validUntil: UNTIL,
            }),
          ],
          delegations: [delegation({ capabilityKeys: [CAP_PAY] })],
          roleRevisions: [revision],
        }),
      ],
    });
    const services = context.pipe(
      Context.add(AccessChangesStore, {
        ...Context.get(context, AccessChangesStore),
        loadReleaseHistory: () => Effect.succeed([baseline, current]),
      }),
      Context.add(TenantIntentLoader, {
        ...Context.get(context, TenantIntentLoader),
        loadProjection: () => Effect.succeed(projection),
      }),
      Context.add(AccessReleasePublicationStore, {
        loadTenant: () =>
          Effect.succeed({
            installedModuleKeys: new Set([MODULE]),
            items: [],
            revisions: [revision],
            roles: [{ revision, role: makeRole({ id: ROLE, tenantId: delegatedTenantId }) }],
          }),
        loadTenants: () =>
          Effect.succeed([
            { follows: true, tenantId: delegatedTenantId },
            { follows: false, tenantId: fixedId(987) },
          ]),
        recordFieldPaths: unused,
        recordItems: unused,
      }),
    );
    const retry = (check: boolean) =>
      publishAccessCatalogRelease({ check, modules: [], superseded: 'keep' }).pipe(Effect.provideContext(services));
    const report = yield* retry(true);
    expect(report.catalogSnapshotId).toBe(current.id);
    expect(report.recordedItems).toBe(0);
    expect(report.outcome).toBe('kept_current');
    expect(report.tenants).toBe(2);
    expect(report.frozen.map(({ tenantId }) => tenantId)).toEqual([delegatedTenantId]);
    expect(report.frozen[0]?.issue).toContain('access_projection_delegation_containment');
    const refusal = yield* retry(false).pipe(Effect.flip);
    expect(refusal.code).toBe('access_catalog_release_tenants_would_freeze');

    expect(refusal.reason).not.toContain(fixedId(987));
  }),
);

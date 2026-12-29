// @rstest-environment node
import { AgentModuleKeySchema } from '@app/shared-contracts/agent-proposals';
import { AccessDecisionGate, makeTestAccessDecision } from '@app/core-runtime/access/enforcement';
import {
  OAuthAuthenticationAudit,
  OAuthAuthenticationAuditUnavailable,
  OAuthConnectionCompanies,
  OAuthGrantModulesSchema,
  OAuthGrantRegistry,
  ReadPermissionDenied,
  ReadRuntime,
} from '@app/core-runtime';
import type { OAuthGrantRecord, ReadRuntimeService } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import {
  AgentAccessGrantIdSchema,
  CONNECTION_STATUSES,
  ConnectionSummarySchema as AdminConnectionSummarySchema,
} from '@app/shared-contracts/agent-access';
import type { AgentModuleGrant } from '@app/shared-contracts/agent-access';
import { Context, Deferred, Effect, Layer, Option, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeModuleContractFixture } from '../../../../../packages/core-runtime/src/testing/module-contract.ts';
import { OAuthCredentials } from '../../../api/auth/db/oauth-credentials.ts';
import {
  makeInstalledModuleCatalogLoader,
  ShellInstalledModuleCatalog,
} from '../../../api/modules/installed-module-catalog.ts';
import { GrantAdminLive } from '../../../api/oauth-connections-admin/grant-port-live.ts';
import type { GrantAdminRequest } from '../../../api/oauth-connections-admin/grant-port-live.ts';
import { GrantAdmin } from '../../../api/oauth-connections-admin/ports.ts';
import { OAuthGrantOwnersLive } from '../../../api/oauth-connections/grant-store.ts';
import { OAuthFlow } from '../../../api/oauth-connections/oauth-flow.ts';
import { makeCompositionSnapshot } from '../../fixtures/application-composition.ts';
import { grantRegistryFixture, retainedGrant } from '../oauth-connections/grant-registry-fixture.ts';
import { administrationScopeLayer } from './administration-runtime.fixture.ts';
import { subjectInspectionFixture } from './subject-inspection.fixture.ts';
import { agentConnectionStoreDouble } from '../../support/agent-connection-store-double.ts';

const principal: GrantAdminRequest['principal'] = {
  authBindingId: '00000000-0000-4000-8000-000000000007',
  authContextRef: 'better-auth-session:grant-admin',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'session',
  legalEntityId: retainedGrant.legalEntityId,
  principalId: retainedGrant.userPrincipalId,
  tenantId: retainedGrant.tenantId,
};
const transport = { audience: 'shell-admin', correlationId: 'grant-admin', traceId: 'original-trace' };
const request: GrantAdminRequest = { principal, transport };
const filter = { legalEntityId: principal.legalEntityId, statuses: CONNECTION_STATUSES, tenantId: principal.tenantId };
const revoked: OAuthGrantRecord = { ...retainedGrant, revokedAt: retainedGrant.createdAt, status: 'revoked' };
const noteDenied = new ReadPermissionDenied({ code: 'read_permission_denied', reason: 'retained owner denied' });
const auditDenied = new OAuthAuthenticationAuditUnavailable({ cause: 'audit failed', reason: 'observer unavailable' });
const foreignCompanyId = '00000000-0000-4000-8000-000000000098';
const foreignTenantId = '00000000-0000-4000-8000-000000000099';

interface FixtureOptions {
  readonly auditFails?: boolean;
  readonly emailVerified?: boolean;
  readonly notesFail?: boolean;
  readonly readableModules?: readonly string[];
  readonly request?: GrantAdminRequest;
  readonly rows?: readonly OAuthGrantRecord[];
  readonly waitForScopeRead?: (concurrentReads: number) => Effect.Effect<void>;
}

const fixture = (options: FixtureOptions = {}) =>
  Effect.gen(function* grantAdminFixture() {
    const rows = [...(options.rows ?? [retainedGrant])];
    const rowIndices = new Map(rows.map((row, index) => [row.grantId, index]));
    const events: string[] = [];
    const noteRequests: unknown[] = [];
    const selections: unknown[] = [];
    const authorityReads: string[] = [];
    let activeReads = 0;
    let maxReads = 0;
    const finishScopeRead = Effect.sync(() => {
      activeReads -= 1;
    });
    const registry = grantRegistryFixture({
      findGrant: (grantId) => Effect.succeed(Option.fromUndefinedOr(rows.find((row) => row.grantId === grantId))),
      listGrants: (input) =>
        Effect.sync(() => {
          selections.push(input);
          return rows;
        }),
      loadBindingStatus: () => Effect.succeed(Option.some('active')),
      loadPrincipals: (_tenantId, ids) =>
        Effect.succeed(new Map(ids.map((id) => [id, { displayName: id, kind: 'human', status: 'active' }]))),
      owners: ({ grantIds, legalEntityId, tenantId }) =>
        Effect.succeed(
          rows.filter(
            (row) => grantIds.includes(row.grantId) && row.legalEntityId === legalEntityId && row.tenantId === tenantId,
          ),
        ),
      setGrantBindingStatus: () =>
        Effect.sync(() => {
          events.push('binding-disabled');
        }),
      setGrantStatus: (input) =>
        Effect.sync(() => {
          events.push('grant-disabled');
          const index = rowIndices.get(input.grantId) ?? -1;
          const row = rows[index];
          if (row === undefined) {
            return Option.none();
          }
          const updated = { ...row, status: input.status };
          rows[index] = updated;
          return Option.some(updated);
        }),
      updateGrantAccess: (input) =>
        Effect.sync(() => {
          events.push('access-updated');
          const index = rowIndices.get(input.grantId) ?? -1;
          const row = rows[index];
          if (row === undefined) {
            return Option.none();
          }
          const updated = { ...row, modules: input.modules, writePolicy: input.writePolicy };
          rows[index] = updated;
          return Option.some(updated);
        }),
    });
    const reads: ReadRuntimeService = {
      runRead: (input) => {
        noteRequests.push(input);
        return options.notesFail === true
          ? Effect.fail(noteDenied)
          : Schema.decodeUnknownEffect(input.registration.descriptor.resultSchema)({
              notes: rows
                .filter((row) => row.status === 'revoked')
                .map((row) => ({ grantId: row.grantId, note: 'Reason' })),
            }).pipe(Effect.orDie);
      },
    };
    const owners = Layer.merge(Layer.succeed(OAuthGrantRegistry, registry), Layer.succeed(ReadRuntime, reads));
    const readableModules = options.readableModules ?? [];
    const snapshot = yield* makeCompositionSnapshot(
      readableModules.map((moduleId) => {
        const contract = makeModuleContractFixture({ appId: moduleId.replaceAll('.', '-'), moduleId });
        return {
          ...contract,
          manifest: {
            ...contract.manifest,
            publicSurface: {
              ...contract.manifest.publicSurface,
              components: [
                { expose: './PageRecords', key: `${moduleId}.page-records`, mfBoundaryId: 'fixtureRecords' },
              ],
              shellContributions: {
                ...contract.manifest.publicSurface.shellContributions,
                pages: [
                  {
                    accessDeclaration: {
                      key: `${moduleId}.records.read`,
                      kind: 'read',
                      modes: ['run'],
                      placement: { group: 'records', level: 'basic' },
                      risk: 'routine',
                      selectors: [],
                    },
                    componentKey: `${moduleId}.page-records`,
                    contributionKey: `${moduleId}.page.records`,
                    entrypoint: {
                      access: 'read',
                      authorization: { kind: 'protected' },
                      entrypointKey: `${moduleId}.page.records`,
                      moduleKey: moduleId,
                      role: 'page',
                      scope: 'tenant',
                    },
                    expose: './PageRecords',
                    routePath: `/${moduleId.replaceAll('.', '-')}`,
                  },
                ],
              },
            },
          },
        };
      }),
    );
    const installed = yield* makeInstalledModuleCatalogLoader(Effect.succeed(snapshot));
    const inspection = subjectInspectionFixture({
      capabilities: readableModules.map((moduleId) => ({ key: `${moduleId}.records.read`, modes: ['run'] })),
      onScopeRead: (principalId) =>
        Effect.gen(function* authorityRead() {
          authorityReads.push(principalId);
          activeReads += 1;
          maxReads = Math.max(maxReads, activeReads);
          yield* (options.waitForScopeRead?.(activeReads) ?? Effect.yieldNow).pipe(Effect.ensuring(finishScopeRead));
        }),
      snapshot,
      subjects: rows.flatMap((row) => [
        {
          kind: row.actingKind,
          legalEntityId: row.legalEntityId,
          principalId: row.actingPrincipalId,
          tenantId: row.tenantId,
        },
        { legalEntityId: row.legalEntityId, principalId: row.userPrincipalId, tenantId: row.tenantId },
      ]),
    });
    const dependencies = Layer.mergeAll(
      owners,
      agentConnectionStoreDouble().layer,
      OAuthGrantOwnersLive.pipe(Layer.provide(owners)),
      Layer.succeed(ShellInstalledModuleCatalog, { load: Effect.succeed(installed) }),
      administrationScopeLayer(options.request ?? request),
      inspection.layer,
      // Others' revocation notes are decided by the connected-apps administration right in Core's own read.
      Layer.succeed(AccessDecisionGate, makeTestAccessDecision()),
      Layer.succeed(OAuthConnectionCompanies, {
        names: (_tenantId, ids) => Effect.succeed(new Map(ids.map((id) => [id, 'Company']))),
      }),
      Layer.succeed(OAuthCredentials, {
        loadRefresh: () => Effect.die('Unexpected refresh lookup'),
        loadUserAccount: () =>
          Effect.succeed(Option.some({ banned: false, emailVerified: options.emailVerified ?? true, name: 'Person' })),
        revokeFamily: () => Effect.die('Unexpected refresh revocation'),
      }),
      Layer.succeed(OAuthFlow, {
        deleteGrantTokens: () =>
          Effect.sync(() => {
            events.push('tokens-deleted');
          }),
        findClient: () => Effect.die('Unexpected client lookup'),
        verifyQuery: () => Effect.die('Unexpected query verification'),
      }),
      Layer.succeed(OAuthAuthenticationAudit, {
        record: () =>
          Effect.sync(() => {
            events.push('audit');
          }).pipe(Effect.andThen(options.auditFails === true ? Effect.fail(auditDenied) : Effect.void)),
      }),
    );
    const context = yield* Layer.build(
      GrantAdminLive(options.request ?? request).pipe(Layer.provideMerge(dependencies)),
    );
    const grants = Context.get(context, GrantAdmin);
    return {
      authorityReads,
      dependencies: context,
      events,
      grants,
      maxReads: () => maxReads,
      noteRequests,
      selections,
    };
  });

it.effect(
  'the native Layer captures real selection and Read producers without running operations during construction',
  () =>
    Effect.gen(function* nativeOwnership() {
      const test = yield* fixture({ rows: [revoked] });
      expect(test.selections).toEqual([]);
      expect(test.noteRequests).toEqual([]);
      const result = yield* test.grants
        .list(filter)
        .pipe(
          Effect.provideService(
            OAuthGrantRegistry,
            grantRegistryFixture({ loadPrincipals: () => Effect.succeed(new Map()) }),
          ),
          Effect.provideService(ReadRuntime, { runRead: () => Effect.die('Must use the captured Read producer') }),
          Effect.provideContext(test.dependencies),
        );
      expect(result).toHaveLength(1);
      expect(
        result[0] === undefined ? result[0] : yield* Schema.encodeEffect(AdminConnectionSummarySchema)(result[0]),
      ).toMatchObject({
        client: { logoUri: null },
        createdAt: '2026-10-25T10:00:00.000Z',
        delegatedBy: null,
        lastUsedAt: null,
      });
      expect(test.selections).toEqual([filter]);
      expect(test.noteRequests).toHaveLength(1);
    }),
);

it.effect(
  'unknown and draft grants are None; every canonical management status is retained and drafts are omitted',
  () =>
    Effect.gen(function* canonicalStatuses() {
      const draft = { ...retainedGrant, grantId: AgentAccessGrantIdSchema.make('draft'), status: 'draft' as const };
      const rows = CONNECTION_STATUSES.map((status, index) => ({
        ...retainedGrant,
        grantId: `00000000-0000-4000-8000-00000000001${index}`,
        status,
      }));
      const test = yield* fixture({ rows: [...rows, draft] });
      const unknown = yield* test.grants.get('missing');
      const hidden = yield* test.grants.get(draft.grantId);
      const listed = yield* test.grants.list(filter);
      expect(Option.isNone(unknown)).toBe(true);
      expect(Option.isNone(hidden)).toBe(true);
      expect(listed.map((row) => row.status)).toEqual(CONNECTION_STATUSES);
      expect(test.noteRequests).toHaveLength(1);
    }),
);

it.effect('retains granted authority separately from effective modules and fresh live limits', () =>
  Effect.gen(function* grantedAndLive() {
    const requested: OAuthGrantRecord = {
      ...retainedGrant,
      modules: yield* Schema.decodeUnknownEffect(OAuthGrantModulesSchema)([
        { access: 'write', moduleId: AgentModuleKeySchema.make('work.tasks') },
      ]),
    };
    const test = yield* fixture({ rows: [requested] });
    const result = yield* test.grants.get(requested.grantId);
    expect(Option.isSome(result)).toBe(true);
    if (Option.isSome(result)) {
      expect(result.value.granted).toEqual({ modules: requested.modules, writePolicy: 'direct' });
      expect(result.value.live).toBe(true);
      expect(result.value.modules).toEqual([]);
      expect(result.value.limits).toEqual({ maxWritePolicy: 'direct', modules: [] });
      expect(result.value.allModules).toBe(false);
    }
    expect(test.noteRequests).toEqual([]);
  }),
);

it.effect('lists a grant whose authority cannot be loaded with no live limits instead of failing the whole list', () =>
  Effect.gen(function* unloadableAuthority() {
    // Superseded, so the list does not run the live check; its limits still come from the acting authority.
    const agentGrant: OAuthGrantRecord = {
      ...retainedGrant,
      actingKind: 'agent',
      actingPrincipalId: '00000000-0000-4000-8000-000000000041',
      grantId: '00000000-0000-4000-8000-000000000042',
      status: 'superseded',
    };
    const test = yield* fixture({ rows: [agentGrant] });
    const listed = yield* test.grants.list(filter);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.status).toBe('superseded');
    expect(listed[0]?.live).toBe(false);
    expect(listed[0]?.limits).toStrictEqual({ maxWritePolicy: 'read_only', modules: [] });
    expect(listed[0]?.modules).toStrictEqual([]);
    expect(listed[0]?.writePolicy).toBe('read_only');
    expect(listed[0]?.granted.writePolicy).toBe('direct');
    expect(listed[0]?.allModules).toBe(true);
    expect(test.authorityReads).toStrictEqual([]);
  }),
);

it.effect('shows an active grant that fails its live check as not live, even when its ceiling loads', () =>
  Effect.gen(function* notLiveWithLoadableCeiling() {
    // An unverified e-mail fails the live check without revoking the grant, while the acting ceiling still loads.
    const test = yield* fixture({ emailVerified: false, readableModules: ['work.tasks'] });
    const [listed] = yield* test.grants.list(filter);
    expect(listed?.status).toBe('active');
    expect(listed?.live).toBe(false);
    // Nothing the stored grant asked for is shown as a live right: no module, no write policy, nothing permitted.
    expect(listed?.modules).toStrictEqual([]);
    expect(listed?.writePolicy).toBe('read_only');
    expect(listed?.limits).toStrictEqual({ maxWritePolicy: 'read_only', modules: [] });
    expect(listed?.granted.writePolicy).toBe('direct');
    expect(listed?.allModules).toBe(true);
    // The ceiling was read (so the outcome is the live check, not a missing ceiling) and the grant was not revoked.
    expect(test.authorityReads).toContain(retainedGrant.actingPrincipalId);
    expect(test.events).toEqual([]);
  }),
);

it.effect(
  'passes the untouched original principal and full OperationalScopeRequest to the governed retained-owner read',
  () =>
    Effect.gen(function* originalIngress() {
      const test = yield* fixture({ rows: [revoked] });
      const result = yield* test.grants.get(revoked.grantId);
      expect(Option.isSome(result) && Option.getOrNull(result.value.revokeNote)).toBe('Reason');
      expect(test.noteRequests).toMatchObject([{ input: { grantIds: [revoked.grantId] }, principal, transport }]);
      const [observed] = test.noteRequests;
      expect(Predicate.hasProperty(observed, 'principal') && observed.principal).toBe(principal);
      expect(Predicate.hasProperty(observed, 'transport') && observed.transport).toBe(transport);
    }),
);

it.effect('rejects cross-company and cross-tenant revoked rows before the note read', () =>
  Effect.gen(function* exactCompanyNotes() {
    for (const row of [
      { ...revoked, legalEntityId: foreignCompanyId },
      { ...revoked, tenantId: foreignTenantId },
    ]) {
      const test = yield* fixture({ rows: [row] });
      const failure = yield* test.grants.get(row.grantId).pipe(Effect.flip);
      expect(Predicate.isTagged(failure, 'ConnectionsUnavailable')).toBe(true);
      expect(test.noteRequests).toEqual([]);
    }
  }),
);

it.effect('refuses a retained foreign-tenant grant with nothing of it read, returned or changed', () =>
  Effect.gen(function* foreignRetainedTenant() {
    const row: OAuthGrantRecord = {
      ...retainedGrant,
      // Keep principal and company IDs identical: tenant equality itself must be enforced.
      tenantId: foreignTenantId,
    };
    const test = yield* fixture({ readableModules: ['work.tasks'], rows: [row] });
    const failure = yield* test.grants.get(row.grantId).pipe(Effect.flip);
    expect(Predicate.isTagged(failure, 'ConnectionsUnavailable')).toBe(true);
    expect(test.authorityReads).toEqual([]);
    expect(test.noteRequests).toEqual([]);
    expect(test.events).toEqual([]);
  }),
);

it.effect('lists nothing from another company: a foreign-company row fails the list before any authority read', () =>
  Effect.gen(function* foreignCompanyList() {
    const row: OAuthGrantRecord = { ...retainedGrant, legalEntityId: foreignCompanyId };
    const test = yield* fixture({ readableModules: ['work.tasks'], rows: [row] });
    const failure = yield* test.grants.list(filter).pipe(Effect.flip);
    expect(Predicate.isTagged(failure, 'ConnectionsUnavailable')).toBe(true);
    expect(test.authorityReads).toEqual([]);
    expect(test.noteRequests).toEqual([]);
  }),
);

it.effect('neither updates nor revokes a foreign-company grant, and reads no authority for it', () =>
  Effect.gen(function* foreignCompanyMutations() {
    const row: OAuthGrantRecord = { ...retainedGrant, legalEntityId: foreignCompanyId };
    const test = yield* fixture({ readableModules: ['work.tasks'], rows: [row] });
    const updateFailure = yield* test.grants
      .update({
        actorPrincipalId: principal.principalId,
        grantId: row.grantId,
        modules: [{ access: 'read', moduleId: AgentModuleKeySchema.make('work.tasks') }],
        writePolicy: 'read_only',
      })
      .pipe(Effect.flip);
    const revokeFailure = yield* test.grants
      .revoke({
        actorPrincipalId: principal.principalId,
        grantId: row.grantId,
        reasonCode: 'admin',
        reasonText: 'Removed by administrator',
      })
      .pipe(Effect.flip);
    expect(Predicate.isTagged(updateFailure, 'ConnectionsUnavailable')).toBe(true);
    expect(Predicate.isTagged(revokeFailure, 'ConnectionsUnavailable')).toBe(true);
    expect(test.events).toEqual([]);
    expect(test.authorityReads).toEqual([]);
  }),
);

it.effect('neither updates nor revokes a foreign-tenant grant, and writes no audit or token change for it', () =>
  Effect.gen(function* foreignTenantMutations() {
    const row: OAuthGrantRecord = { ...retainedGrant, tenantId: foreignTenantId };
    const test = yield* fixture({ readableModules: ['work.tasks'], rows: [row] });
    const failure = yield* test.grants
      .revoke({
        actorPrincipalId: principal.principalId,
        grantId: row.grantId,
        reasonCode: 'admin',
        reasonText: 'Removed by administrator',
      })
      .pipe(Effect.flip);
    expect(Predicate.isTagged(failure, 'ConnectionsUnavailable')).toBe(true);
    expect(test.events).toEqual([]);
  }),
);

it.effect('never turns a denied retained-owner audit read into an empty successful note set', () =>
  Effect.gen(function* noteFailure() {
    const test = yield* fixture({ notesFail: true, rows: [revoked] });
    const failure = yield* test.grants.get(revoked.grantId).pipe(Effect.flip);
    expect(Predicate.isTagged(failure, 'ConnectionsUnavailable')).toBe(true);
    // The public boundary retains the typed owner failure, including the governed Read cause.
    expect(failure).toMatchObject({ cause: { cause: noteDenied } });
  }),
);

it.effect('keeps request-bound native services isolated across companies and transport carriers', () =>
  Effect.gen(function* isolatedRequests() {
    const otherRequest: GrantAdminRequest = {
      principal: { ...principal, legalEntityId: foreignCompanyId },
      transport: { correlationId: 'other-request', traceId: 'other-trace' },
    };
    const first = yield* fixture({ rows: [revoked] });
    const second = yield* fixture({ request: otherRequest, rows: [{ ...revoked, legalEntityId: foreignCompanyId }] });
    yield* second.grants.get(revoked.grantId);
    yield* first.grants.get(revoked.grantId);
    expect(first.noteRequests).toMatchObject([{ principal, transport }]);
    expect(second.noteRequests).toMatchObject([otherRequest]);
  }),
);

it.effect('retains native authority, catalog, credentials and mutation owners from construction', () =>
  Effect.gen(function* retainedMethodDependencies() {
    const first = yield* fixture({ readableModules: ['work.tasks'] });
    const second = yield* fixture({ auditFails: true });
    const found = yield* first.grants.get(retainedGrant.grantId).pipe(Effect.provideContext(second.dependencies));
    expect(Option.isSome(found) && found.value.modules.map((module) => module.moduleId)).toEqual(['work.tasks']);
    yield* first.grants
      .update({
        actorPrincipalId: principal.principalId,
        grantId: retainedGrant.grantId,
        modules: [{ access: 'read', moduleId: AgentModuleKeySchema.make('work.tasks') }],
        writePolicy: 'read_only',
      })
      .pipe(Effect.provideContext(second.dependencies));
    yield* first.grants
      .revoke({
        actorPrincipalId: principal.principalId,
        grantId: retainedGrant.grantId,
        reasonCode: 'admin',
        reasonText: 'Removed by administrator',
      })
      .pipe(Effect.provideContext(second.dependencies));
    expect(first.events).toEqual([
      'access-updated',
      'audit',
      'grant-disabled',
      'binding-disabled',
      'tokens-deleted',
      'audit',
    ]);
    expect(second.events).toEqual([]);
    expect(second.authorityReads).toEqual([]);
  }),
);

it.effect('deduplicates authority by acting principal and company and bounds independent reads to two', () =>
  Effect.gen(function* boundedReads() {
    const identities = [
      '00000000-0000-4000-8000-000000000031',
      '00000000-0000-4000-8000-000000000032',
      '00000000-0000-4000-8000-000000000033',
    ] as const;
    const [first, second, third] = identities;
    const rows: readonly OAuthGrantRecord[] = [first, second, third, first].map((actingPrincipalId, index) => ({
      ...retainedGrant,
      actingPrincipalId,
      grantId: `grant-${index}`,
      status: 'superseded',
    }));
    const overlappingReads = yield* Deferred.make<boolean>();
    const test = yield* fixture({
      rows,
      // Hold the first read until the second actually starts, independent of scheduler timing.
      waitForScopeRead: (concurrentReads) =>
        (concurrentReads === 2 ? Deferred.succeed(overlappingReads, true) : Effect.void).pipe(
          Effect.andThen(Deferred.await(overlappingReads)),
          Effect.asVoid,
        ),
    });
    const result = yield* test.grants.list(filter);
    expect(result).toHaveLength(4);
    expect(test.authorityReads.toSorted()).toEqual(identities);
    expect(test.maxReads()).toBe(2);
  }),
);

it.effect('rejects empty, unoffered and write requests beyond the native read authority before mutation', () =>
  Effect.gen(function* nativeModuleCeiling() {
    const test = yield* fixture({ readableModules: ['work.tasks'] });
    const deniedModules: readonly (readonly AgentModuleGrant[])[] = [
      [],
      [{ access: 'read', moduleId: AgentModuleKeySchema.make('other.module') }],
      [{ access: 'write', moduleId: AgentModuleKeySchema.make('work.tasks') }],
    ];
    for (const modules of deniedModules) {
      const failure = yield* test.grants
        .update({
          actorPrincipalId: principal.principalId,
          grantId: retainedGrant.grantId,
          modules,
          writePolicy: 'read_only',
        })
        .pipe(Effect.flip);
      expect(failure).toMatchObject({ cause: { _tag: 'ConnectionForbidden', code: 'modules_forbidden' } });
      expect(test.events).toEqual([]);
    }
  }),
);

it.effect('encodes both module snapshots before the native update can mutate the grant', () =>
  Effect.gen(function* encodingBeforeMutation() {
    const modules = yield* Schema.decodeUnknownEffect(OAuthGrantModulesSchema.members[1])([
      { access: 'read', moduleId: AgentModuleKeySchema.make('work.tasks') },
    ]);
    const row: OAuthGrantRecord = {
      ...retainedGrant,
      modules: Array.from({ length: 101 }, () => modules).flat(),
    };
    const test = yield* fixture({ readableModules: ['work.tasks'], rows: [row] });
    const failure = yield* test.grants
      .update({
        actorPrincipalId: principal.principalId,
        grantId: row.grantId,
        modules: modules.map((module) => ({ ...module, moduleId: AgentModuleKeySchema.make(module.moduleId) })),
        writePolicy: 'read_only',
      })
      .pipe(Effect.flip);
    expect(Predicate.isTagged(failure, 'ConnectionsUnavailable')).toBe(true);
    expect(failure).toMatchObject({ cause: { cause: { _tag: 'SchemaError' } } });
    expect(test.events).toEqual([]);
  }),
);

it.effect('propagates native update audit failure after mutation instead of returning success', () =>
  Effect.gen(function* updateAuditFailure() {
    const test = yield* fixture({ auditFails: true, readableModules: ['work.tasks'] });
    const failure = yield* test.grants
      .update({
        actorPrincipalId: principal.principalId,
        grantId: retainedGrant.grantId,
        modules: [{ access: 'read', moduleId: AgentModuleKeySchema.make('work.tasks') }],
        writePolicy: 'read_only',
      })
      .pipe(Effect.flip);
    expect(Predicate.isTagged(failure, 'ConnectionsUnavailable')).toBe(true);
    expect(failure).toMatchObject({ cause: { cause: auditDenied } });
    expect(test.events).toEqual(['access-updated', 'audit']);
  }),
);

it.effect('preserves revoke disablement, credential cleanup and failing native audit ordering', () =>
  Effect.gen(function* revokeAuditFailure() {
    const test = yield* fixture({ auditFails: true });
    const failure = yield* test.grants
      .revoke({
        actorPrincipalId: principal.principalId,
        grantId: retainedGrant.grantId,
        reasonCode: 'admin',
        reasonText: 'Removed by administrator',
      })
      .pipe(Effect.flip);
    expect(Predicate.isTagged(failure, 'ConnectionsUnavailable')).toBe(true);
    expect(failure).toMatchObject({ cause: { cause: auditDenied } });
    expect(test.events).toEqual(['grant-disabled', 'binding-disabled', 'tokens-deleted', 'audit']);
  }),
);

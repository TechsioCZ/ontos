import { v1 } from '@authzed/authzed-node';

import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import type { SpiceDbPermissionClient } from '../../src/permissions/client.ts';
import { makeContextAccess, toIdentityNamespaceAccessObjectId } from '../../src/permissions/context-access.ts';
import {
  IDENTITY_NAMESPACE_PERMISSION_KEYS,
  TENANT_PERMISSION_KEYS,
} from '../../src/permissions/context-permissions.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const otherTenantId = '10000000-0000-4000-8000-000000000002';
const enrollmentPrincipalId = '30000000-0000-4000-8000-000000000011';
const memberPrincipalId = '30000000-0000-4000-8000-000000000012';
const relationOnlyPrincipalId = '30000000-0000-4000-8000-000000000013';
const administratorPrincipalId = '30000000-0000-4000-8000-000000000014';
const namespaceA = 'namespace-a';
const namespaceB = 'namespace-b';
const namespaceD = 'namespace-d';

const responseFor = (
  request: v1.CheckBulkPermissionsRequest,
  permissionships: readonly v1.CheckPermissionResponse_Permissionship[],
) =>
  v1.CheckBulkPermissionsResponse.create({
    pairs: request.items.map((item, index) =>
      v1.CheckBulkPermissionsPair.create({
        request: item,
        response: {
          item: v1.CheckBulkPermissionsResponseItem.create({
            permissionship: permissionships[index] ?? v1.CheckPermissionResponse_Permissionship.UNSPECIFIED,
          }),
          oneofKind: 'item',
        },
      }),
    ),
  });

const makeClient = (handle: SpiceDbPermissionClient['checkBulkPermissions']): SpiceDbPermissionClient => ({
  checkBulkPermissions: handle,
  checkPermission: () => Effect.die(new Error('Single permission checks are not part of ContextAccess')),
  close: () => {},
});

it('keeps identity provisioning to one neutral namespace capability', () => {
  expect(TENANT_PERMISSION_KEYS).toEqual([
    'access',
    'impersonate',
    'manage_identity',
    'manage_party_identity',
    'manage_party_relationships',
    'merge_party_identity',
    'read_party_identity',
    'read_people',
    'review_party_identity',
    'select_context',
  ]);
  expect(IDENTITY_NAMESPACE_PERMISSION_KEYS).toEqual(['provision']);
});

it.effect('checks exact Tenant/namespace grants and keeps admin authority separate', () =>
  Effect.gen(function* identityNamespacePermissionChecks() {
    const namespaceAObjectId = toIdentityNamespaceAccessObjectId(tenantId, namespaceA) ?? '';
    const namespaceBObjectId = toIdentityNamespaceAccessObjectId(tenantId, namespaceB) ?? '';
    const namespaceDObjectId = toIdentityNamespaceAccessObjectId(tenantId, namespaceD) ?? '';
    const namespaceObjects = new Map([
      [namespaceAObjectId, { provisioners: new Set([enrollmentPrincipalId]), tenantId }],
      [namespaceBObjectId, { provisioners: new Set<string>(), tenantId }],
      [namespaceDObjectId, { provisioners: new Set([relationOnlyPrincipalId]), tenantId }],
    ]);
    const tenantMembers = new Map([
      [tenantId, new Set([enrollmentPrincipalId, memberPrincipalId, administratorPrincipalId])],
      [otherTenantId, new Set<string>()],
    ]);
    const access = makeContextAccess(
      makeClient((request) =>
        Effect.succeed(
          responseFor(
            request,
            request.items.map((item) => {
              const principalId = item.subject?.object?.objectId ?? '';
              if (item.resource?.objectType === 'identity_namespace') {
                const namespace = namespaceObjects.get(item.resource.objectId);
                return namespace !== undefined &&
                  tenantMembers.get(namespace.tenantId)?.has(principalId) === true &&
                  namespace.provisioners.has(principalId)
                  ? v1.CheckPermissionResponse_Permissionship.HAS_PERMISSION
                  : v1.CheckPermissionResponse_Permissionship.NO_PERMISSION;
              }
              if (item.resource?.objectType === 'tenant' && item.permission === 'manage_identity') {
                return principalId === administratorPrincipalId
                  ? v1.CheckPermissionResponse_Permissionship.HAS_PERMISSION
                  : v1.CheckPermissionResponse_Permissionship.NO_PERMISSION;
              }
              return v1.CheckPermissionResponse_Permissionship.NO_PERMISSION;
            }),
          ),
        ),
      ),
    );

    expect(access.identityNamespaces).toBeDefined();
    expect(
      yield* (
        access.identityNamespaces?.({
          authenticationNamespaceIds: [namespaceA, namespaceB],
          principalId: enrollmentPrincipalId,
          tenantId,
        }) ?? Effect.succeed([])
      ),
    ).toEqual([
      { decision: 'allowed', key: namespaceA },
      { decision: 'denied', key: namespaceB },
    ]);
    expect(
      yield* (
        access.identityNamespaces?.({
          authenticationNamespaceIds: [namespaceA],
          principalId: memberPrincipalId,
          tenantId,
        }) ?? Effect.succeed([])
      ),
    ).toEqual([{ decision: 'denied', key: namespaceA }]);
    expect(
      yield* (
        access.identityNamespaces?.({
          authenticationNamespaceIds: [namespaceD],
          principalId: relationOnlyPrincipalId,
          tenantId,
        }) ?? Effect.succeed([])
      ),
    ).toEqual([{ decision: 'denied', key: namespaceD }]);
    expect(
      yield* access.tenants({
        permission: 'manage_identity',
        principalId: enrollmentPrincipalId,
        tenantIds: [tenantId],
      }),
    ).toEqual([{ decision: 'denied', key: tenantId }]);
    expect(
      yield* access.tenants({
        permission: 'manage_identity',
        principalId: administratorPrincipalId,
        tenantIds: [tenantId],
      }),
    ).toEqual([{ decision: 'allowed', key: tenantId }]);
  }),
);

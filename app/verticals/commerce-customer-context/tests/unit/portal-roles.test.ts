import { readFileSync } from 'node:fs';

import { AccessCatalogModulesSchema, buildAccessCatalogRelease } from '@app/core-runtime/access/catalog';
import { ModuleKeySchema } from '@app/core-runtime/access/ids';
import { compilePortalRole, portalRoleRelease } from '@app/core-runtime/access/portal';
import type { AccessPortalRole } from '@app/core-runtime/access/portal';
import { DateTime, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { COUNTERPARTY_PERMISSION_CATALOG } from '../../shared/domain/permission-catalog.ts';
import { claimCounterpartyAccessInvitationAction } from '../../src/actions/claim-counterparty-access-invitation.action.ts';
import { issueStorefrontDiscoveryProofRead } from '../../src/api/issue-storefront-discovery-proof.read.ts';
import { counterpartyPermissionByOperation } from '../../src/persistence/owner-authorization-overlay.ts';
import {
  COUNTERPARTY_CUSTOMER_PORTAL_ROLE,
  COUNTERPARTY_INVITEE_PORTAL_ROLE,
  RETAIL_CUSTOMER_PORTAL_ROLE,
} from '../../src/portal-access/portal-roles.ts';

const MODULE_KEY = ModuleKeySchema.make('commerce.customer-context');
const ROLES = [RETAIL_CUSTOMER_PORTAL_ROLE, COUNTERPARTY_INVITEE_PORTAL_ROLE, COUNTERPARTY_CUSTOMER_PORTAL_ROLE];

/** The declarations the checked-in authorization catalog publishes for this module. */
const { modules } = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ modules: AccessCatalogModulesSchema })),
)(readFileSync(new URL('../../../../topology/authorization-catalog.json', import.meta.url), 'utf-8'));
const commerceModule = modules.find(({ moduleId }) => moduleId === MODULE_KEY);
const descriptors = (commerceModule?.descriptors ?? []).map((descriptor) => ({
  ...descriptor,
  accessFieldGroups: descriptor.accessFieldGroups ?? [],
}));
const declarations = new Map<string, { readonly kind: string; readonly modes: readonly string[] }>(
  descriptors.flatMap(({ accessDeclaration, accessFieldGroups }) =>
    [accessDeclaration, ...accessFieldGroups].map((declaration) => [String(declaration.key), declaration] as const),
  ),
);
const capabilityOfEntrypoint = new Map<string, string>(
  descriptors.map(({ accessDeclaration, entrypoint }) => [
    String(entrypoint.entrypointKey),
    String(accessDeclaration.key),
  ]),
);
const fieldGroupsOf = new Map<string, readonly string[]>(
  descriptors.map(({ accessDeclaration, accessFieldGroups }) => [
    String(accessDeclaration.key),
    accessFieldGroups.map(({ key }) => String(key)),
  ]),
);

const release = Result.getOrThrow(
  buildAccessCatalogRelease({
    installedModuleKeys: [MODULE_KEY],
    modules: commerceModule === undefined ? [] : [commerceModule],
    publishedAt: DateTime.toDateUtc(DateTime.makeUnsafe('2026-11-05T09:00:00Z')),
  }),
);

/** The rows Core reads for a role: the entries of its capabilities in one published release. */
const releaseRowsOf = (role: AccessPortalRole) =>
  release.entries
    .filter((entry) => role.capabilities.includes(entry.key))
    .map((entry) => ({
      catalogSnapshotId: release.id,
      digest: release.digest,
      entryJson: entry,
      publishedAt: release.publishedAt,
    }));

describe('Commerce portal roles', () => {
  it('names only run-mode capabilities this module declares', () => {
    for (const role of ROLES) {
      for (const capability of role.capabilities) {
        expect(declarations.get(capability)?.modes, `${role.key}: ${capability}`).toContain('run');
      }
    }
  });

  it('opens the claim alone to an invited recipient', () => {
    expect(COUNTERPARTY_INVITEE_PORTAL_ROLE.capabilities).toEqual([
      claimCounterpartyAccessInvitationAction.descriptor.accessDeclaration?.key,
    ]);
  });

  it('opens exactly the entrypoints a grantable Counterparty Permission protects and the own subject list', () => {
    const protectedCapabilities = [...counterpartyPermissionByOperation].flatMap(([entrypoint, permission]) => {
      const descriptor = COUNTERPARTY_PERMISSION_CATALOG[permission];
      const capability = capabilityOfEntrypoint.get(entrypoint);
      return (descriptor.customerDelegable || descriptor.internalGrantable) && capability !== undefined
        ? [capability, ...(fieldGroupsOf.get(capability) ?? [])]
        : [];
    });
    // The own list names no Counterparty, so no Permission lists it; its owner query narrows to the person's grants.
    // The change lookup names no record either: Core finds only the person's own invocation (#1423). The discovery
    // proof names its company only as a selection, which its owner rule checks against the person's own grant.
    const expected = new Set([
      ...protectedCapabilities,
      'commerce.customer-context.customer-change-commit.read',
      'commerce.customer-context.issue-storefront-discovery-proof.read',
      'commerce.customer-context.issue-purchase-purpose-context.read',
      'commerce.customer-context.portal-counterparty-subjects.read',
    ]);
    expect(counterpartyPermissionByOperation.has('commerce.customer-context.api.portal-counterparty-subjects')).toBe(
      false,
    );
    expect(new Set(COUNTERPARTY_CUSTOMER_PORTAL_ROLE.capabilities)).toEqual(expected);
  });

  it('opens the discovery proof read in run mode to a Retail customer and a company representative alike', () => {
    // Core's gate admits the proof read only for a holder of a run cell of exactly its declared capability; the
    // storefront edge asks it under the signed-in person's own credential, for Retail and for a business buyer.
    const capability = String(issueStorefrontDiscoveryProofRead.descriptor.accessDeclaration?.key);
    expect(capability).toBe('commerce.customer-context.issue-storefront-discovery-proof.read');
    for (const role of [RETAIL_CUSTOMER_PORTAL_ROLE, COUNTERPARTY_CUSTOMER_PORTAL_ROLE]) {
      const pinned = Result.getOrThrow(portalRoleRelease(role, releaseRowsOf(role)));
      const cells = Result.getOrThrow(compilePortalRole(role, pinned));
      expect(
        cells.filter(({ capabilityKey }) => String(capabilityKey) === capability).map(({ mode }) => mode),
        role.key,
      ).toEqual(['run']);
    }
    expect(COUNTERPARTY_INVITEE_PORTAL_ROLE.capabilities).not.toContain(capability);
  });

  it("opens the customer's own purchase-purpose context issue to a Retail customer and a Buyer: the edge asks it with their own credential before the Cart", () => {
    for (const role of [RETAIL_CUSTOMER_PORTAL_ROLE, COUNTERPARTY_CUSTOMER_PORTAL_ROLE]) {
      expect(role.capabilities, role.key).toContain('commerce.customer-context.issue-purchase-purpose-context.read');
    }
  });

  it('opens the own subject list of `GET /storefront/v1/me` in run mode to a Retail customer', () => {
    const pinned = Result.getOrThrow(
      portalRoleRelease(RETAIL_CUSTOMER_PORTAL_ROLE, releaseRowsOf(RETAIL_CUSTOMER_PORTAL_ROLE)),
    );
    const cells = Result.getOrThrow(compilePortalRole(RETAIL_CUSTOMER_PORTAL_ROLE, pinned));
    expect(
      cells.flatMap(({ capabilityKey, mode, selector }) =>
        String(capabilityKey) === capabilityOfEntrypoint.get('commerce.customer-context.api.portal-access-subjects')
          ? [{ mode, selector }]
          : [],
      ),
    ).toEqual([{ mode: 'run', selector: { _tag: 'all' } }]);
  });

  it('never gives a Retail customer an administrative capability', () => {
    for (const capability of RETAIL_CUSTOMER_PORTAL_ROLE.capabilities) {
      expect(declarations.get(capability)?.kind, capability).not.toBe('admin');
    }
  });

  it('lets an authorized Counterparty assignment author open exact receipt recovery', () => {
    expect(COUNTERPARTY_CUSTOMER_PORTAL_ROLE.capabilities).toContain(
      'commerce.customer-context.counterparty-price-group.assign',
    );
    expect(COUNTERPARTY_CUSTOMER_PORTAL_ROLE.capabilities).toContain(
      'commerce.customer-context.customer-price-group-assignment-receipt.read',
    );
    expect(RETAIL_CUSTOMER_PORTAL_ROLE.capabilities).not.toContain(
      'commerce.customer-context.customer-price-group-assignment-receipt.read',
    );
  });

  it('compiles each role into one run cell per capability against a release of this module', () => {
    for (const role of ROLES) {
      const pinned = Result.getOrThrow(portalRoleRelease(role, releaseRowsOf(role)));
      const cells = Result.getOrThrow(compilePortalRole(role, pinned));
      expect(new Set(cells.map(({ capabilityKey }) => capabilityKey))).toEqual(new Set(role.capabilities));
      expect(cells).toHaveLength(role.capabilities.length);
      expect(cells.every(({ mode }) => mode === 'run')).toBe(true);
    }
  });
});

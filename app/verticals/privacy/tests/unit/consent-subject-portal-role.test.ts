import { readFileSync } from 'node:fs';

import { AccessCatalogModulesSchema, buildAccessCatalogRelease } from '@app/core-runtime/access/catalog';
import { ModuleKeySchema } from '@app/core-runtime/access/ids';
import { compilePortalRole, portalRoleRelease } from '@app/core-runtime/access/portal';
import { PRIVACY_CONSENT_SUBJECT_PORTAL_ROLE as role } from '@app/privacy-contracts/portal-roles';
import { DateTime, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { ownConsentWithdrawAction } from '../../src/actions/own-consent-withdraw.action.ts';
import { ownChangeCommitRead } from '../../src/api/own-change-commit.read.ts';
import { ownConsentsRead } from '../../src/api/own-consents.read.ts';

const moduleKey = ModuleKeySchema.make('privacy.core');
const { modules } = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ modules: AccessCatalogModulesSchema })),
)(readFileSync(new URL('../../../../topology/authorization-catalog.json', import.meta.url), 'utf-8'));

it('holds exactly the own-Consent capabilities and compiles them in run mode against a Privacy release', () => {
  expect(role.capabilities).toEqual([
    ownChangeCommitRead.descriptor.accessDeclaration?.key,
    ownConsentsRead.descriptor.accessDeclaration?.key,
    ownConsentWithdrawAction.descriptor.accessDeclaration?.key,
  ]);
  const release = Result.getOrThrow(
    buildAccessCatalogRelease({
      installedModuleKeys: [moduleKey],
      modules: modules.filter(({ moduleId }) => moduleId === moduleKey),
      publishedAt: DateTime.toDateUtc(DateTime.makeUnsafe('2026-12-01T09:00:00Z')),
    }),
  );
  const rows = release.entries
    .filter((entry) => role.capabilities.includes(entry.key))
    .map((entry) => ({
      catalogSnapshotId: release.id,
      digest: release.digest,
      entryJson: entry,
      publishedAt: release.publishedAt,
    }));
  const cells = Result.getOrThrow(compilePortalRole(role, Result.getOrThrow(portalRoleRelease(role, rows))));

  expect(cells.map(({ capabilityKey, mode }) => [capabilityKey, mode])).toEqual(
    role.capabilities.map((capability) => [capability, 'run']),
  );
});

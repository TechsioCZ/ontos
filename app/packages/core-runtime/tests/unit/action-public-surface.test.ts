import { ActionPermission as RuntimeActionPermission } from '@app/core-runtime/actions/runtime-wiring';
import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { computeActionRequestHash, computeCanonicalValueHash } from '../../src/actions/canonical-value-hash.ts';

const publicSurface = await import('../../src/index.ts');

const principal = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authBindingId: '00000000-0000-4000-8000-000000000004',
  authContextRef: 'better-auth-session:action-public-surface',
  authMethod: 'session',
  principalId: '00000000-0000-4000-8000-000000000002',
  tenantId: '00000000-0000-4000-8000-000000000001',
});

it('ignores object key order but binds the request hash to nested payload values', () => {
  const request = {
    actionKey: 'shell.test.hash',
    owningModuleKey: 'shell.core',
    principal,
    schemaVersion: '1',
    target: {
      targetModuleKey: 'shell.core',
      targetResourceId: 'primary',
      targetResourceType: 'test-state',
    },
  };
  const hash = (nested: Record<string, number>) =>
    computeActionRequestHash({ ...request, normalizedPayload: { nested, values: ['first', 'second'] } });
  const payload = { alpha: 1, beta: 2 };
  const original = hash(payload);
  expect(hash(Object.fromEntries(Object.entries(payload).toReversed()))).toBe(original);
  expect(hash({ alpha: 1, beta: 3 })).not.toBe(original);
});

it('rejects cyclic values instead of producing an unstable request hash', () => {
  const cyclic: unknown[] = [];
  cyclic.push(cyclic);

  expect(() =>
    computeActionRequestHash({
      actionKey: 'shell.test.hash',
      normalizedPayload: cyclic,
      owningModuleKey: 'shell.core',
      principal,
      schemaVersion: '1',
      target: {},
    }),
  ).toThrow();
});

it('canonical hashing distinguishes literal objects from internal value types', () => {
  expect(computeCanonicalValueHash()).not.toBe(computeCanonicalValueHash({ $undefined: true }));
  expect(computeCanonicalValueHash(Number.NaN)).not.toBe(computeCanonicalValueHash({ $number: 'NaN' }));
  expect(computeCanonicalValueHash(-0)).not.toBe(computeCanonicalValueHash(0));
});

it('publishes only the narrow server Action surface', () => {
  expect('ActionRuntime' in publicSurface).toBe(true);
  expect('defineAction' in publicSurface).toBe(true);
  expect('defineGlobalPolicy' in publicSurface).toBe(true);
  expect('defineMicroverticalPolicy' in publicSurface).toBe(true);
  expect('defineActionResourcePermission' in publicSurface).toBe(true);
  expect('LEGAL_ENTITY_PERMISSION_KEYS' in publicSurface).toBe(true);
  expect('TENANT_PERMISSION_KEYS' in publicSurface).toBe(true);
  expect('denyPolicy' in publicSurface).toBe(true);
  expect('ActionPolicyDenied' in publicSurface).toBe(true);
  expect('ActionPolicyEvaluationError' in publicSurface).toBe(true);
  expect('ActionPermissionDenied' in publicSurface).toBe(true);
  expect('ActionPermissionCheckError' in publicSurface).toBe(true);
  expect('resolveActionCommit' in publicSurface).toBe(true);
  expect('findPostgresFailure' in publicSurface).toBe(true);
  expect('ActionRepository' in publicSurface).toBe(false);
  expect('ActionRepositoryLive' in publicSurface).toBe(false);
  expect('createActionCollector' in publicSurface).toBe(false);
  expect('makeActionRepository' in publicSurface).toBe(false);
  expect('makeActionPreparationProbe' in publicSurface).toBe(false);
  expect('ActionPreparationObservation' in publicSurface).toBe(false);
  expect('finalizePolicyDenial' in publicSurface).toBe(false);
  expect('isActionPolicy' in publicSurface).toBe(false);
  expect('ActionPermission' in publicSurface).toBe(false);
  expect('ActionPermissionLive' in publicSurface).toBe(false);
  expect('SpiceDbConfig' in publicSurface).toBe(false);
  expect('createPermissionCheckClient' in publicSurface).toBe(false);
  expect('makeActionPermissionService' in publicSurface).toBe(false);
  expect('Pool' in publicSurface).toBe(false);
});

it('publishes the contextual permission tag through the server wiring port', () => {
  expect(RuntimeActionPermission.key).toBe('@app/core-runtime/permissions/service/ActionPermission');
});

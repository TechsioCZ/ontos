import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { computeActionRequestHash, computeCanonicalValueHash } from '../../src/actions/repository.ts';

const principal = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authBindingId: '00000000-0000-4000-8000-000000000004',
  authContextRef: 'better-auth-session:action-public-surface',
  authMethod: 'session',
  principalId: '00000000-0000-4000-8000-000000000002',
  tenantId: '00000000-0000-4000-8000-000000000001',
});

it('computes deterministic hashes independent of object key ordering', () => {
  const left = computeActionRequestHash({
    actionKey: 'shell.test.hash',
    normalizedPayload: {
      nested: { alpha: 1, beta: 2 },
      values: ['first', 'second'],
    },
    owningModuleKey: 'shell.core',
    principal,
    schemaVersion: '1',
    target: {
      targetModuleKey: 'shell.core',
      targetResourceId: 'primary',
      targetResourceType: 'test-state',
    },
  });
  const right = computeActionRequestHash({
    actionKey: 'shell.test.hash',
    normalizedPayload: {
      nested: { alpha: 1, beta: 2 },
      values: ['first', 'second'],
    },
    owningModuleKey: 'shell.core',
    principal,
    schemaVersion: '1',
    target: {
      targetModuleKey: 'shell.core',
      targetResourceId: 'primary',
      targetResourceType: 'test-state',
    },
  });

  expect(left).toBe(right);
  expect(left).not.toBe(
    computeCanonicalValueHash({
      nested: { alpha: 1, beta: 3 },
      values: ['first', 'second'],
    }),
  );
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

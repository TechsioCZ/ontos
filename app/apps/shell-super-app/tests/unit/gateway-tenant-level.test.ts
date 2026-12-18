import { expect, it } from 'effect-rstest';

import { isTenantLevelAudience } from '../../api/auth/gateway-tenant-level.ts';

const contractWith = (legalEntityScopes: readonly string[]) =>
  JSON.stringify({
    manifest: {
      publicSurface: {
        actions: legalEntityScopes.map((legalEntityScope, index) => ({
          actionKey: `action-${index}`,
          legalEntityScope,
        })),
      },
    },
  });

const modules = [
  { contractDocument: contractWith(['forbidden', 'forbidden']), deployment: { appId: 'content' } },
  { contractDocument: contractWith(['forbidden', 'required']), deployment: { appId: 'catalog' } },
  { contractDocument: contractWith(['forbidden', 'optional']), deployment: { appId: 'mixed' } },
  { contractDocument: contractWith([]), deployment: { appId: 'empty' } },
  { contractDocument: '{ not json', deployment: { appId: 'broken' } },
];

it('admits a tenant-level module whose every Action declares no company', () => {
  expect(isTenantLevelAudience(modules, 'content')).toBe(true);
});

it('keeps a company-level module on the selected company when any Action requires one', () => {
  expect(isTenantLevelAudience(modules, 'catalog')).toBe(false);
});

it('keeps a module with an optional company Action on the selected company', () => {
  expect(isTenantLevelAudience(modules, 'mixed')).toBe(false);
});

it('does not treat a module without Actions as tenant-level', () => {
  expect(isTenantLevelAudience(modules, 'empty')).toBe(false);
});

it('keeps the selected company when the module contract cannot be read', () => {
  expect(isTenantLevelAudience(modules, 'broken')).toBe(false);
});

it('keeps the selected company for an audience that is not an installed module', () => {
  expect(isTenantLevelAudience(modules, 'shell-super-app')).toBe(false);
});

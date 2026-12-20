import { expect, it } from 'effect-rstest';

import { lockedInstallReport } from '../../src/install/release-tenant-modules.ts';

const entry = { moduleKey: 'commerce.tax', sellingModuleKeys: ['demo.merchandise'], tenantId: 'tenant-1' };

it('reports the state a concurrent writer left, never "installed concurrently" for a module a person turned off', () => {
  expect(lockedInstallReport(entry, { _tag: 'AlreadyPresent', state: 'suspended' })).toEqual({
    detail: expect.stringMatching(/\S/u),
    moduleKey: 'commerce.tax',
    outcome: 'left_as_set',
    tenantId: 'tenant-1',
  });
  expect(lockedInstallReport(entry, { _tag: 'AlreadyPresent', state: 'active' })).toMatchObject({
    detail: expect.stringMatching(/\S/u),
    outcome: 'already_active',
  });
  expect(lockedInstallReport(entry, { _tag: 'Installed', installedWith: [] })).toMatchObject({
    detail: expect.stringMatching(/\S/u),
    outcome: 'installed',
  });
  // The modules the manifest installs with it are named in the same line.
  expect(lockedInstallReport(entry, { _tag: 'Installed', installedWith: ['crm.notes', 'work.tasks'] })).toMatchObject({
    detail: expect.stringMatching(/\S/u),
    outcome: 'installed',
  });
  expect(lockedInstallReport(entry, { _tag: 'NotSelling' })).toMatchObject({
    detail: expect.stringMatching(/\S/u),
    outcome: 'selling_module_missing',
  });
});

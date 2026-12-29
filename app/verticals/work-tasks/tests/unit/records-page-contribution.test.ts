import { expect, it } from 'effect-rstest';

import { workTasksRuntimeManifest } from '../../vertical.runtime-declaration.ts';

it('opens the tasks page browser-rendered because its server markup carries interactive forms', () => {
  const page = workTasksRuntimeManifest.publicSurface.shellContributions.pages.find(
    ({ entrypoint }) => entrypoint.entrypointKey === 'work.tasks.page.records',
  );

  expect(page?.rendering).toBe('browser');
});

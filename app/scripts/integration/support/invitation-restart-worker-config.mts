import { defineConfig } from '@rstest/core';

/**
 * The one-file project of the restarted handoff worker (#1680): `invitation-communications-transport.test.mts` starts it
 * as its own OS process. It is not part of any project of the root config, so no suite ever runs it on its own.
 */
export default defineConfig({
  // what the worker logs goes straight to its own output, also when it is killed; the parent searches it
  disableConsoleIntercept: true,
  include: ['scripts/integration/support/invitation-restart-worker.spec.mts'],
  testEnvironment: 'node',
  testTimeout: 120_000,
  tools: { swc: { jsc: { parser: { disallowAmbiguousJsxLike: false, syntax: 'typescript' } } } },
});

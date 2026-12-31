import path from 'node:path';

export const nativeScriptTestGlobs = [
  'scripts/**/*.{test,spec}.{mts,mjs}',
  'e2e/akros/acceptance/*.test.mjs',
  'e2e/akros/page-times/*.test.mts',
];

/** The native runner, lint override and registration census use the same test paths. */
export const isNativeScriptTest = (file: string): boolean =>
  nativeScriptTestGlobs.some((pattern) => path.matchesGlob(file, pattern)) &&
  /^(?:[\w.-]+\/)+[\w.-]+\.(?:test|spec)\.m[jt]s$/u.test(file) &&
  file === path.posix.normalize(file) &&
  !file.split('/').includes('..');

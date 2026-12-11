import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadUltramodernConfig } from '@modern-js/ultramodern-app-tools';
import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

describe('Commerce Search native API-only build configuration', () => {
  it.effect('keeps domain source out of browser entry discovery while retaining the API', () =>
    Effect.gen(function* apiOnlyBuildConfig() {
      const appDirectory = fileURLToPath(new URL('../..', import.meta.url));
      const config = yield* Effect.promise(() =>
        loadUltramodernConfig({
          appDirectory,
          command: 'build',
          env: 'production',
        }),
      );

      expect(existsSync(path.resolve(appDirectory, 'src/module.ts'))).toBe(true);
      expect(existsSync(path.resolve(appDirectory, 'api/index.ts'))).toBe(true);
      expect(existsSync(path.resolve(appDirectory, config.source?.entriesDir ?? 'src'))).toBe(false);
      expect(config.server?.publicDir).toContain('./.dev-public');
      expect(config.dev?.setupMiddlewares).toHaveLength(1);
    }),
  );
});

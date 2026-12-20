import { defineConfig, loadConfig } from '@rstest/core';
import type { Reporter } from '@rstest/core';
import { Config, Effect, FileSystem, Schema } from 'effect';
import path from 'node:path';

import { scaffoldingRuntime as runtime } from '../scaffolding-runtime.mts';
import { integrationReporter } from './integration-reporter.mts';

const encode = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ command: Schema.String, file: Schema.String })),
);
const gate = Effect.gen(function* loadGate() {
  const { content } = yield* Effect.promise(
    async () => await loadConfig({ cwd: process.cwd(), path: 'rstest.config.ts' }),
  );
  const output = yield* Config.String('GATE_FAILURE_FILE').pipe(Config.withDefault(''));
  const workspace = yield* Config.String('GITHUB_WORKSPACE').pipe(Config.withDefault(''));
  const events = yield* Config.String('ONTOS_INTEGRATION_EVENTS').pipe(Config.withDefault(''));
  return { content, events, output, workspace };
});
const { content, events, output, workspace } = await Effect.runPromise(gate);
const config = () => {
  if (events !== '' && workspace !== '') {
    return defineConfig({
      ...content,
      reporters: ['default', 'github-actions', integrationReporter(events, path.join(workspace, 'app'))],
    });
  }
  if (output === '' || workspace === '') {
    return content;
  }
  const failures: { command: string; file: string }[] = [];
  const reporter: Reporter = {
    flushOutputStreams: false,
    onTestFileResult({ project, status, testPath }) {
      if (status !== 'fail') {
        return;
      }
      const file = path.relative(workspace, testPath);
      if (!/^app\/(?:[\w@-][\w.@-]*\/)*[\w@-][\w.@-]*\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(file)) {
        return;
      }
      // AKROS projects identify the DOM environment, not the package script that owns the file.
      const suite = /^app\/akros-storefront\/tests\/(?<suite>unit|component)\//u.exec(file)?.groups?.['suite'];
      const command = file.startsWith('app/n1-storefront/') ? 'n1' : (suite ?? project);
      if (!['scripts', 'generation', 'unit', 'component', 'n1'].includes(command)) {
        return;
      }
      failures.push({ command, file });
    },
    onTestRunEnd(): ReturnType<NonNullable<Reporter['onTestRunEnd']>> {
      if (failures.length === 0) {
        return undefined;
      }
      return runtime.runPromise(
        Effect.gen(function* recordFailures() {
          const fs = yield* FileSystem.FileSystem;
          const lines = yield* Effect.all(failures.map((failure) => encode(failure)));
          yield* fs.writeFileString(output, `${lines.join('\n')}\n`, { flag: 'a' });
        }).pipe(Effect.catchCause(() => Effect.logWarning('Could not record the failed test file.'))),
      );
    },
  };
  return defineConfig({ ...content, reporters: ['default', 'github-actions', reporter] });
};
export default config();

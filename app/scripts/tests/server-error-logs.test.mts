import { NodeServices } from '@effect/platform-node';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { ChildProcess } from 'effect/process';

import { collectToolingProcess } from './tooling-process-fixture.mts';

const probe = String.raw`import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const tools = createRequire(import.meta.resolve('@modern-js/app-tools'));
const server = createRequire(tools.resolve('@modern-js/prod-server'));
const root = path.resolve(path.dirname(server.resolve('@modern-js/server-core/node')), '../../../..');
for (const format of ['cjs', 'esm', 'esm-node']) {
  const { onError, ErrorDigest } = await import(pathToFileURL(path.join(root, 'dist', format, 'utils', format === 'cjs' ? 'error.js' : 'error.mjs')));
  const lines = [];
  const log = (...args) => lines.push(JSON.stringify(args));
  console.error = log;
  const controller = new AbortController();
  const req = new Request('https://private.invalid/auth/gateway-context?secret=1', {
    signal: controller.signal, headers: { authorization: 'Bearer secret', cookie: 'secret', 'x-custom': 'secret', 'user-agent': 'secret', 'x-api-key': 'secret' }
  });
  const monitors = { error: log, info: log };
  for (const sink of [monitors, undefined]) {
    onError(ErrorDigest.EINTER, Object.assign(new TypeError('secret'), {code:'ECONNRESET'}), sink, req);
    onError(ErrorDigest.ERENDER, new Error('secret'), sink, req);
  }
  controller.abort();
  onError(ErrorDigest.EINTER, new Error('All fibers interrupted without error'), monitors, req);
  onError(ErrorDigest.EINTER, new Error('All fibers interrupted without error'), monitors, req);
  assert.equal(lines.length, 5);
  assert.doesNotMatch(lines.join(' '), /secret|private.invalid|authorization|cookie|user-agent|x-custom|x-api-key|headers|Bearer/i);
  assert.match(lines[0], /ECONNRESET/);
  assert.match(lines[4], /499/);
}`;

it.layer(NodeServices.layer)((suite) => {
  suite.effect('the installed server reports errors without formatting requests or error messages', () =>
    Effect.gen(function* verifyServerErrors() {
      const result = yield* collectToolingProcess(
        ChildProcess.make(process.execPath, ['--input-type=module', '--eval', probe], {
          extendEnv: true,
          stderr: 'pipe',
          stdin: 'ignore',
          stdout: 'pipe',
        }),
      );
      expect(result.status, result.stderr).toBe(0);
    }),
  );
});

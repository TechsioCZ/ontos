import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { parseCiMatrices } from '../ci/ci-matrices.mts';
import { demoRelayExceptions, recordIntegrationLaunches } from './support/integration-launches.mts';

const shell = './apps/shell-super-app';
const matrices = Result.getOrThrow(
  parseCiMatrices(
    readFileSync(new URL('../ci-matrices.json', import.meta.url), 'utf-8'),
    readFileSync(new URL('../ci-matrices.demo.json', import.meta.url), 'utf-8'),
  ),
);
const owners = matrices.integration.filter(({ suite }) => suite === 'integration');

it('keeps complete, small Shell batches and separates the former straggler files', () => {
  const tasks = owners.flatMap((owner) => owner.tasks ?? []);
  const shellTasks = tasks.filter((task) => task.startsWith(`${shell}#`));
  const count = Number(shellTasks[0]?.split('/').at(-1));
  expect(Number.isSafeInteger(count)).toBe(true);
  expect(count).toBeGreaterThan(0);
  expect(shellTasks.toSorted()).toEqual(
    Array.from({ length: count }, (_, index) => `${shell}#${index + 1}/${count}`).toSorted(),
  );

  const directory = mkdtempSync(path.join(tmpdir(), 'ontos-shell-batches-'));
  try {
    const listing = path.join(directory, 'files.json');
    const cwd = fileURLToPath(new URL('../../apps/shell-super-app/', import.meta.url));
    const list = (args: readonly string[]) => {
      execFileSync(
        fileURLToPath(new URL('../../node_modules/.bin/rstest', import.meta.url)),
        ['list', '--project', 'integration', '--filesOnly', '--json', listing, ...args],
        { cwd, stdio: 'pipe' },
      );
      return Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Struct({ file: Schema.String }))))(
        readFileSync(listing, 'utf-8'),
      ).map(({ file }) => path.relative(cwd, file));
    };
    const files = list([]);
    expect(files.length).toBeGreaterThan(0);
    // Rstest applies the executor's exclusions before sharding. A bare --shard would deal the whole worlds twice.
    const executor = readFileSync(new URL('../ci/run-integration-suites.sh', import.meta.url), 'utf-8');
    const prefix = ['exec', '--', 'pnpm', '--filter', shell, 'run', 'test:integration'];
    const batches = recordIntegrationLaunches(executor, shellTasks).map(({ status, task, tokens }) => {
      expect(status, task).toBe(17);
      const start = [...prefix, '--pool.maxWorkers', '1'];
      expect(tokens.slice(0, start.length), task).toEqual(start);
      const args = tokens.slice(start.length);
      expect(args.slice(0, 2), task).toEqual(['--shard', task.slice(`${shell}#`.length)]);
      return list(args);
    });
    // Count each independently run file once, including price cases split across several whole tasks.
    const wholeTasks = tasks.filter((task) => task.startsWith('whole:'));
    const separate = new Set<string>();
    for (const { status, task, tokens } of recordIntegrationLaunches(executor, wholeTasks)) {
      if (prefix.every((token, index) => tokens[index] === token)) {
        expect(status, task).toBe(17);
        for (const file of tokens.slice(prefix.length)) {
          if (file.startsWith('--')) {
            break;
          }
          separate.add(file);
        }
      }
    }
    expect([...batches.flat(), ...separate, ...demoRelayExceptions].toSorted()).toEqual(files.toSorted());
    // Keep the Demo batches small as new Shell suites arrive.
    for (const batch of batches) {
      expect(batch.length).toBeGreaterThan(0);
      expect(batch.length).toBeLessThanOrEqual(3);
    }
    const batchOf = (filename: string) =>
      batches.findIndex((batch) => batch.some((file) => path.basename(file) === filename));
    const accessAdmin = batchOf('access-admin-shell-http.test.ts');
    const privacyDispatch = batchOf('privacy-dispatch-gateway-native.test.ts');
    expect(accessAdmin).toBeGreaterThanOrEqual(0);
    expect(privacyDispatch).toBeGreaterThanOrEqual(0);
    expect(accessAdmin).not.toBe(privacyDispatch);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

it('keeps exclusive market and pricing work on different owner runners', () => {
  const market = owners.filter(({ tasks }) => tasks?.includes('./verticals/commerce-market-catalog#1/4') === true);
  const pricing = owners.filter(({ tasks }) => tasks?.includes('whole:pricing') === true);
  expect(market).toHaveLength(1);
  expect(pricing).toHaveLength(1);
  expect(market[0]?.name).not.toBe(pricing[0]?.name);
});

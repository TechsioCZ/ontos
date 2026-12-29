import path from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import { expect, it } from 'effect-rstest';

import { layoutOf, parseCpuSnapshot, segmentCpu } from '../bench/search-foundation/cpu.mts';

const segment = { label: 'mixed', phase: 'mixed', requests: 4, window: 0 };

it.layer(NodeServices.layer)((suite) => {
  suite.effect('classifies DEV pools before transport, even with sensitive arguments and multiline process names', () =>
    Effect.gen(function* sampleFixture() {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped();
      const write = (file: string, text: string) => {
        const target = path.join(root, file);
        return fs
          .makeDirectory(path.dirname(target), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(target, text)));
      };
      yield* write('sys/fs/cgroup/cpu.max', '800000 100000\n');
      yield* write('proc/stat', 'cpu  10 20 30 40 50 60 70 80 90 100\ncpu0 1 2 3\n');
      const serve = '/private/scripts/zerops/serve-units.mts';
      const commands = [
        ['node', 'scripts/zerops/app-host.mts'],
        ['/bin/node', '--max-old-space-size=512', serve, 'commerce-search', 'commerce-storefront-api'],
        ['node', serve, 'commerce-storefront-api', 'commerce-search'],
        ['/bin/bun', serve, 'shell-super-app'],
        ['node', serve, 'private-owner', 'another-owner'],
        ['node', '.zerops/runtime/outbox-worker-host/worker.mjs'],
        ['node', 'private.mjs'],
        ['sh', '-c', `node ${serve} shell-super-app`],
      ];
      for (const [index, argv] of commands.entries()) {
        const pid = String(index + 1);
        yield* write(`proc/${pid}/cmdline`, [...argv, '--token=private\n99 1 1 1 node', ''].join('\u0000'));
        yield* write(`proc/${pid}/stat`, `${pid} (private) name\n) S 1 2 3 4 5 6 7 8 9 10 12 4 0 0 0 0 1 0 1234 0\n`);
      }
      const script = path.resolve(import.meta.dirname, '../bench/search-foundation/proc-cpu.sh');
      const wire = yield* spawner.string(ChildProcess.make('sh', [script, root]));
      expect(wire).not.toContain('private');
      expect(wire).not.toContain('99 1 1 1');
      const snapshot = parseCpuSnapshot(wire);
      expect(snapshot.cores).toBeGreaterThan(0);
      expect(snapshot.cpuMax).toBe('800000 100000');
      expect(snapshot.hostTicks).toEqual([10, 20, 30, 40, 50, 60, 70, 80]);
      expect(snapshot.processes).toHaveLength(commands.length);
      expect(snapshot.processes).toContainEqual({ pid: '8', role: 'other', start: 1234, ticks: 16 });
      expect(layoutOf(snapshot).processes).toEqual({
        'app-host': 1,
        node: 1,
        'outbox-worker-host': 1,
        owners: 1,
        shell: 1,
        'storefront-search': 2,
      });
    }),
  );
});

it('rejects arbitrary role, command, quota and counter text from an operator command', () => {
  const snapshot = parseCpuSnapshot(`cores Infinity
cpumax max 100000 | private
cpu 1 2 3 4 5 6 7 private
10 1 2 node --token=private
11 1 2 3 private
12 1 2 3 node private
13 1e5 2 3 node
14 1 2 3 __proto__
15 1 2 3 shell`);
  expect(snapshot).toEqual({
    cores: 0,
    cpuMax: 'unknown',
    hostTicks: [],
    processes: [{ pid: '15', role: 'shell', start: 3, ticks: 3 }],
  });
  expect(segmentCpu(segment, parseCpuSnapshot(''), snapshot)).toBeNull();
  const report = segmentCpu(segment, parseCpuSnapshot('15 0 0 3 shell'), snapshot);
  expect(report?.processes).toEqual([{ msPerRequest: 7.5, pid: '15', role: 'shell' }]);
});

it('accounts for replicas, reused PIDs and non-app CPU without listing unrelated processes in the layout', () => {
  const before = parseCpuSnapshot(`cpu 10 0 0 50 5 0 0 1
1 20 10 100 owners
2 40 20 200 owners
3 5 0 300 shell`);
  const after = parseCpuSnapshot(`cores 8
cpumax max 100000
cpu 40 0 5 100 15 0 0 6
1 23 11 100 owners
2 2 1 400 owners
3 5 0 300 shell
4 1 0 500 other`);
  expect(layoutOf(after)).toEqual({ cores: 8, cpuMax: 'max 100000', processes: { owners: 2, shell: 1 } });
  expect(segmentCpu(segment, before, after)).toEqual({
    ...segment,
    hostBusyPercent: 40,
    hostStealPercent: 5,
    msPerRequestTotal: 20,
    processes: [
      { msPerRequest: 10, pid: '1', role: 'owners' },
      { msPerRequest: 7.5, pid: '2', role: 'owners' },
      { msPerRequest: 2.5, pid: '4', role: 'other' },
    ],
  });
});

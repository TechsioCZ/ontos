import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'effect-rstest';
import { Config, ConfigProvider, Effect, Option, Schema } from 'effect';
import { diagnosticScope } from '../../apps/shell-super-app/tests/support/access-admin-finalizer-diagnostics.ts';

const responseEnd = 'response-end';
// A closed metadata contract also rejects leaked headers, bodies and URLs, regardless of their encoding.
const decodeEvent = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      at: Schema.DateFromString,
      code: Schema.optionalKey(Schema.OptionFromNullOr(Schema.Number)),
      complete: Schema.optionalKey(Schema.Boolean),
      event: Schema.Literals([
        'owner-start',
        'owner-exit',
        'socket-open',
        'socket-close',
        'request-start',
        'request-abort',
        responseEnd,
        'response-close',
        'owner-port-bound',
        'bounded',
        'placement-closed',
        'child-start',
        'child-exit',
      ]),
      owner: Schema.Literals(['test-owner', 'placement-owner']),
      ownerPid: Schema.optionalKey(Schema.Number),
      peerPort: Schema.optionalKey(Schema.Number),
      pid: Schema.Number,
      port: Schema.optionalKey(Schema.Number),
      requestId: Schema.optionalKey(Schema.Number),
      signal: Schema.optionalKey(Schema.OptionFromNullOr(Schema.Literal('SIGTERM'))),
      status: Schema.optionalKey(Schema.Number),
    }),
  ),
  { onExcessProperty: 'error' },
);
const events = (data: string) =>
  data
    .trim()
    .split('\n')
    .map((line) => decodeEvent(line));
const app = path.resolve(import.meta.dirname, '../..');
const observer = path.join(app, 'verticals/commerce-customer-context/tests/support/preproposal-http-diagnostics.mts');
const testOwner = 'test-owner';
const moduleInput = '--input-type=module';
const childEnvironment = Config.all({
  HOME: Config.String('HOME'),
  NODE_COMPILE_CACHE: Config.String('NODE_COMPILE_CACHE').pipe(Config.withDefault('')),
  PATH: Config.String('PATH'),
  TMPDIR: Config.String('TMPDIR').pipe(Config.withDefault('/tmp')),
}).parse(ConfigProvider.fromEnv({ preserveEmptyStrings: true }));

it.effect('retains native request completion and abort without headers, bodies or URLs, in a bounded ring', () =>
  Effect.gen(function* requestLifecycleDiagnostics() {
    const inherited = yield* childEnvironment;
    const directory = mkdtempSync(path.join(tmpdir(), 'preproposal-http-test-'));
    try {
      const result = spawnSync(
        process.execPath,
        [
          '--import',
          observer,
          moduleInput,
          '--eval',
          `
        import { createServer, request } from 'node:http';
        const server = createServer((req, res) => {
          req.resume();
          req.on('end', () => req.url.startsWith('/abort') ? res.destroy() : res.end('secret-response'));
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const port = server.address().port;
        for (const [route, id] of [['ok', 41], ['abort', 42]]) {
          await new Promise(resolve => {
            const req = request({host:'127.0.0.1', port, path:'/' + route + '?secret-url', method:'POST',
              headers:{authorization:'Bearer secret-header', 'x-ontos-preproposal-request-id':String(id)}}, res => {
                res.resume(); res.on('end', resolve);
              });
            req.on('error', resolve); req.end('secret-body');
          });
        }
        await new Promise(resolve => server.close(resolve));
      `,
        ],
        {
          encoding: 'utf-8',
          env: { ...inherited, ONTOS_PREPROPOSAL_HTTP_OWNER: testOwner, TMPDIR: directory },
          timeout: 5000,
        },
      );
      expect(result.status, result.stderr).toBe(0);
      const trace = readFileSync(
        path.join(directory, readdirSync(directory).find((name) => name.endsWith('.diag.log')) ?? ''),
        'utf-8',
      );
      const requests = events(trace);
      expect(requests).toContainEqual(expect.objectContaining({ event: responseEnd, requestId: 41, status: 200 }));
      expect(requests).toContainEqual(
        expect.objectContaining({ complete: false, event: 'response-close', requestId: 42 }),
      );
      expect(requests).toContainEqual(expect.objectContaining({ event: 'owner-exit' }));
      const bounded = spawnSync(
        process.execPath,
        [
          moduleInput,
          '--eval',
          `
        import {httpDiagnostic} from ${JSON.stringify(observer)};
        httpDiagnostic('test-owner', 'owner-port-bound', {port:12345, ownerPid:6789});
        for(let i=0;i<300;i++) httpDiagnostic('test-owner','bounded',{requestId:i});
      `,
        ],
        {
          encoding: 'utf-8',
          env: { ...inherited, ONTOS_PREPROPOSAL_HTTP_OWNER: '', TMPDIR: directory },
          timeout: 5000,
        },
      );
      expect(bounded.status, bounded.stderr).toBe(0);
      const ring = readFileSync(path.join(directory, `preproposal-http-${bounded.pid}.diag.log`), 'utf-8');
      const retained = events(ring);
      expect(retained).toHaveLength(257);
      expect(retained).toContainEqual(expect.objectContaining({ event: 'owner-port-bound', ownerPid: 6789 }));
      expect(retained.filter(({ event }) => event === 'bounded').map(({ requestId }) => requestId)).toEqual(
        Array.from({ length: 256 }, (_, index) => index + 44),
      );
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  }),
);

it.effect(
  'observes the existing Effect placement server and correlates its native request without another listener',
  () =>
    Effect.gen(function* placementDiagnostics() {
      const inherited = yield* childEnvironment;
      const directory = mkdtempSync(path.join(tmpdir(), 'preproposal-placement-test-'));
      try {
        const result = spawnSync(
          process.execPath,
          [
            moduleInput,
            '--eval',
            `
        import { NodeHttpServer, NodeHttpServerRequest, NodeRuntime } from '@effect/platform-node';
        import { Context, Effect, Layer } from 'effect';
        import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
        import { bindHttpPlacementDiagnostic, httpDiagnosticRequestId } from ${JSON.stringify(observer)};
        NodeRuntime.runMain(Effect.scoped(Effect.gen(function* placement() {
          const layer = yield* Layer.build(NodeHttpServer.layerTest);
          const server = Context.get(layer, HttpServer.HttpServer);
          const port = server.address.port;
          const unbind = bindHttpPlacementDiagnostic('placement-owner', port);
          yield* Effect.addFinalizer(() => Effect.sync(unbind));
          yield* server.serve(Effect.gen(function* respond() {
            const incoming = yield* HttpServerRequest.HttpServerRequest;
            return HttpServerResponse.text(String(httpDiagnosticRequestId(NodeHttpServerRequest.toIncomingMessage(incoming))));
          }));
          const text = yield* Effect.promise(async () => {
            const response = await fetch('http://127.0.0.1:' + port, {
              headers: { connection: 'close', 'x-ontos-preproposal-request-id': '73' }
            });
            return await response.text();
          });
          if (text !== '73') throw new Error('placement request correlation missing: ' + text);
        })));
      `,
          ],
          {
            encoding: 'utf-8',
            env: { ...inherited, ONTOS_PREPROPOSAL_HTTP_OWNER: '', TMPDIR: directory },
            timeout: 5000,
          },
        );
        expect(result.status, result.stderr).toBe(0);
        const trace = readFileSync(path.join(directory, `preproposal-http-${result.pid}.diag.log`), 'utf-8');
        const placement = events(trace);
        expect(placement).toContainEqual(expect.objectContaining({ event: 'socket-open' }));
        expect(placement).toContainEqual(
          expect.objectContaining({ event: responseEnd, owner: 'placement-owner', requestId: 73 }),
        );
        expect(placement).toContainEqual(expect.objectContaining({ event: 'placement-closed' }));
      } finally {
        rmSync(directory, { force: true, recursive: true });
      }
    }),
);

it.effect('records the actual child exit signal independently of Effect scope shutdown', () =>
  Effect.gen(function* childExitDiagnostics() {
    const inherited = yield* childEnvironment;
    const directory = mkdtempSync(path.join(tmpdir(), 'preproposal-exit-test-'));
    try {
      const result = spawnSync(
        process.execPath,
        [
          moduleInput,
          '--eval',
          `
        import { spawn } from 'node:child_process';
        import { bindNativeChildDiagnostic } from ${JSON.stringify(observer)};
        const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)']);
        bindNativeChildDiagnostic('test-owner', child.pid);
        child.kill('SIGTERM');
        await new Promise(resolve => child.on('exit', resolve));
      `,
        ],
        { encoding: 'utf-8', env: { ...inherited, TMPDIR: directory }, timeout: 5000 },
      );
      expect(result.status, result.stderr).toBe(0);
      const trace = readFileSync(path.join(directory, `preproposal-http-${result.pid}.diag.log`), 'utf-8');
      expect(events(trace)).toContainEqual(
        expect.objectContaining({ code: Option.none(), event: 'child-exit', signal: Option.some('SIGTERM') }),
      );
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  }),
);

const executable = (directory: string, name: string, content: string) => {
  const file = path.join(directory, name);
  writeFileSync(file, `#!/bin/bash\nset -eu\n${content}\n`);
  chmodSync(file, 0o755);
};

const driverPackage = 'playwright-core';
it.effect('proves the pinned Chromium on the runner itself, without the apt mirror, and fails closed', () =>
  Effect.gen(function* chromiumSetup() {
    const inherited = yield* childEnvironment;
    const directory = mkdtempSync(path.join(tmpdir(), 'chromium-setup-'));
    // The setup's own probe runs in real Node and resolves the module from the package directory, as pnpm exec does.
    for (const [location, name] of [
      ['shell', '@playwright/test'],
      ['root', driverPackage],
      ['storefront', '@e2e-dev/web'],
      ['storefront/node_modules/@e2e-dev/web', driverPackage],
    ] as const) {
      const probe = `import { appendFileSync } from 'node:fs';
      import { runInNewContext } from 'node:vm';
      const record = (event) => appendFileSync(process.env.RUNNER_TEMP + '/events', event + '\\n');
      export const chromium = { launch: async () => {
        if (process.env.MISSING_LIBRARY) throw new Error(process.env.MISSING_LIBRARY + ': cannot open shared object file');
        record('launch ${name}');
        return {
          close: async () => {
            record('close');
            if (process.env.CLOSE_FAILED) throw new Error('Failed to close Chromium');
          },
          newPage: async () => ({
            setContent: async () => record('loaded'),
            waitForFunction: async (predicate) => {
              let painted = false;
              const ready = runInNewContext('(' + predicate + ')', {
                performance: { getEntriesByName: (name, type) =>
                  painted && name === 'first-contentful-paint' && type === 'paint' ? [{}] : [] },
              });
              if (ready()) throw new Error('Accepted an unpainted page');
              await new Promise((resolve) => setImmediate(resolve));
              painted = !process.env.NO_PAINT;
              if (!ready()) throw new Error('No contentful paint');
              record('painted');
            },
            screenshot: async () => {
              record('capture');
              if (process.env.CAPTURE_FAILED) throw new Error('Unable to capture screenshot');
              return Buffer.from('png');
            },
          }),
          version: () => 'fixture',
        };
      } };`;
      const module = path.join(directory, location, 'node_modules', name);
      mkdirSync(module, { recursive: true });
      writeFileSync(path.join(module, 'package.json'), '{"exports":"./index.mjs","type":"module"}');
      writeFileSync(path.join(module, 'index.mjs'), probe);
    }
    for (const command of ['sudo', 'apt-get']) {
      executable(directory, command, `echo mirror >> "$RUNNER_TEMP/events"; exit 97`);
    }
    executable(directory, 'fc-list', `if [[ "$1" != "\${MISSING_FONT:-none}" ]]; then echo font; fi`);
    executable(
      directory,
      'mise',
      `[[ "$1 $2 $3" == 'exec -- pnpm' ]]
      shift 3
      if [[ "$1" == --filter ]]; then
        case "$2" in
          @app/shell-super-app) cd "$RUNNER_TEMP/shell" ;;
          @app/storefront-reference) cd "$RUNNER_TEMP/storefront" ;;
          *) exit 1 ;;
        esac
        shift 2
      else
        cd "$RUNNER_TEMP/root"
      fi
      [[ "$1" == exec ]]
      shift
      if [[ "$1" == node ]]; then exec "$@"; fi
      if [[ "$*" == *deps* ]]; then exec apt-get update; fi
      echo "\${PWD##*/}: $*" >> "$RUNNER_TEMP/events"
      exit "\${DOWNLOAD_STATUS:-0}"`,
    );
    const shell = ['@playwright/test', '--filter', '@app/shell-super-app'];
    const setup = (faults: Record<string, string> = {}, args = shell) => {
      writeFileSync(path.join(directory, 'events'), '');
      const result = spawnSync('/bin/bash', ['scripts/ci/install-chromium-with-diagnostics.sh', ...args], {
        cwd: app,
        encoding: 'utf-8',
        env: {
          ...inherited,
          ...faults,
          PATH: `${directory}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
          RUNNER_TEMP: directory,
        },
      });
      const steps = readFileSync(path.join(directory, 'events'), 'utf-8').trim().split('\n');
      return { output: result.stdout + result.stderr, status: result.status, steps };
    };
    const download = 'shell: playwright install chromium';
    try {
      const ready = setup();
      expect(ready.status, ready.output).toBe(0);
      expect(ready.steps).toEqual([download, 'launch @playwright/test', 'loaded', 'painted', 'capture', 'close']);

      const n1 = setup({}, [driverPackage]);
      expect(n1.status, n1.output).toBe(0);
      expect(n1.steps).toEqual([
        'root: playwright-core install chromium',
        'launch playwright-core',
        'loaded',
        'painted',
        'capture',
        'close',
      ]);

      const storefront = setup({}, ['@e2e-dev/web', '--filter', '@app/storefront-reference']);
      expect(storefront.status, storefront.output).toBe(0);
      expect(storefront.steps).toEqual([
        'storefront: e2e-web install chromium',
        'launch playwright-core',
        'loaded',
        'painted',
        'capture',
        'close',
      ]);

      const noFrame = setup({ NO_PAINT: '1' });
      expect(noFrame.status, noFrame.output).toBe(1);
      expect(noFrame.output).toContain('No contentful paint');
      expect(noFrame.steps).toEqual([download, 'launch @playwright/test', 'loaded', 'close']);

      const captureFailed = setup({ CAPTURE_FAILED: '1' });
      expect(captureFailed.status, captureFailed.output).toBe(1);
      expect(captureFailed.output).toContain('Unable to capture screenshot');
      expect(captureFailed.steps).toEqual(ready.steps);

      const bothFailed = setup({ CAPTURE_FAILED: '1', CLOSE_FAILED: '1' });
      expect(bothFailed.status, bothFailed.output).toBe(1);
      expect(bothFailed.output).toContain('Unable to capture screenshot');
      expect(bothFailed.output).toContain('Failed to close Chromium');
      expect(bothFailed.steps).toEqual(ready.steps);

      const failedDownload = setup({ DOWNLOAD_STATUS: '23' });
      expect(failedDownload.status, failedDownload.output).toBe(23);
      expect(failedDownload.steps).toEqual([download]);

      // A runner image that lost a font or a library must stop the job here and name what is missing.
      for (const [fault, missing] of [
        ['MISSING_FONT', ':lang=cs'],
        ['MISSING_FONT', ':lang=sk'],
        ['MISSING_FONT', ':charset=1f600'],
        ['MISSING_LIBRARY', 'libnss3.so'],
      ] as const) {
        const broken = setup({ [fault]: missing });
        expect(broken.status, broken.output).toBe(1);
        expect(broken.output).toContain(missing);
        expect(broken.steps).toEqual([download]);
      }
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  }),
);

it.effect('captures live Shell diagnostics before killing even a TERM-resistant task group', () =>
  Effect.gen(function* shellHangDiagnostics() {
    const inherited = yield* childEnvironment;
    const directory = mkdtempSync(path.join(tmpdir(), 'shell-hang-diagnostics-'));
    // macOS lacks setsid(1); exercise the same POSIX session ownership without starting Docker or a database.
    if (process.platform === 'darwin') {
      const python = execFileSync('/usr/bin/which', ['python3'], { encoding: 'utf-8' }).trim();
      executable(
        directory,
        'setsid',
        `exec ${JSON.stringify(python)} -S -c 'import os,sys; os.setsid(); os.execvp(sys.argv[1],sys.argv[1:])' "$@"`,
      );
    }
    executable(directory, 'ps', 'echo "PID PPID PGID STAT ELAPSED COMMAND"');
    executable(
      directory,
      'docker',
      `kill -0 "$(cat "$RUNNER_TEMP/task.pid")"
      cat > "$RUNNER_TEMP/snapshot-input"`,
    );
    try {
      const task = `require('fs').writeFileSync(process.env.RUNNER_TEMP+'/task.pid',String(process.pid));
        process.on('SIGTERM',()=>{}); setInterval(()=>{},1000);`;
      const timeout = execFileSync('/usr/bin/which', ['timeout'], { encoding: 'utf-8', env: inherited }).trim();
      const result = spawnSync(
        timeout,
        [
          '--foreground',
          '--kill-after=20s',
          '1s',
          '/bin/bash',
          'scripts/ci/run-integration-suites.sh',
          '--shell-shard',
          './apps/shell-super-app#1/6',
          process.execPath,
          '-e',
          task,
        ],
        {
          cwd: app,
          encoding: 'utf-8',
          env: {
            ...inherited,
            ONTOS_CI_ISOLATED_WORKERS: '2',
            ONTOS_CI_WORKER_SLOT: '1',
            PATH: `${directory}:${inherited.PATH}`,
            POSTGRES_DB: 'ontos_ci',
            POSTGRES_USER: 'fixture',
            RUNNER_TEMP: directory,
          },
          timeout: 8000,
        },
      );
      expect(result.status, result.stderr).toBe(124);
      expect(readFileSync(path.join(directory, 'snapshot-input')).length).toBeGreaterThan(0);
      expect(readdirSync(directory).some((name) => name.endsWith('.diag.log'))).toBe(true);
      const pid = Number(readFileSync(path.join(directory, 'task.pid'), 'utf-8'));
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  }),
);

it.effect('finalizer labels preserve the parent scope lifetime and reverse release order', () =>
  Effect.gen(function* finalizerDiagnostics() {
    const released: string[] = [];
    yield* Effect.scoped(
      Effect.gen(function* releaseResources() {
        for (const label of ['pool', 'engine', 'handler']) {
          yield* diagnosticScope(
            label,
            Effect.acquireRelease(Effect.succeed(label), (resource) =>
              Effect.sync(() => {
                released.push(resource);
              }),
            ),
          );
        }
        expect(released).toEqual([]);
      }),
    );
    expect(released).toEqual(['handler', 'engine', 'pool']);
  }),
);

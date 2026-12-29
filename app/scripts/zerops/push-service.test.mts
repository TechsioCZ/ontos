import path from 'node:path';

import { NodeHttpServer, NodeServices } from '@effect/platform-node';
import { Config, Effect, FileSystem, Layer } from 'effect';
import { expect, it } from 'effect-rstest';
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { NetAddress } from 'effect/net';
import { ChildProcess } from 'effect/process';

import { collectToolingProcess } from '../tests/tooling-process-fixture.mts';

const ZEROPS_API_ORIGIN = 'https://api.app-prg1.zerops.io';
const PROCESS_ROUTE = 'GET /api/rest/public/process/process-1';
const CANCEL_ROUTE = 'PUT /api/rest/public/process/process-1/cancel';
const SERVICE_ID = 'service-under-test';
const PUSH_SERVICE_SCRIPT = 'push-service.sh';
const TOKEN = 'test-token';
const UPLOAD_ROUTE = 'PUT /upload';
const DEPLOY_ONLY = 'PUT /api/rest/public/app-version/version-1/deploy';

/**
 * The real `curl` against a local stand-in for the Zerops API: the shim only points the script's fixed API origin at
 * the local server, so curl's own retry and back-off decide every transient answer. `find -printf` and
 * the transport archive are stubbed. Record its members and exercise the real git checkout from those files
 * before the push script discards its temporary directory.
 */
const shims = {
  curl: `#!/usr/bin/env bash
zerops="${ZEROPS_API_ORIGIN}"
printf '%s\\n' "$*" >>"$RUNNER_TEMP/curl-calls"
args=()
for arg in "$@"; do
  arg="\${arg/#"$zerops"/$FAKE_ZEROPS_ORIGIN}"
  if [ -n "\${FAKE_CURL_SENT_BYTES:-\${FAKE_PACKAGE_BYTES:-}}" ]; then
    arg="\${arg//%\\{size_upload\\}/\${FAKE_CURL_SENT_BYTES:-$FAKE_PACKAGE_BYTES}}"
  fi
  args+=("$arg")
done
# A reset after 100 Continue leaves curl with an interim status and no response file.
if [[ " \${args[*]} " == *" -T "* ]] && [ -n "\${FAKE_UPLOAD_RESETS:-}" ]; then
  count=0
  [ ! -f "$RUNNER_TEMP/resets" ] || read -r count <"$RUNNER_TEMP/resets"
  if ((count < FAKE_UPLOAD_RESETS)); then
    echo "$((count + 1))" >"$RUNNER_TEMP/resets"
    echo 'request=upload size_upload=3 http_code=100'
    exit 56
  fi
fi
# The warm-up and the upload share one curl invocation, joined by --next, so a fake that failed or delayed the whole
# process would take the upload with it. These two replace the warm-up request alone: they write the write-out line
# curl would have written for it and hand the arguments after --next to the real curl, which uploads as usual.
# FAKE_CURL_HEAD_FAIL makes the warm-up HEAD fail the way curl does: 7 cannot connect, 28 timed out.
# FAKE_CURL_HEAD_DELAY holds the warm-up HEAD for that many seconds and reports them as its own transfer time, the
# way a slow warm-up inside curl does, so the script can subtract them from the attempt.
if [ -n "\${FAKE_CURL_HEAD_FAIL:-}\${FAKE_CURL_HEAD_DELAY:-}" ] && [[ " \${args[*]} " == *" --next "* ]]; then
  upload=()
  after_next=''
  for arg in "\${args[@]}"; do
    [ -z "$after_next" ] || upload+=("$arg")
    [ "$arg" = --next ] && after_next=yes
  done
  delay="\${FAKE_CURL_HEAD_DELAY:-0}"
  [ "$delay" = 0 ] || sleep "$delay"
  exit_code="\${FAKE_CURL_HEAD_FAIL:-0}"
  code=200
  ((exit_code == 0)) || code=000
  printf 'request=warmup namelookup=0.000010 connect=0.000020 appconnect=0.000000 pretransfer=0.000030 '
  printf 'starttransfer=%s total=%s speed_upload=0 size_upload=0 http_code=%s curl_exit=%s\\n' \\
    "$delay" "$delay" "$code" "$exit_code"
  exec "$REAL_CURL" "\${upload[@]}"
fi
exec "$REAL_CURL" "\${args[@]}"
`,
  date: `#!/usr/bin/env bash
if [ -n "\${FAKE_UPLOAD_SECONDS:-}" ] && [ "$1" = +%s ]; then
  count=0
  [ ! -f "$RUNNER_TEMP/date-count" ] || read -r count <"$RUNNER_TEMP/date-count"
  seconds="$FAKE_UPLOAD_SECONDS"
  if ((count < 2)); then seconds="\${FAKE_FIRST_UPLOAD_SECONDS:-$seconds}"; fi
  printf '%s\\n' "$((count % 2 * seconds))"
  printf '%s\\n' "$((count + 1))" >"$RUNNER_TEMP/date-count"
else
  exec /bin/date "$@"
fi
`,
  find: `#!/usr/bin/env bash
ls -A1 | sort
`,
  tar: `#!/usr/bin/env bash
if [ "$1" = -C ]; then exec /usr/bin/tar "$@"; fi
previous=''
directory=''
for arg in "$@"; do
  [ "$previous" = -C ] && directory="$arg"
  if [ "$previous" = -czf ]; then
    printf 'package' >"$arg"
    [ -z "$directory" ] || (cd "$directory" && command -p find . -type f) >"$RUNNER_TEMP/package-files"
    if [ -f "$directory/app/.zerops-source.tar.zst" ]; then
      (cd "$directory" && /usr/bin/tar --extract --zstd --file app/.zerops-source.tar.zst && rm app/.zerops-source.tar.zst &&
        git checkout-index --all && git diff --quiet HEAD -- &&
        git rev-parse HEAD && cat app/zerops.yaml && cat app/scripts/install-zerops-bun.sh &&
        command -p find app -type f | sort) >"$RUNNER_TEMP/restored" || exit 1
    fi
  fi
  previous="$arg"
done
`,
  wc: `#!/usr/bin/env bash
if [ -n "\${FAKE_PACKAGE_BYTES:-}" ] && [ "$1" = -c ]; then
  printf '%s\\n' "$FAKE_PACKAGE_BYTES"
else
  exec /usr/bin/wc "$@"
fi
`,
};

/** Answers the polling GET; `call` counts from 1, `cancelled` says whether the waiter has cancelled the process. */
type ProcessAnswer = (call: number, cancelled: boolean) => { readonly body: string; readonly status: number };

const processState = (status: string) => ({ body: JSON.stringify({ id: 'process-1', status }), status: 200 });
const badGateway = { body: 'bad gateway', status: 502 };

/** The fake API's JSON answers: flat string records, as the script reads them with `jq -er`. */
type FakeApiBody = Readonly<Record<string, string>>;
const json = (body: FakeApiBody) => HttpServerResponse.text(JSON.stringify(body), { contentType: 'application/json' });

/** The local server's origin on the loopback address the script's curl reaches. */
const localOrigin = Effect.gen(function* localServerOrigin() {
  const server = yield* HttpServer.HttpServer;
  if (NetAddress.isUnixPathAddress(server.address)) {
    return yield* Effect.die('The fake Zerops API must listen on an Internet socket');
  }
  const url = yield* Effect.fromResult(NetAddress.toUrl(server.address));
  url.hostname = '127.0.0.1';
  return url.origin;
});

/** What follows the fake API's origin in the upload URL it hands out. */
const PLAIN_UPLOAD = '/upload';

/** The setup to push (default `app`) and extra checkout files, keyed by their repository path. */
const SETUP_PATH = 'app/zerops.yaml';
const NATIVE_GRANT = 'download.conf';
const STORE_GRANT = 'dependencies.conf';
const PREBUILT_UNITS = 'app/.zerops-prebuilt.tar.zst';
interface PushCheckout {
  readonly files?: Readonly<Record<string, string>>;
  readonly native?: boolean;
  /** An app push without the packed unit builds the deploy job always adds. */
  readonly omitUnits?: boolean;
  readonly setup?: string;
  readonly wrongRevision?: boolean;
}

const runPush = (
  answer: ProcessAnswer,
  environment: Readonly<Record<string, string>> = {},
  upload: {
    readonly buildAndDeploy?: { readonly body: string; readonly status: number };
    /** The status Zerops answers the waiter's cancellation of the process with (default 200). */
    readonly cancelStatus?: number;
    readonly delayFirstUploadMs?: number;
    readonly origin?: (origin: string) => string;
    readonly status?: number;
    readonly target?: string;
  } = {},
  pushCheckout: PushCheckout = {},
) =>
  Effect.gen(function* pushAgainstFakeApi() {
    const fs = yield* FileSystem.FileSystem;
    const calls: string[] = [];
    let polls = 0;
    let cancelled = false;
    let uploadCount = 0;
    const api = HttpServer.serve(
      Effect.gen(function* fakeZeropsApi() {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const route = `${request.method} ${request.url.split('?')[0] ?? ''}`;
        calls.push(route);
        yield* request.arrayBuffer.pipe(Effect.ignore);
        if (route === `POST /api/rest/public/service-stack/${SERVICE_ID}/app-version`) {
          const origin = yield* localOrigin;
          return json({
            id: 'version-1',
            uploadUrl: `${upload.origin?.(origin) ?? origin}${upload.target ?? PLAIN_UPLOAD}`,
          });
        }
        if (route.startsWith(UPLOAD_ROUTE)) {
          uploadCount += 1;
          if (uploadCount === 1 && upload.delayFirstUploadMs !== undefined) {
            yield* Effect.sleep(upload.delayFirstUploadMs);
          }
          return HttpServerResponse.empty({ status: upload.status ?? 200 });
        }
        if (route === DEPLOY_ONLY || route === 'PUT /api/rest/public/app-version/version-1/build-and-deploy') {
          return upload.buildAndDeploy === undefined
            ? json({ id: 'process-1' })
            : HttpServerResponse.text(upload.buildAndDeploy.body, {
                contentType: 'application/json',
                status: upload.buildAndDeploy.status,
              });
        }
        if (route === PROCESS_ROUTE) {
          polls += 1;
          const { body, status } = answer(polls, cancelled);
          return HttpServerResponse.text(body, { contentType: 'application/json', status });
        }
        if (route === CANCEL_ROUTE) {
          const status = upload.cancelStatus ?? 200;
          cancelled = status === 200;
          return HttpServerResponse.text(JSON.stringify({ id: 'process-1', status: 'RUNNING' }), {
            contentType: 'application/json',
            status,
          });
        }
        return HttpServerResponse.empty({ status: 404 });
      }),
    ).pipe(Layer.provideMerge(NodeHttpServer.layerTest));
    const pushOnce = Effect.gen(function* pushOnce() {
      const origin = yield* localOrigin;
      const searchPath = yield* Config.String('PATH');
      const directory = yield* fs.makeTempDirectoryScoped();
      const bin = path.join(directory, 'bin');
      const checkout = path.join(directory, 'checkout');
      yield* fs.makeDirectory(bin);
      yield* fs.makeDirectory(path.join(checkout, 'app'), { recursive: true });
      yield* fs.writeFileString(path.join(checkout, SETUP_PATH), 'zerops: []\n');
      // Every app push carries the packed unit builds, as the deploy job packs them.
      const files: Record<string, string> = {};
      if ((pushCheckout.setup ?? 'app') === 'app' && pushCheckout.omitUnits !== true) {
        files[PREBUILT_UNITS] = 'app units';
      }
      Object.assign(files, pushCheckout.files);
      for (const [file, body] of Object.entries(files)) {
        yield* fs.makeDirectory(path.dirname(path.join(checkout, file)), { recursive: true });
        yield* fs.writeFileString(path.join(checkout, file), body);
      }
      let revision = 'version';
      if ((pushCheckout.setup ?? 'app') === 'app') {
        const made = yield* collectToolingProcess(
          ChildProcess.make(
            'sh',
            [
              '-ec',
              `
            git init --quiet --template= --object-format=sha1
            mkdir -p app/scripts
            echo 'pinned installer' >app/scripts/install-zerops-bun.sh
            git add app
            git rm --cached --ignore-unmatch --quiet app/.zerops-prebuilt.tar.zst
            git -c user.name=Fixture -c user.email=fixture@example.invalid commit --quiet -m initial
            git rev-parse HEAD
            echo 'materialized setup' >app/zerops.yaml
            echo 'local only' >app/local-only.txt
          `,
            ],
            {
              cwd: checkout,
              env: { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', PATH: searchPath },
              extendEnv: false,
            },
          ),
        );
        expect(made.status, made.stderr).toBe(0);
        revision = made.stdout.trim();
        if (pushCheckout.native === true) {
          yield* fs.makeDirectory(path.join(checkout, 'native'));
          for (const file of [
            'assemble.sh',
            NATIVE_GRANT,
            STORE_GRANT,
            'dependencies.sha256',
            'expected-units',
            'native.sha256',
            'zerops.yaml',
          ]) {
            yield* fs.writeFileString(
              path.join(checkout, 'native', file),
              file === NATIVE_GRANT || file === STORE_GRANT ? 'SECRET' : file,
            );
          }
          yield* fs.writeFileString(path.join(checkout, 'native/expected-revision'), `${revision}\n`);
        }
      }
      for (const [name, body] of Object.entries(shims)) {
        yield* fs.writeFileString(path.join(bin, name), body);
        yield* fs.chmod(path.join(bin, name), 0o700);
      }
      const realCurl = (yield* collectToolingProcess(
        ChildProcess.make('bash', ['-c', 'command -v curl']),
      )).stdout.trim();
      const versionFile = path.join(directory, 'submitted-version');
      const result = yield* collectToolingProcess(
        ChildProcess.make(
          'bash',
          [
            path.join(import.meta.dirname, PUSH_SERVICE_SCRIPT),
            SERVICE_ID,
            pushCheckout.setup ?? 'app',
            pushCheckout.wrongRevision === true ? '0'.repeat(40) : revision,
            versionFile,
          ],
          {
            cwd: checkout,
            env: {
              ...environment,
              FAKE_ZEROPS_ORIGIN: origin,
              PATH: `${bin}:${searchPath}`,
              REAL_CURL: realCurl,
              RUNNER_TEMP: directory,
              ZEROPS_TOKEN: TOKEN,
            },
            extendEnv: true,
          },
        ),
      );
      const curlCalls = path.join(directory, 'curl-calls');
      const curlArguments = (yield* fs.exists(curlCalls)) ? yield* fs.readFileString(curlCalls) : '';
      const packageList = path.join(directory, 'package-files');
      const packageFiles = (yield* fs.exists(packageList))
        ? (yield* fs.readFileString(packageList))
            .split('\n')
            .filter((file) => file.length > 0)
            .map((file) => file.replace(/^\.\//u, ''))
            .toSorted()
        : [];
      const output = `${result.stdout}${result.stderr}`;
      const submitted = (yield* fs.exists(versionFile)) ? yield* fs.readFileString(versionFile) : undefined;
      expect(submitted).toBe(result.status === 0 ? 'version-1\n' : undefined);
      expect(output).not.toContain(TOKEN);
      expect(output).not.toContain('SECRET');
      const restored = path.join(directory, 'restored');
      const built = (yield* fs.exists(restored)) ? (yield* fs.readFileString(restored)).trim().split('\n') : [];
      return { ...result, built, calls, curlArguments, packageFiles, polls, revision };
    });
    return yield* Effect.scopedWith((scope) =>
      Layer.buildWithScope(api, scope).pipe(Effect.flatMap((context) => Effect.provideContext(pushOnce, context))),
    );
  }).pipe(Effect.scoped);

const writes = (calls: readonly string[]) => calls.filter((call) => !call.startsWith('GET '));
const ONE_EACH = [
  `POST /api/rest/public/service-stack/${SERVICE_ID}/app-version`,
  UPLOAD_ROUTE,
  'PUT /api/rest/public/app-version/version-1/build-and-deploy',
];

const pushNative = (wrongRevision: boolean) =>
  runPush(
    () => processState('FINISHED'),
    { ZEROPS_NATIVE_RELEASE: 'native' },
    {},
    { native: true, omitUnits: true, wrongRevision },
  );

const uploads = (curlArguments: string) => curlArguments.split('\n').filter((call) => call.includes(' -T '));

const warmups = (curlArguments: string) =>
  curlArguments
    .split('\n')
    .filter((call) => call.includes(' -I '))
    .map((call) => call.split(' --next ')[0] ?? '');

const versionState = (versionStatus: string, status: string) => ({
  body: JSON.stringify({ appVersion: { id: 'version-1', status: versionStatus }, id: 'process-1', status }),
  status: 200,
});

/** A held boot: the app version stays DEPLOYING until the waiter cancels the process, which Zerops then reports. */
const heldBoot: ProcessAnswer = (_call, cancelled) =>
  cancelled ? versionState('CANCELLED', 'CANCELED') : versionState('DEPLOYING', 'RUNNING');

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect('STABLE uploads only the native assembly inputs and refuses a different release before any write', () =>
    Effect.gen(function* nativeRelease() {
      const result = yield* pushNative(false);
      expect(result.status, result.stderr).toBe(0);
      expect(writes(result.calls)).toEqual(ONE_EACH);
      expect(result.curlArguments).not.toContain('SECRET');
      expect(result.packageFiles).toEqual([
        'assemble.sh',
        STORE_GRANT,
        'dependencies.sha256',
        NATIVE_GRANT,
        'expected-revision',
        'expected-units',
        'native.sha256',
        'zerops.yaml',
      ]);
      const refused = yield* pushNative(true);
      expect(refused.status).not.toBe(0);
      expect(refused.calls).toEqual([]);
    }),
  );

  suite.effect('a deploy poll that meets two 502s asks again and reports the deploy', () =>
    Effect.gen(function* transientGateway() {
      const result = yield* runPush((call) => (call <= 2 ? badGateway : processState('FINISHED')));
      expect(result.status).toBe(0);
      expect(result.polls).toBe(3);
      // The app version and the build-and-deploy request are never repeated.
      expect(writes(result.calls)).toEqual(ONE_EACH);
    }),
  );

  /** The curl calls that uploaded the package. */

  suite.effect(
    'the upload rate limit is an experiment: off by default, passed to curl when set, refused when malformed',
    () =>
      Effect.gen(function* rateLimit() {
        const plain = yield* runPush(() => processState('FINISHED'));
        expect(uploads(plain.curlArguments)).toHaveLength(1);
        expect(plain.curlArguments).not.toContain('--limit-rate');
        const limited = yield* runPush(() => processState('FINISHED'), { ONTOS_PUSH_UPLOAD_LIMIT_RATE: '8M' });
        expect(limited.status).toBe(0);
        expect(uploads(limited.curlArguments).map((call) => call.includes('--limit-rate 8M'))).toEqual([true]);
        const malformed = yield* runPush(() => processState('FINISHED'), {
          ONTOS_PUSH_UPLOAD_LIMIT_RATE: '8M; rm -rf /',
        });
        expect(malformed.status).toBe(1);
        expect(malformed.calls).toEqual([]);
      }),
  );

  /**
   * The warm-up requests, one entry per invocation that carried one. The warm-up shares its curl invocation with the
   * upload it warms, so the invocation is the only one with -I and the warm-up's own arguments are the slice before
   * `--next` — the upload's signed URL sits after it and belongs to the upload.
   */

  suite.effect("the upload warm-up is off by default and shares the first upload's own curl invocation when on", () =>
    Effect.gen(function* uploadWarmup() {
      const plain = yield* runPush(() => processState('FINISHED'));
      expect(warmups(plain.curlArguments)).toHaveLength(0);
      expect(writes(plain.calls)).toEqual(ONE_EACH);
      // Spelling the switch out as false changes nothing either.
      const explicit = yield* runPush(() => processState('FINISHED'), { ONTOS_PUSH_UPLOAD_WARMUP: 'false' });
      expect(explicit.calls).toEqual(plain.calls);

      const warm = yield* runPush(() => processState('FINISHED'), { ONTOS_PUSH_UPLOAD_WARMUP: 'true' });
      expect(warm.status).toBe(0);
      // One warm-up, once, before the first upload, and the deploy's command sequence is otherwise unchanged.
      expect(warm.calls.filter((call) => call === 'HEAD /')).toHaveLength(1);
      expect(warm.calls.indexOf('HEAD /')).toBeLessThan(warm.calls.indexOf(UPLOAD_ROUTE));
      expect(writes(warm.calls).filter((call) => call !== 'HEAD /')).toEqual(ONE_EACH);
      expect(warmups(warm.curlArguments)).toHaveLength(1);
      expect(uploads(warm.curlArguments)).toHaveLength(1);
      // The point of the warm-up: one invocation, so curl keeps the connection and the PUT skips TCP slow start. A
      // second process could not, which is what made the earlier separate HEAD buy nothing.
      const shared = warm.curlArguments.split('\n').filter((call) => call.includes(' -I ') && call.includes(' -T '));
      expect(shared).toHaveLength(1);
      expect(shared[0]?.indexOf(' -I ')).toBeLessThan(shared[0]?.indexOf(' --next ') ?? -1);
      expect(warm.curlArguments.split('\n')[1]).toContain(' -I ');
    }),
  );

  suite.effect('the warm-up runs only before the first upload: a retried upload is not warmed again', () =>
    Effect.gen(function* uploadWarmupRetry() {
      const result = yield* runPush(
        () => processState('FINISHED'),
        { ONTOS_PUSH_UPLOAD_WARMUP: 'true', UPLOAD_LIMIT_SECONDS: '1' },
        { delayFirstUploadMs: 3000 },
      );
      expect(result.status).toBe(0);
      expect(uploads(result.curlArguments)).toHaveLength(2);
      expect(warmups(result.curlArguments)).toHaveLength(1);
      expect(result.calls.filter((call) => call === 'HEAD /')).toHaveLength(1);
    }),
  );

  suite.effect('a warm-up that cannot connect is logged and the deploy carries on unchanged', () =>
    Effect.gen(function* uploadWarmupError() {
      const result = yield* runPush(() => processState('FINISHED'), {
        FAKE_CURL_HEAD_FAIL: '7',
        ONTOS_PUSH_UPLOAD_WARMUP: 'true',
      });
      expect(result.status).toBe(0);
      expect(warmups(result.curlArguments)).toHaveLength(1);
      expect(uploads(result.curlArguments)).toHaveLength(1);
    }),
  );

  suite.effect('a warm-up that times out inside its 15 s cap is logged and the deploy carries on unchanged', () =>
    Effect.gen(function* uploadWarmupTimeout() {
      const result = yield* runPush(() => processState('FINISHED'), {
        FAKE_CURL_HEAD_FAIL: '28',
        ONTOS_PUSH_UPLOAD_WARMUP: 'true',
      });
      expect(result.status).toBe(0);
      expect(warmups(result.curlArguments)[0]).toContain('--max-time 15');
      expect(uploads(result.curlArguments)).toHaveLength(1);
    }),
  );

  suite.effect('a slow warm-up is not charged to the upload: the attempt keeps its budget and its own duration', () =>
    Effect.gen(function* uploadWarmupNotCharged() {
      const delaySeconds = 3;
      const result = yield* runPush(() => processState('FINISHED'), {
        FAKE_CURL_HEAD_DELAY: `${delaySeconds}`,
        ONTOS_PUSH_UPLOAD_WARMUP: 'true',
        UPLOAD_LIMIT_SECONDS: '2',
      });
      expect(result.status).toBe(0);
      // The warm-up ate the whole limit, but the real upload is fast, so the package goes up once and is never redone.
      expect(warmups(result.curlArguments)).toHaveLength(1);
      expect(uploads(result.curlArguments)).toHaveLength(1);
    }),
  );

  suite.effect('the warm-up carries no credential: no token, no user info, no signed path or query', () =>
    Effect.gen(function* uploadWarmupSecrets() {
      const result = yield* runPush(
        () => processState('FINISHED'),
        { ONTOS_PUSH_UPLOAD_WARMUP: 'true' },
        {
          origin: (origin) => origin.replace('//', '//uploader:SECRET-PASSWORD@'),
          target: '/upload/SECRET-PATH?X-Amz-Signature=SECRET-SIGNATURE&token=SECRET-TOKEN',
        },
      );
      expect(result.status).toBe(0);
      const head = warmups(result.curlArguments)[0] ?? '';
      expect(head).toContain(' -I ');
      expect(head).toContain('http://127.0.0.1:');
      expect(head).not.toContain('SECRET');
    }),
  );

  suite.effect('the warm-up switch refuses a value that is neither true nor false, before any remote mutation', () =>
    Effect.gen(function* uploadWarmupSwitch() {
      const result = yield* runPush(() => processState('FINISHED'), { ONTOS_PUSH_UPLOAD_WARMUP: 'maybe' });
      expect(result.status).toBe(1);
      expect(result.calls).toEqual([]);
    }),
  );

  suite.effect('a deploy poll that only ever meets 502s fails once its retry budget is spent', () =>
    Effect.gen(function* persistentGateway() {
      const result = yield* runPush(() => badGateway);
      expect(result.status).not.toBe(0);
      // The first request and its six retries.
      expect(result.polls).toBe(7);
      expect(writes(result.calls)).toEqual(ONE_EACH);
    }),
  );

  suite.effect('a FAILED deploy fails at the first poll', () =>
    Effect.gen(function* failedDeploy() {
      const result = yield* runPush(() => processState('FAILED'));
      expect(result.status).toBe(1);
      expect(result.polls).toBe(1);
    }),
  );

  suite.effect('terminal app-version failures fail the waiter even while its native process still says RUNNING', () =>
    Effect.gen(function* failedCandidate() {
      for (const status of [
        'DEPLOY_FAILED',
        'BUILD_FAILED',
        'PREPARING_RUNTIME_FAILED',
        'BUILD_VALIDATION_FAILED',
        'CANCELLED',
      ]) {
        const result = yield* runPush(
          () => ({
            body: JSON.stringify({
              appVersion: { id: 'version-1', status },
              id: 'process-1',
              status: 'RUNNING',
            }),
            status: 200,
          }),
          { DEPLOY_LIMIT_SECONDS: '0' },
        );
        expect(result.status).toBe(1);
        expect(result.polls).toBe(1);
        expect(writes(result.calls)).toEqual(ONE_EACH);
      }
    }),
  );

  suite.effect('native build and deploy queue states remain pending without any supersession mutation', () =>
    Effect.gen(function* nativeQueue() {
      const phases = ['WAITING_TO_BUILD', 'BUILDING', 'PREPARING_RUNTIME', 'WAITING_TO_DEPLOY', 'DEPLOYING', 'ACTIVE'];
      const result = yield* runPush(
        (call) => ({
          body: JSON.stringify({
            appVersion: { id: 'version-1', status: phases[call - 1] },
            id: 'process-1',
            status: call === phases.length ? 'FINISHED' : 'RUNNING',
          }),
          status: 200,
        }),
        { DEPLOY_POLL_SECONDS: '0' },
      );
      expect(result.status).toBe(0);
      expect(result.polls).toBe(phases.length);
      expect(writes(result.calls)).toEqual(ONE_EACH);
    }),
  );

  suite.effect('another app version failing never classifies this candidate as failed', () =>
    Effect.gen(function* foreignCandidate() {
      const result = yield* runPush(
        (call) => ({
          body: JSON.stringify({
            appVersion: { id: 'other-version', status: 'DEPLOY_FAILED' },
            id: 'process-1',
            status: call === 1 ? 'RUNNING' : 'FINISHED',
          }),
          status: 200,
        }),
        { DEPLOY_POLL_SECONDS: '0' },
      );
      expect(result.status).toBe(0);
      expect(result.polls).toBe(2);
      expect(writes(result.calls)).toEqual(ONE_EACH);
    }),
  );

  /** The process Zerops reports: this app version in `versionStatus`, the process in `status`. */

  const HELD_LIMITS = { DEPLOY_POLL_SECONDS: '0', DEPLOYING_LIMIT_SECONDS: '0' };

  suite.effect(
    'an app version still DEPLOYING past its limit: the waiter cancels the process, confirms it and holds the release',
    () =>
      Effect.gen(function* refusedBoot() {
        const result = yield* runPush(heldBoot, HELD_LIMITS);
        expect(result.status).toBe(1);
        expect(result.calls.slice(result.calls.indexOf(CANCEL_ROUTE) + 1)).toContain(PROCESS_ROUTE);
        expect(writes(result.calls)).toEqual([...ONE_EACH, CANCEL_ROUTE]);
      }),
  );

  suite.effect('a refused cancellation fails the push without another mutation', () =>
    Effect.gen(function* refusedCancel() {
      const result = yield* runPush(heldBoot, HELD_LIMITS, { cancelStatus: 409 });
      expect(result.status).toBe(1);
      expect(writes(result.calls)).toEqual([...ONE_EACH, CANCEL_ROUTE]);
    }),
  );

  suite.effect('an unconfirmed cancellation fails the push after checking the process', () =>
    Effect.gen(function* unconfirmedCancel() {
      const result = yield* runPush(() => versionState('DEPLOYING', 'RUNNING'), {
        ...HELD_LIMITS,
        CANCEL_CONFIRM_SECONDS: '0',
      });
      expect(result.status).toBe(1);
      expect(result.calls.slice(result.calls.indexOf(CANCEL_ROUTE) + 1)).toContain(PROCESS_ROUTE);
      expect(writes(result.calls)).toEqual([...ONE_EACH, CANCEL_ROUTE]);
    }),
  );

  suite.effect('a process finishing during cancellation does not turn a timed-out push into success', () =>
    Effect.gen(function* lateCancel() {
      const result = yield* runPush(
        (_call, cancelled) => (cancelled ? versionState('ACTIVE', 'FINISHED') : versionState('DEPLOYING', 'RUNNING')),
        HELD_LIMITS,
      );
      expect(result.status).toBe(1);
      expect(result.calls.slice(result.calls.indexOf(CANCEL_ROUTE) + 1)).toContain(PROCESS_ROUTE);
      expect(writes(result.calls)).toEqual([...ONE_EACH, CANCEL_ROUTE]);
    }),
  );

  suite.effect('a deploy still running at its deadline is cancelled', () =>
    Effect.gen(function* deadline() {
      const result = yield* runPush((_call, cancelled) => processState(cancelled ? 'CANCELED' : 'BUILDING'), {
        DEPLOY_LIMIT_SECONDS: '0',
        DEPLOY_POLL_SECONDS: '0',
      });
      expect(result.status).toBe(1);
      expect(writes(result.calls)).toEqual([...ONE_EACH, CANCEL_ROUTE]);
    }),
  );

  suite.effect('a wait limit that is not a whole number of seconds fails before any Zerops call', () =>
    Effect.gen(function* invalidLimit() {
      const result = yield* runPush(() => processState('FINISHED'), { DEPLOYING_LIMIT_SECONDS: '20m' });
      expect(result.status).toBe(1);
      expect(result.calls).toEqual([]);
    }),
  );

  /** The runner's storefront build, as scripts/zerops/build-storefront.sh stages it under app/. */
  const STOREFRONT_ARCHIVE = {
    'app/.zerops-storefront.json': '{"setup":"storefront"}\n',
    'app/.zerops-storefront.tar.gz': 'archive',
  };

  suite.effect(
    'deploys each storefront archive with its manifest directly, without a build or YAML in the web root',
    () =>
      Effect.gen(function* storefrontPackage() {
        for (const setup of ['storefront', 'shop', 'n1']) {
          const result = yield* runPush(
            () => processState('FINISHED'),
            {},
            {},
            {
              files: {
                ...STOREFRONT_ARCHIVE,
                'app/.zerops-prebuilt.tar.zst': 'app units',
                'app/akros-storefront/src/app/page.tsx': 'source',
                'app/n1-storefront/src/app/page.tsx': 'source',
                'app/package.json': '{}',
              },
              setup,
            },
          );
          expect(result.status, result.stderr).toBe(0);
          expect(writes(result.calls)).toEqual([ONE_EACH[0], UPLOAD_ROUTE, DEPLOY_ONLY]);
          expect(result.packageFiles).toEqual(['app/.zerops-storefront.json', 'app/.zerops-storefront.tar.gz']);
        }
      }),
  );

  suite.effect('a storefront push without the runner-built archive fails before any Zerops call', () =>
    Effect.gen(function* missingArchive() {
      const result = yield* runPush(() => processState('FINISHED'), {}, {}, { setup: 'n1' });
      expect(result.status).toBe(1);
      expect(result.calls).toEqual([]);
    }),
  );

  suite.effect('ships one committed snapshot and restores only build inputs, including the operator catalog', () =>
    Effect.gen(function* restoredBuild() {
      const catalog = 'app/akros-storefront/src/catalog-import/generated/catalog.generated.json';
      const result = yield* runPush(
        () => processState('FINISHED'),
        {},
        {},
        {
          files: {
            'app/akros-storefront/src/app/page.tsx': 'unneeded',
            'app/scripts/zerops/app-host.mts': 'host',
            'app/verticals/merchandise/tests/unneeded.ts': 'unneeded',
            [catalog]: '{}',
          },
        },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.packageFiles).toEqual([
        PREBUILT_UNITS,
        'app/.zerops-source.tar.zst',
        'app/scripts/install-zerops-bun.sh',
        SETUP_PATH,
      ]);
      expect(result.built).toEqual([
        result.revision,
        'materialized setup',
        'pinned installer',
        PREBUILT_UNITS,
        catalog,
        'app/scripts/install-zerops-bun.sh',
        'app/scripts/zerops/app-host.mts',
        SETUP_PATH,
      ]);
      const wrong = yield* runPush(() => processState('FINISHED'), {}, {}, { wrongRevision: true });
      expect(wrong.status).toBe(1);
      expect(wrong.calls).toEqual([]);
    }),
  );

  suite.effect('an app push without the packed unit builds fails before any Zerops call', () =>
    Effect.gen(function* missingUnits() {
      for (const body of [undefined, '']) {
        const result = yield* runPush(
          () => processState('FINISHED'),
          {},
          {},
          body === undefined ? { omitUnits: true, setup: 'app' } : { files: { [PREBUILT_UNITS]: body }, setup: 'app' },
        );
        expect(result.status).toBe(1);
        expect(result.calls).toEqual([]);
      }
    }),
  );

  suite.effect('an unknown setup fails before any Zerops call', () =>
    Effect.gen(function* unknownSetup() {
      const result = yield* runPush(() => processState('FINISHED'), {}, {}, { setup: 'unsupported-setup' });
      expect(result.status).toBe(1);
      expect(result.calls).toEqual([]);
    }),
  );

  /** Zerops's answer to a zerops.yaml it refuses (stage, 2026-11-15): the reason is the only way to know what to fix. */
  const REFUSED_YAML = JSON.stringify({
    error: {
      code: 'validation',
      message: 'invalid retryPeriod <10s, 1h0m0s>',
      meta: [{ parameterName: 'retryPeriod' }],
    },
  });

  suite.effect('a refused build-and-deploy request stops before polling', () =>
    Effect.gen(function* refusedRequest() {
      const result = yield* runPush(
        () => processState('FINISHED'),
        {},
        { buildAndDeploy: { body: REFUSED_YAML, status: 400 } },
      );
      expect(result.status).toBe(1);
      // Nothing is polled for a process Zerops never started.
      expect(result.calls).not.toContain(PROCESS_ROUTE);
    }),
  );

  for (const bytes of [13_072_776, 230_621_080]) {
    suite.effect(`keeps a 24 s upload of ${bytes} bytes without another app version`, () =>
      Effect.gen(function* fastUpload() {
        const result = yield* runPush(() => processState('FINISHED'), {
          FAKE_PACKAGE_BYTES: String(bytes),
          FAKE_UPLOAD_SECONDS: '24',
        });
        expect(result.status).toBe(0);
        expect(uploads(result.curlArguments)).toHaveLength(1);
        expect(writes(result.calls)).toEqual(ONE_EACH);
      }),
    );

    suite.effect(
      `redoes a 26 s upload of ${bytes} bytes to a fresh app version despite HTTP 200 and all bytes sent`,
      () =>
        Effect.gen(function* retrySlowUpload() {
          const result = yield* runPush(() => processState('FINISHED'), {
            FAKE_FIRST_UPLOAD_SECONDS: '26',
            FAKE_PACKAGE_BYTES: String(bytes),
            FAKE_UPLOAD_SECONDS: '24',
          });
          expect(result.status).toBe(0);
          expect(uploads(result.curlArguments)).toHaveLength(2);
          expect(writes(result.calls)).toEqual([ONE_EACH[0], UPLOAD_ROUTE, ...ONE_EACH]);
        }),
    );

    suite.effect(`refuses to deploy ${bytes} bytes after three 26 s uploads`, () =>
      Effect.gen(function* rejectSlowUploads() {
        const result = yield* runPush(() => processState('FINISHED'), {
          FAKE_PACKAGE_BYTES: String(bytes),
          FAKE_UPLOAD_SECONDS: '26',
        });
        expect(result.status).toBe(1);
        expect(uploads(result.curlArguments)).toHaveLength(3);
        expect(result.calls).not.toContain(ONE_EACH[2]);
      }),
    );
  }

  suite.effect('a reset after 100 Continue abandons the partial upload and builds only after a fresh upload', () =>
    Effect.gen(function* interruptedUpload() {
      const result = yield* runPush(() => processState('FINISHED'), { FAKE_UPLOAD_RESETS: '1' });
      expect(result.status).toBe(0);
      expect(writes(result.calls)).toEqual([ONE_EACH[0], ...ONE_EACH]);
      expect(uploads(result.curlArguments)).toHaveLength(2);
    }),
  );

  suite.effect('three resets after 100 Continue exhaust the upload budget without starting a build', () =>
    Effect.gen(function* interruptedUploads() {
      const result = yield* runPush(() => processState('FINISHED'), { FAKE_UPLOAD_RESETS: '3' });
      expect(result.status).toBe(1);
      expect(writes(result.calls)).toEqual([ONE_EACH[0], ONE_EACH[0], ONE_EACH[0]]);
    }),
  );

  suite.effect('an upload refused by HTTP status never starts a build even when curl sent every byte', () =>
    Effect.gen(function* refusedUpload() {
      const result = yield* runPush(() => processState('FINISHED'), {}, { status: 403 });
      expect(result.status).toBe(1);
      expect(uploads(result.curlArguments)).toHaveLength(1);
      expect(result.calls).not.toContain(ONE_EACH[2]);
    }),
  );
});

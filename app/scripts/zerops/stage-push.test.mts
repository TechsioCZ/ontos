import path from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { Config, Effect, FileSystem } from 'effect';
import { expect, it } from 'effect-rstest';
import { ChildProcess } from 'effect/process';

import { collectToolingProcess } from '../tests/tooling-process-fixture.mts';

const HEAD = 'b'.repeat(40);
const SCRIPT = 'stage-push.sh';
const SHOP_GROUP = '::group::push shop';
/**
 * Stands in for push-service.sh: records where it ran and with what, says its upload is done, then ends after
 * PUSH_SECONDS (default none), failing for FAIL_SERVICE or before the upload for EARLY_FAIL_SERVICE.
 */
const fakePush = `#!/usr/bin/env bash
printf '%s|%s|%s|%s|%s\\n' "$PUSH_SERVICE_NAME" "$1" "$2" "$3" "$PWD" >>"$RUNNER_TEMP/calls"
[ "\${EARLY_FAIL_SERVICE:-}" != "$PUSH_SERVICE_NAME" ] || { echo 'upload refused'; exit 7; }
if [ "$2" = app ]; then echo 'build and deploy process test-process'; else echo 'deploy process test-process'; fi
sleep "\${PUSH_SECONDS:-0}"
[ "\${FAIL_SERVICE:-}" != "$PUSH_SERVICE_NAME" ] || exit 1
echo 'submitted-version' >"$4"
`;
/** The provider's label can already be HEAD even while the public origin still serves another version. */
const fakeCurl = `#!/usr/bin/env bash
printf 'curl %s\\n' "\${!#}" >>"$RUNNER_TEMP/calls"
if [ "\${!#}" = "$STAGE_SHELL_URL/_host/ready" ]; then
  [[ "$*" != *Authorization* && "$*" == *'%header{x-ontos-deployment-sha}'* ]] || exit 1
  printf '%s\\n%s:%s' "\${READY_BODY-ready}" "\${READY_STATUS-200}" "\${SERVED_SHA-$RELEASE_SHA}"
  exit 0
fi
printf '{"status":"%s","userData":[{"key":"appVersionName","content":"%s"}],"activeAppVersion":{"status":"%s","id":"%s"}}' \\
  "\${APP_STATUS:-ACTIVE}" "\${APP_VERSION:-$RELEASE_SHA}" "\${VERSION_STATE:-ACTIVE}" "\${ACTIVE_ID:-submitted-version}"
`;

const fixture = Effect.gen(function* stagePushFixture() {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const scripts = path.join(directory, 'scripts');
  const bin = path.join(directory, 'bin');
  yield* fs.makeDirectory(scripts);
  yield* fs.makeDirectory(bin);
  yield* fs.copyFile(path.join(import.meta.dirname, SCRIPT), path.join(scripts, SCRIPT));
  yield* fs.writeFileString(path.join(scripts, 'push-service.sh'), fakePush);
  yield* fs.writeFileString(path.join(bin, 'curl'), fakeCurl);
  yield* fs.chmod(path.join(bin, 'curl'), 0o700);
  for (const setup of ['storefront', 'n1']) {
    yield* fs.makeDirectory(path.join(directory, 'storefront-push', setup), { recursive: true });
  }
  const summaryFile = path.join(directory, 'summary.md');
  const env = {
    APP_LIVE_POLL_SECONDS: '0',
    APP_LIVE_SECONDS: '0',
    // The dispatch ran on a newer trunk head; every push delivers the release commit.
    GITHUB_SHA: 'c'.repeat(40),
    GITHUB_STEP_SUMMARY: summaryFile,
    PATH: `${bin}:${yield* Config.String('PATH')}`,
    RELEASE_SHA: HEAD,
    RUNNER_TEMP: directory,
    STAGE_SHELL_URL: 'https://shell.example.test',
    ZEROPS_APP_SERVICE_ID: 'app-id',
    ZEROPS_N1_STOREFRONT_SERVICE_ID: 'n1-id',
    ZEROPS_SHOP_STOREFRONT_SERVICE_ID: 'shop-id',
    ZEROPS_STOREFRONT_SERVICE_ID: 'storefront-id',
    ZEROPS_TOKEN: 'token',
  };
  const stagePush = (args: readonly string[], extra: Readonly<Record<string, string>> = {}) =>
    collectToolingProcess(
      ChildProcess.make('bash', [path.join(scripts, SCRIPT), ...args], {
        cwd: directory,
        env: { ...env, ...extra },
        extendEnv: true,
      }),
    );
  const calls = Effect.gen(function* readCalls() {
    const file = path.join(directory, 'calls');
    return (yield* fs.exists(file)) ? (yield* fs.readFileString(file)).trim().split('\n') : [];
  });
  const summary = Effect.gen(function* readSummary() {
    return (yield* fs.exists(summaryFile)) ? yield* fs.readFileString(summaryFile) : '';
  });
  return { calls, directory, stagePush, summary };
});

it.effect('pushes the app first and each storefront only once the app is ACTIVE on this commit', () =>
  Effect.gen(function* everyService() {
    const { calls, directory, stagePush } = yield* fixture;
    const app = yield* stagePush(['start', 'app']);
    expect(app.status, app.stderr).toBe(0);
    expect(app.stdout).toContain('build and deploy process');
    // Providers precede consumers: no storefront push starts while the app push of this job is not live.
    const early = yield* stagePush(['start', 'storefront']);
    expect(early.status).not.toBe(0);
    expect(early.stdout).toContain('the storefront push starts only after the app is live');
    expect((yield* stagePush(['wait', 'app'])).status).toBe(0);
    const live = yield* stagePush(['live-app']);
    expect(live.status, live.stdout).toBe(0);
    for (const service of ['storefront', 'shop', 'n1']) {
      const started = yield* stagePush(['start', service]);
      expect(started.status, started.stderr).toBe(0);
      expect(started.stdout).toContain('deploy process test-process');
    }
    const waited = yield* stagePush(['wait', 'storefront', 'shop', 'n1']);
    expect(waited.status, waited.stderr).toBe(0);
    expect(waited.stdout).toContain(SHOP_GROUP);
    expect(yield* calls).toEqual([
      `app|app-id|app|${HEAD}|${directory}`,
      'curl https://api.app-prg1.zerops.io/api/rest/public/service-stack/app-id',
      'curl https://shell.example.test/_host/ready',
      `storefront|storefront-id|storefront|${HEAD}|${path.join(directory, 'storefront-push/storefront')}`,
      `shop|shop-id|storefront|${HEAD}|${path.join(directory, 'storefront-push/storefront')}`,
      `n1|n1-id|n1|${HEAD}|${path.join(directory, 'storefront-push/n1')}`,
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect('returns once the upload is done while Zerops still builds, and the wait collects the end', () =>
  Effect.gen(function* uploadThenWait() {
    const { stagePush } = yield* fixture;
    const started = yield* stagePush(['start', 'app'], { PUSH_SECONDS: '3' });
    expect(started.status).toBe(0);
    const waited = yield* stagePush(['wait', 'app']);
    expect(waited.status).toBe(0);
    expect(waited.stdout).toMatch(/waited [1-9]\d*s for the Zerops builds and deploys of: app/u);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect('refuses a missing service ID before any push', () =>
  Effect.gen(function* missingServiceId() {
    const { calls, stagePush } = yield* fixture;
    const started = yield* stagePush(['start', 'shop'], { ZEROPS_SHOP_STOREFRONT_SERVICE_ID: '' });
    expect(started.status).not.toBe(0);
    expect(yield* calls).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect('fails a push that ends before Zerops builds, and names a failed storefront deploy in the summary', () =>
  Effect.gen(function* failures() {
    const early = yield* fixture;
    const refused = yield* early.stagePush(['start', 'n1'], { EARLY_FAIL_SERVICE: 'n1' });
    expect(refused.status).not.toBe(0);
    expect(refused.stdout).toContain('upload refused');
    // A storefront-only delivery: no app push in this job, so the storefronts need no live app of this job.
    const late = yield* fixture;
    expect((yield* late.stagePush(['start', 'shop'], { FAIL_SERVICE: 'shop' })).status).toBe(0);
    expect((yield* late.stagePush(['start', 'storefront'])).status).toBe(0);
    const waited = yield* late.stagePush(['wait', 'shop', 'storefront']);
    expect(waited.status).not.toBe(0);
    expect(waited.stdout).toContain('::error::the shop push failed');
    expect(waited.stdout).toContain(SHOP_GROUP);
    expect(yield* late.summary).toContain(`**The shop push of ${HEAD} failed.**`);
    expect(yield* late.summary).not.toContain('The storefront push');
    // After a failed step, every push the job started is still waited for.
    const all = yield* late.stagePush(['wait-started']);
    expect(all.stdout).toContain('::group::push storefront');
    expect(all.stdout).toContain(SHOP_GROUP);
    // A service whose push never started cannot be waited for.
    expect((yield* late.stagePush(['wait', 'n1'])).status).not.toBe(0);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const REFUSAL =
  '[app-host] composition publication failed: ApplicationCompositionAuthorityError: The pre-flight refused. What to do: redrive the delivery.';
const BOOT_REFUSAL =
  '[app-host] BOOT REFUSED (Dead Outbox deliveries block migrations): 1 dead Outbox delivery listed in Tenant 3f3bacd0-8dc8-4228-820a-5b245f15c8c0. Composition not published.';

it.effect('touches no storefront after a failed app deploy and says why the app refused in the summary', () =>
  Effect.gen(function* failedApp() {
    const fs = yield* FileSystem.FileSystem;
    const { calls, directory, stagePush, summary } = yield* fixture;
    expect((yield* stagePush(['start', 'app'], { FAIL_SERVICE: 'app' })).status).toBe(0);
    const waited = yield* stagePush(['wait', 'app']);
    expect(waited.status).not.toBe(0);
    expect(waited.stdout).toContain('::error::the app push failed');
    // The failed app is never live, so no storefront can start.
    expect((yield* stagePush(['live-app'])).status).not.toBe(0);
    for (const service of ['storefront', 'shop', 'n1']) {
      expect((yield* stagePush(['start', service])).status, service).not.toBe(0);
    }
    expect((yield* calls).filter((call) => !call.startsWith('app|'))).toEqual([]);
    // The runtime log repeats the refusal on every retry; the summary carries it once, without the log prefix.
    const runtime = path.join(directory, 'runtime.log');
    yield* fs.writeFileString(
      runtime,
      [
        '2026-12-17T10:00:00Z app booting',
        `2026-12-17T10:00:01Z ${REFUSAL}`,
        `2026-12-17T10:00:11Z ${REFUSAL}`,
        `2026-12-17T10:01:00Z ${BOOT_REFUSAL}`,
        `2026-12-17T10:02:00Z ${BOOT_REFUSAL}`,
      ].join('\n'),
    );
    const reported = yield* stagePush(['refusal', runtime]);
    expect(reported.status).toBe(0);
    const written = yield* summary;
    expect(written).toContain(`The app did not go live on ${HEAD}`);
    expect(written).toContain('No storefront was deployed');
    expect(written.split(REFUSAL)).toHaveLength(2);
    // A held boot's reason reaches the summary once, however many minutes it repeated.
    expect(written.split(BOOT_REFUSAL)).toHaveLength(2);
    expect(written).not.toContain('app booting');
    yield* fs.writeFileString(runtime, 'unrelated customer request');
    const rolledOver = yield* stagePush(['refusal', runtime]);
    expect(rolledOver.stdout).toContain('release blockers');
    expect(yield* summary).not.toContain('unrelated customer request');
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect('keeps the storefronts back while the app service is not ACTIVE on this commit', () =>
  Effect.gen(function* notLive() {
    for (const live of [
      { APP_STATUS: 'UPGRADING' },
      { SERVED_SHA: 'c'.repeat(40) },
      { SERVED_SHA: '' },
      { READY_STATUS: '302' },
      { READY_BODY: 'starting' },
      // The service label is already the requested SHA, but the prior container is still serving.
      { ACTIVE_ID: 'previous-version' },
      { VERSION_STATE: 'DEPLOYING' },
    ]) {
      const { calls, stagePush, summary } = yield* fixture;
      expect((yield* stagePush(['start', 'app'])).status).toBe(0);
      expect((yield* stagePush(['wait', 'app'])).status).toBe(0);
      const refused = yield* stagePush(['live-app'], live);
      expect(refused.status).not.toBe(0);
      expect(refused.stdout).toContain(`not ACTIVE on ${HEAD}`);
      expect(yield* summary).toContain('No storefront was deployed');
      expect((yield* stagePush(['start', 'n1'])).status).not.toBe(0);
      expect((yield* calls).some((call) => call.startsWith('n1|'))).toBe(false);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect('writes no refusal when the app went live', () =>
  Effect.gen(function* liveApp() {
    const { directory, stagePush, summary } = yield* fixture;
    expect((yield* stagePush(['start', 'app'])).status).toBe(0);
    expect((yield* stagePush(['wait', 'app'])).status).toBe(0);
    expect((yield* stagePush(['live-app'])).status).toBe(0);
    expect((yield* stagePush(['refusal', path.join(directory, 'missing.log')])).status).toBe(0);
    expect(yield* summary).not.toContain('did not go live');
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

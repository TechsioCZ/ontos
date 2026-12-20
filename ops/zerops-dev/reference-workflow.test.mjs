import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const { parse } = createRequire(new URL('../../app/package.json', import.meta.url))('yaml');
const jobsOf = name => parse(readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8')).jobs;
const jobs = jobsOf('zerops-dev');
const build = jobs['reference-build'];
const promote = jobs['reference-promote'];
const sha = '${{ needs.pin.outputs.sha }}';
const pack = build.steps.find(step => step.id === 'package');
const check = promote.steps.find(step => step.env?.EXPECTED);

test('only the pinned promotion builds and installs the separate reference artifact', () => {
  assert.equal(build.needs, 'pin');
  assert.ok(jobs.deploy.needs.includes('reference-build'));
  assert.deepEqual(promote.needs, ['pin', 'reference-build', 'deploy']);
  for (const job of [build, promote]) {
    assert.equal(job.if, "github.event_name == 'push' || inputs.mode == 'deploy'");
    assert.equal(job.steps[0].with.ref, sha);
    assert.equal(job.steps[0].with['persist-credentials'], false);
  }
  assert.equal(build.environment, undefined);
  assert.doesNotMatch(JSON.stringify(build), /secrets\./u);
  assert.equal(pack.env.RELEASE_SHA, sha);
  assert.equal(build.outputs.artifact, '${{ steps.upload.outputs.artifact-id }}');
  assert.equal(promote.steps.find(step => step.uses?.startsWith('actions/download-artifact')).with['artifact-ids'], '${{ needs.reference-build.outputs.artifact }}');
  assert.equal(check.env.EXPECTED, '${{ needs.reference-build.outputs.digest }}');
  assert.equal(build.outputs.digest, '${{ steps.package.outputs.digest }}');
});

test('changing either file after upload stops provisioning', () => {
  const dir = mkdtempSync(join(tmpdir(), 'reference-seal-'));
  try {
    const env = { PATH: process.env.PATH, RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, 'output') };
    const run = script => spawnSync('bash', ['-c', script], { env });
    const fixture = 'python3() { mkdir "$RUNNER_TEMP/dev-reference"; touch "$RUNNER_TEMP/dev-reference/"{reference.tar.gz,reference.json}; }';
    assert.equal(run(`${fixture}\n${pack.run}`).status, 0);
    env.EXPECTED = readFileSync(env.GITHUB_OUTPUT, 'utf8').trim().split('=')[1];
    assert.equal(run(check.run).status, 0);
    for (const file of ['reference.tar.gz', 'reference.json']) {
      const path = join(dir, 'dev-reference', file);
      writeFileSync(path, 'changed');
      assert.notEqual(run(check.run).status, 0);
      writeFileSync(path, '');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('normal and bootstrap installs both finish reader verification before one isolated shop promotion', () => {
  const steps = jobs.deploy.steps;
  const reader = steps.findIndex(step => step.run?.includes('address-reader'));
  for (const phase of ['after-app', 'commerce-portal', 'deploy.mjs verify']) {
    assert.ok(steps.slice(0, reader).some(step => step.run?.includes(phase)));
  }
  assert.equal(steps[reader].if, undefined);
  assert.equal(steps[reader + 1].if, undefined);
  assert.match(steps[reader + 1].run, /deploy\.mjs verify/u);
  for (const step of steps.filter(step => step.run?.includes('route-stage-domains'))) assert.doesNotMatch(step.run, /shop|n1/u);
  const sequence = [check, ...['vpn up', 'reference-client.mjs', 'reference-deploy.mjs', 'route-stage-domains.sh', 'reference-verify.mjs', 'vpn clear'].map(text => promote.steps.find(step => step.run?.includes(text)))];
  const indexes = sequence.map(step => promote.steps.indexOf(step));
  assert.ok(indexes.every((index, i) => index >= 0 && (!i || index > indexes[i - 1])));
  const [, , client, deploy, route, verify] = sequence;
  assert.deepEqual(Object.keys(client.env).sort(), ['DEV_EXTRA_ACCOUNTS_JSON', 'ZEROPS_TOKEN']);
  const workspace = promote.steps.findIndex(step => step.uses === './.github/actions/install-app');
  assert.ok(workspace > 0 && workspace < indexes[0]);
  assert.equal(promote.steps[workspace].with['install-args'], '--trust-lockfile');
  assert.equal(promote.steps[indexes[1] + 1].run, 'getent hosts app >/dev/null');
  assert.equal(indexes[2], indexes[1] + 2);
  assert.equal(client.run, 'node ops/zerops-dev/reference-client.mjs --config "$STABLE_CONFIG" --apply --expectation "$RUNNER_TEMP/reference-expectation.json" >/dev/null 2>&1');
  assert.ok(verify.run.includes('reference-verify.mjs --config "$STABLE_CONFIG" --expectation "$RUNNER_TEMP/reference-expectation.json" >/dev/null 2>&1'));
  assert.equal(verify.env, undefined);
  const cleanup = promote.steps[indexes[5] + 1];
  assert.equal(cleanup.if, 'always()');
  assert.equal(cleanup.run, 'rm -f -- "$RUNNER_TEMP/reference-expectation.json"');
  assert.deepEqual(Object.keys(deploy.env).sort(), ['RELEASE_SHA', 'ZEROPS_TOKEN']);
  assert.equal(deploy.env.RELEASE_SHA, sha);
  assert.match(route.run, /route-stage-domains\.sh ontos-shop\.web-revolution\.cz kWAsjGyoTHClG0pL4S1GJA 3070 >/u);
  assert.match(verify.run, /exit 1\s*$/u);
  for (const step of [client, deploy, route, verify]) assert.equal(step.if, undefined);
  assert.equal(JSON.stringify(jobs).split('reference-deploy.mjs').length, 2);
});

test('public verification requires a fresh local receipt and cleanup removes it', t => {
  const dir = mkdtempSync(join(tmpdir(), 'reference-verify-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const verify = promote.steps.find(step => step.run?.includes('reference-verify.mjs'));
  const cleanup = promote.steps[promote.steps.indexOf(verify) + 1];
  const run = script => spawnSync('bash', ['-c', `node() { [[ "$4" == --expectation && "$5" == "$RUNNER_TEMP/reference-expectation.json" ]]; }
    sleep() { exit 2; }
    ${script}`], { env: { PATH: process.env.PATH, RUNNER_TEMP: dir } }).status;
  assert.equal(run(verify.run), 1);
  writeFileSync(join(dir, 'reference-expectation.json'), '{}');
  assert.equal(run(verify.run), 0);
  assert.equal(run(cleanup.run), 0);
  assert.equal(run(verify.run), 1);
});

test('demo candidates exercise the same offline packager without a deployment', () => {
  const job = jobsOf('ultramodern-workspace-gates')['stage-runtime'];
  const proof = job.steps.find(step => step.run === 'python3 ops/zerops-dev/reference_artifact.py');
  assert.ok(pack.run.includes(proof.run));
  assert.match(proof.if, /refs\/heads\/candidate\//u);
  assert.equal(proof.env.RELEASE_SHA, '${{ github.sha }}');
  assert.doesNotMatch(JSON.stringify(job), /secrets\.|reference-deploy/u);
});

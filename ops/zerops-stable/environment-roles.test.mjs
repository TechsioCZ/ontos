import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const { parse } = createRequire(new URL('../../app/package.json', import.meta.url))('yaml');
const readWorkflow = (name) => parse(readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
const stable = readWorkflow('zerops-stage');
const dev = readWorkflow('zerops-dev');
const STABLE_PROJECT = 't1ljmn3DRDafgi8AuPvhdQ';
const DEV_PROJECT = 'TMULOfPyTFWAKabzFcvANQ';

test('the preserved ontos-stage STABLE workflow is explicitly named and dispatch-only', () => {
  assert.match(stable.name, /STABLE/u);
  assert.match(stable.name, /dispatch/iu);
  assert.deepEqual(Object.keys(stable.on), ['workflow_dispatch']);
  assert.equal(stable.env.STAGE_SHELL_URL, 'https://ontos-stage.web-revolution.cz');
  // One job releases. The regression suite after it reads only its own AKROS_E2E_* credentials from stage-edge.
  assert.deepEqual(Object.keys(stable.jobs), ['deliver', 'e2e']);
  const suite = stable.jobs.e2e;
  assert.deepEqual(suite.needs, ['deliver']);
  assert.equal(suite.if, "github.ref == 'refs/heads/demo/sales-crm'");
  const suiteSecrets = [...JSON.stringify(suite).matchAll(/secrets\.([A-Z0-9_]+)/gu)].map(([, name]) => name);
  assert.ok(suiteSecrets.length > 0 && suiteSecrets.every((name) => name.startsWith('AKROS_E2E_')), String(suiteSecrets));
  const delivery = stable.jobs.deliver;
  assert.equal(delivery.if, "github.ref == 'refs/heads/demo/sales-crm'");
  assert.equal(delivery.environment.name, 'stage-edge');
  assert.equal(delivery.env.ZEROPS_PROJECT_ID, '${{ vars.ZEROPS_PROJECT_ID }}');
  const guard = delivery.steps.find((step) => step.env?.EXPECTED_PROJECT === STABLE_PROJECT);
  assert.ok(guard, 'a fixed project guard must precede delivery');
  const guardIndex = delivery.steps.indexOf(guard);
  const liveIndex = delivery.steps.findIndex((step) => step.uses === './.github/actions/deliver-stage');
  assert.ok(liveIndex > guardIndex, 'guard must run before the delivery action');
  for (const [event, project, origin, allowed] of [
    ['workflow_dispatch', STABLE_PROJECT, stable.env.STAGE_SHELL_URL, true],
    ['push', STABLE_PROJECT, stable.env.STAGE_SHELL_URL, false],
    ['workflow_dispatch', DEV_PROJECT, stable.env.STAGE_SHELL_URL, false],
    ['workflow_dispatch', STABLE_PROJECT, 'https://ontos.web-revolution.cz', false],
  ]) {
    const result = spawnSync('bash', ['-euo', 'pipefail', '-c', guard.run], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, ...guard.env, GITHUB_EVENT_NAME: event, ZEROPS_PROJECT_ID: project, STAGE_SHELL_URL: origin },
    });
    assert.equal(result.status === 0, allowed, `${event}: ${project}: ${origin}: ${result.stderr}`);
  }
});

test('DEV is the only automatic release and pins the pushed SHA without a paths filter', () => {
  assert.match(dev.name, /Dev|DEV/u);
  assert.doesNotMatch(dev.name, /Stable|STABLE|Stage/u);
  assert.deepEqual(dev.on.push, { branches: ['demo/sales-crm'] });
  const pin = dev.jobs.pin.steps.find((step) => step.id === 'pin');
  assert.equal(pin.env.REF, "${{ github.event_name == 'push' && github.sha || inputs.ref }}");
  assert.equal(dev.jobs.deploy.if, "github.event_name == 'push' || inputs.mode == 'deploy'");
  assert.equal(dev.concurrency['cancel-in-progress'], false, 'never interrupt an active install');
  for (const name of ['build', 'deploy', 'verify']) {
    const config = dev.jobs[name].steps.find((step) => step.run?.includes("printf '%s\\n' \"$STABLE_CONFIG_JSON\""));
    assert.ok(config, `${name}: config consumer`);
    assert.ok(config.run.includes(`.projectId == "${DEV_PROJECT}"`), `${name}: DEV allowlist`);
    assert.ok(config.run.includes(`.projectId != "${STABLE_PROJECT}"`), `${name}: STABLE rejection`);
    const predicate = config.run.match(/jq -e '(?<predicate>[\s\S]*?)' "\$config"/u)?.groups?.predicate;
    assert.ok(predicate, `${name}: executable config guard`);
    const origins = {
      shell: 'https://ontos.web-revolution.cz',
      storefront: 'https://ontos-akros.web-revolution.cz',
      shop: 'https://ontos-shop.web-revolution.cz',
      n1: 'https://ontos-n1.web-revolution.cz',
    };
    for (const [value, allowed] of [
      [{ schemaVersion: 1, projectId: DEV_PROJECT, origins }, true],
      [{ schemaVersion: 1, projectId: STABLE_PROJECT, origins }, false],
      ...Object.keys(origins).map((key) => [{ schemaVersion: 1, projectId: DEV_PROJECT, origins: { ...origins, [key]: 'https://ontos-stage.web-revolution.cz' } }, false]),
    ]) {
      const result = spawnSync('jq', ['-e', predicate], { input: JSON.stringify(value), encoding: 'utf8' });
      assert.equal(result.status === 0, allowed, `${name}: ${JSON.stringify(value)}: ${result.stderr}`);
    }
  }
});

test('legacy stable-labelled workflows cannot automatically route or deploy the DEV project', () => {
  for (const name of ['zerops-stable', 'zerops-stable-infra']) {
    const workflow = readWorkflow(name);
    assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch'], `${name}: no automatic events`);
    assert.match(workflow.name, /Legacy DEV/u, `${name}: do not offer a misleading stable operation`);
    const entrypoint = name === 'zerops-stable' ? 'pin' : 'authorize';
    const disabled = workflow.jobs[entrypoint].if;
    assert.ok(disabled === false || disabled === '${{ false }}', `${name}/${entrypoint}: retired entrypoint cannot run on dispatch`);
    for (const [jobName, job] of Object.entries(workflow.jobs)) {
      if (jobName === entrypoint) continue;
      const needs = Array.isArray(job.needs) ? job.needs : [job.needs];
      assert.ok(needs.includes(entrypoint), `${name}/${jobName}: depends on the disabled entrypoint`);
      assert.doesNotMatch(job.if ?? '', /always\(|!cancelled\(/u, `${name}/${jobName}: may not override skipped dependencies`);
    }
  }
});

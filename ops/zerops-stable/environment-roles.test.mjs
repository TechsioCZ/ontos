import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const { parse } = createRequire(new URL('../../app/package.json', import.meta.url))('yaml');
const readWorkflow = (name) => parse(readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
const stable = readWorkflow('zerops-stage');
const STABLE_PROJECT = 't1ljmn3DRDafgi8AuPvhdQ';
const DEV_PROJECT = 'TMULOfPyTFWAKabzFcvANQ';
const secretsOf = (value) => [...JSON.stringify(value).matchAll(/secrets\.([A-Z0-9_]+)/gu)].map(([, name]) => name);

test('the STABLE workflow is dispatch-only and its guard refuses a push event, the DEV project and a wrong origin', () => {
  assert.deepEqual(Object.keys(stable.on), ['workflow_dispatch']);
  const jobs = Object.entries(stable.jobs);
  const guarded = jobs.find(([, job]) => job.steps.some((step) => step.env?.EXPECTED_PROJECT === STABLE_PROJECT));
  assert.ok(guarded, 'a fixed project guard must exist');
  const [, delivery] = guarded;
  const guard = delivery.steps.find((step) => step.env?.EXPECTED_PROJECT === STABLE_PROJECT);
  const live = delivery.steps.findIndex((step) => step.uses?.startsWith('./.github/actions/'));
  assert.ok(live > delivery.steps.indexOf(guard), 'the guard must run before the first local delivery action');
  const origin = 'https://ontos-stage.web-revolution.cz';
  for (const [event, project, shellUrl, allowed] of [
    ['workflow_dispatch', STABLE_PROJECT, origin, true],
    ['push', STABLE_PROJECT, origin, false],
    ['workflow_dispatch', DEV_PROJECT, origin, false],
    ['workflow_dispatch', STABLE_PROJECT, 'https://ontos.web-revolution.cz', false],
  ]) {
    const result = spawnSync('bash', ['-euo', 'pipefail', '-c', guard.run], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, ...guard.env, GITHUB_EVENT_NAME: event, ZEROPS_PROJECT_ID: project, STAGE_SHELL_URL: shellUrl },
    });
    assert.equal(result.status === 0, allowed, `${event}: ${project}: ${shellUrl}: ${result.stderr}`);
  }
});

test('STABLE jobs that hold secrets run only for demo/sales-crm, and the regression job gets no deploy secret', () => {
  const onDemo = (name) => {
    const job = stable.jobs[name];
    return /refs\/heads\/demo\/sales-crm/u.test(String(job.if)) || [job.needs ?? []].flat().some(onDemo);
  };
  for (const [name, job] of Object.entries(stable.jobs)) {
    const secrets = secretsOf(job);
    if (secrets.length === 0) continue;
    assert.ok(onDemo(name), `${name} holds secrets but is not gated to demo/sales-crm`);
    if (secrets.some((secret) => secret.startsWith('AKROS_E2E_'))) {
      for (const secret of secrets) assert.ok(secret.startsWith('AKROS_E2E_'), `${name} receives ${secret}`);
    }
  }
});

test('legacy stable-labelled workflows cannot automatically route or deploy the DEV project', () => {
  for (const name of ['zerops-stable', 'zerops-stable-infra']) {
    const workflow = readWorkflow(name);
    assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch'], `${name}: no automatic events`);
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

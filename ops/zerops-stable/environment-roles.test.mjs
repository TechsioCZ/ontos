import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(new URL('../../app/package.json', import.meta.url));
const { parse } = require('yaml');
const { parseSync } = require('oxc-parser');
const readWorkflow = (name) => parse(readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
const stable = readWorkflow('zerops-stage');
const STABLE_PROJECT = 't1ljmn3DRDafgi8AuPvhdQ';
const DEV_PROJECT = 'TMULOfPyTFWAKabzFcvANQ';
const secretsOf = (value) => [...JSON.stringify(value).matchAll(/secrets\.([A-Z0-9_]+)/gu)].map(([, name]) => name);

test('the STABLE workflow is dispatch-only and its guard refuses a push event, the DEV project and a wrong origin', () => {
  assert.deepEqual(Object.keys(stable.on), ['workflow_dispatch']);
  for (const delivery of [stable.jobs.deliver, stable.jobs['outbox-dead-delivery']]) {
    const guard = delivery.steps.find((step) => step.env?.EXPECTED_PROJECT === STABLE_PROJECT);
    assert.ok(guard);
    const live = delivery.steps.findIndex((step) => step.uses);
    assert.ok(live > delivery.steps.indexOf(guard), 'the guard must run before checkout');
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
  }
});

test('STABLE regression jobs get no deploy secrets', () => {
  for (const [name, job] of Object.entries(stable.jobs)) {
    const secrets = secretsOf(job);
    if (secrets.length === 0) continue;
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
    assert.equal(scheduled(workflow, entrypoint, dispatch('deploy')), false);
    for (const [jobName, job] of Object.entries(workflow.jobs)) {
      if (jobName === entrypoint) continue;
      const needs = Array.isArray(job.needs) ? job.needs : [job.needs];
      assert.equal(scheduled(workflow, jobName, dispatch('deploy')), false);
      assert.ok(needs.includes(entrypoint), `${name}/${jobName}: depends on the disabled entrypoint`);
    }
  }
});

// Interpret only the routing operators used by these workflows. Never execute workflow text.
function evaluate(expression, context, success = true) {
  if (typeof expression === 'boolean') return success && expression;
  const source = expression.replace(/^\$\{\{|\}\}$/gu, '').replaceAll('state-directory', 'stateDirectory').replaceAll('portal-vpn', 'portalVpn');
  const { program, errors } = parseSync('condition.js', source);
  assert.deepEqual(errors, []);
  assert.equal(program.body.length, 1);
  let overridesStatus = false;
  function value(node) {
    switch (node.type) {
      case 'ParenthesizedExpression': return value(node.expression);
      case 'Literal': return node.value;
      case 'Identifier':
        assert.ok(Object.hasOwn(context, node.name), node.name);
        return context[node.name];
      case 'MemberExpression': return value(node.object)[node.property.name];
      case 'LogicalExpression':
        if (node.operator === '&&') return value(node.left) && value(node.right);
        if (node.operator === '||') return value(node.left) || value(node.right);
        break;
      case 'BinaryExpression':
        if (node.operator === '==') return value(node.left) === value(node.right);
        if (node.operator === '!=') return value(node.left) !== value(node.right);
        break;
      case 'CallExpression':
        if (node.callee.name === 'always') { overridesStatus = true; return true; }
        if (node.callee.name === 'startsWith') return value(node.arguments[0]).startsWith(value(node.arguments[1]));
    }
    assert.fail(`unsupported workflow condition: ${expression}`);
  }
  const result = value(program.body[0].expression);
  return (success || overridesStatus) && result;
}

const dev = readWorkflow('zerops-dev');
const demo = readWorkflow('zerops-dev-demo');
const trunk = 'refs/heads/demo/sales-crm';
const dispatch = (mode, ref = trunk, event = 'workflow_dispatch') => ({ github: { ref, event_name: event }, inputs: { mode } });
function scheduled(workflow, name, context) {
  const job = workflow.jobs[name];
  const ready = [job.needs ?? []].flat().every((needs) => scheduled(workflow, needs, context));
  return evaluate(job.if ?? true, context, ready);
}

test('only trusted refs can reach credentialed jobs; operator modes never deliver', () => {
  for (const workflow of [dev, stable, demo]) {
    const modes = workflow.on.workflow_dispatch.inputs.mode?.options ?? [''];
    for (const [name, job] of Object.entries(workflow.jobs)) {
      if (!secretsOf(job).length) continue;
      for (const mode of modes) {
        for (const ref of ['refs/heads/main', 'refs/tags/demo/sales-crm', 'refs/heads/demo/sales-crm-other']) {
          assert.equal(scheduled(workflow, name, dispatch(mode, ref)), false, `${name}: ${ref}`);
        }
      }
    }
  }
  for (const ref of [trunk, 'refs/heads/candidate/test']) {
    for (const mode of ['deliver', 'outbox-dead-delivery']) {
      for (const job of ['deliver', 'outbox-dead-delivery']) assert.equal(scheduled(stable, job, dispatch(mode, ref)), job === mode);
    }
  }
  for (const [mode, job] of [['accounts', 'accounts'], ['access-check', 'access'], ['access-release', 'access'], ['outbox-dead-delivery', 'outbox-dead-delivery'], ['resume', 'resume']]) {
    assert.equal(scheduled(dev, job, dispatch(mode)), true);
    assert.equal(scheduled(dev, job, dispatch(mode, trunk, 'push')), false);
    assert.equal(scheduled(dev, 'deploy', dispatch(mode)), false);
    assert.equal(evaluate(dev.concurrency.group, dispatch(mode)), job === 'accounts' ? 'zerops-dev-accounts' : 'zerops-dev-delivery');
  }
});

test('VPN cleanup runs after a failure only for the join that created state', () => {
  for (const workflow of [dev, demo, stable]) {
    for (const { steps } of Object.values(workflow.jobs)) {
      for (const [index, step] of steps.entries()) {
        if (!['vpn', 'portal-vpn'].includes(step.id)) continue;
        const clear = steps.slice(index + 1).find((candidate) => candidate.env?.VPN_STATE_DIRECTORY);
        assert.ok(clear);
        for (const stateDirectory of ['', '/runner/private']) {
          const context = { steps: { [step.id === 'vpn' ? 'vpn' : 'portalVpn']: { outputs: { stateDirectory } } } };
          assert.equal(evaluate(clear.env.VPN_STATE_DIRECTORY, context), stateDirectory);
          assert.equal(evaluate(clear.if, context, false), Boolean(stateDirectory));
        }
      }
    }
  }
});

test('publish only for a current app deployment, and upload sealed keys only for a recipient', () => {
  const steps = stable.jobs.deliver.steps;
  const vpn = steps.findIndex(({ id }) => id === 'portal-vpn');
  for (const current of ['true', 'false']) for (const app of ['true', 'false']) {
    const context = { steps: { head: { outputs: { current } }, plan: { outputs: { app } } } };
    for (const step of [steps.find(/** @param {{ id?: string }} step */ (step) => step.id === 'release-catalogs'), steps[vpn + 1]]) assert.equal(evaluate(step.if, context), current === 'true' && app === 'true');
  }
  const upload = demo.jobs.demo.steps.find((step) => step.with?.name === 'search-projection-key-sealed');
  for (const mode of ['demo-modules', 'demo-storefront-client']) for (const recipient of ['', 'key']) {
    assert.equal(evaluate(upload.if, { steps: { request: { outputs: { mode, recipient } } } }, false), mode === 'demo-modules' && recipient !== '');
  }
});

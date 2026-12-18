import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const { parse } = createRequire(new URL('../../app/package.json', import.meta.url))('yaml');
const workflow = parse(readFileSync(new URL('../../.github/workflows/zerops-dev.yml', import.meta.url), 'utf8'));
const pin = workflow.jobs.pin.steps.find((step) => step.id === 'pin');
const origins = {
  shell: 'https://ontos.web-revolution.cz',
  storefront: 'https://ontos-akros.web-revolution.cz',
  shop: 'https://ontos-shop.web-revolution.cz',
  n1: 'https://ontos-n1.web-revolution.cz',
};

// Pushes and deploys share one delivery queue; a dispatched accounts run waits in its own, so no push replaces it.
const DELIVERY_GROUP =
  "${{ github.event_name == 'workflow_dispatch' && startsWith(inputs.mode, 'accounts') && 'zerops-dev-accounts' || 'zerops-dev-delivery' }}";

test('every demo branch push installs dev, without paths or candidate promotion machinery', () => {
  assert.deepEqual(workflow.on.push, { branches: ['demo/sales-crm'] });
  assert.equal(workflow.jobs.pin.if, "github.ref == 'refs/heads/demo/sales-crm' && (github.event_name == 'push' || inputs.mode == 'build' || inputs.mode == 'deploy' || inputs.mode == 'verify')");
  assert.equal(workflow.jobs.build.if, "github.event_name == 'push' || inputs.mode == 'build' || inputs.mode == 'deploy'");
  assert.equal(workflow.jobs.deploy.if, "github.event_name == 'push' || inputs.mode == 'deploy'");
  assert.equal(workflow.jobs.verify.if, "inputs.mode == 'verify'");
  assert.deepEqual(workflow.jobs.deploy.needs, ['pin', 'build']);
  assert.deepEqual(workflow.concurrency, { group: DELIVERY_GROUP, 'cancel-in-progress': false });
  assert.equal(pin.env.REF, "${{ github.event_name == 'push' && github.sha || inputs.ref }}");
  assert.equal(pin.env.MODE, "${{ github.event_name == 'push' && 'deploy' || inputs.mode }}");
  assert.equal(pin.env.EVENT_NAME, '${{ github.event_name }}');
  assert.equal(pin.env.PUSH_SHA, '${{ github.sha }}');
  assert.equal(workflow.jobs.pin.steps[0].with.ref, '${{ github.sha }}');
  for (const name of ['build', 'deploy', 'verify']) {
    const checkout = workflow.jobs[name].steps[0];
    assert.equal(checkout.with.ref, '${{ needs.pin.outputs.sha }}', name);
    assert.equal(checkout.with['persist-credentials'], false, name);
  }
  const upload = workflow.jobs.build.steps.find((step) => step.uses?.startsWith('actions/upload-artifact@'));
  const download = workflow.jobs.deploy.steps.find((step) => step.uses?.startsWith('actions/download-artifact@'));
  assert.equal(upload.with.name, download.with.name);
  assert.match(upload.with.name, /needs\.pin\.outputs\.sha/u);
});

// Run the actual pin shell with local command doubles: no repository writes, commits, network or credentials.
function runPin(overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'ontos-dev-workflow-test-'));
  const sha = 'a'.repeat(40);
  const tag = 'sales-stable/2026-11-27';
  const doubles = `
    git() {
      case "$1" in
        rev-parse)
          case "\${@: -1}" in
            "$PUSH_SHA^{commit}") printf '%s\\n' "$PUSH_SHA" ;;
            "refs/tags/$TEST_TAG^{commit}") printf '%s\\n' "$TAG_SHA" ;;
            *) echo 'unexpected or moving git ref' >&2; return 90 ;;
          esac ;;
        for-each-ref) printf '%s\\n' "$TEST_TAG" ;;
        *) echo 'unexpected git mutation' >&2; return 91 ;;
      esac
    }
    node() {
      [[ "$*" == "ops/zerops-stable/release.mjs inspect --tag $TEST_TAG" ]] || return 92
      printf '{"published":%s}\\n' "$PUBLISHED"
    }
  `;
  try {
    const result = spawnSync('bash', ['-c', `${doubles}\n${pin.run}`], {
      encoding: 'utf8',
      env: {
        ...process.env,
        EVENT_NAME: 'push', REF: sha, PUSH_SHA: sha, MODE: 'deploy',
        TEST_TAG: tag, TAG_SHA: sha, PUBLISHED: 'true',
        RUNNER_TEMP: directory, GITHUB_OUTPUT: join(directory, 'output'), GITHUB_STEP_SUMMARY: join(directory, 'summary'),
        ...overrides,
      },
    });
    result.output = existsSync(join(directory, 'output')) ? readFileSync(join(directory, 'output'), 'utf8') : '';
    return result;
  } finally {
    // directory is the exact path returned by mkdtempSync above, never a derived deletion target.
    rmSync(directory, { recursive: true, force: true });
  }
}

test('queued push pins the event SHA, not a moving branch or ambiguous origin ref', () => {
  const result = runPin();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.output, /tag=sales-stable\/2026-11-27/u);
  assert.match(result.output, new RegExp(`sha=${'a'.repeat(40)}`, 'u'));
});

test('pin fails closed for a mismatching tag, unpublished tag, or non-SHA push ref', () => {
  for (const overrides of [
    { TAG_SHA: 'b'.repeat(40) },
    { PUBLISHED: 'false' },
    { REF: 'demo/sales-crm' },
  ]) {
    const result = runPin(overrides);
    assert.notEqual(result.status, 0, JSON.stringify(overrides));
    assert.doesNotMatch(result.output, /^sha=/mu);
  }
});

test('power controls share the delivery queue and never build, deploy or reseed accounts', () => {
  const job = workflow.jobs.power;
  assert.match(job.if, /workflow_dispatch/u);
  assert.match(job.if, /refs\/heads\/demo\/sales-crm/u);
  assert.equal(job.environment.name, 'sales-stable');
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.mode.options, ['build', 'deploy', 'verify', 'start', 'stop', 'accounts-plan', 'accounts', 'accounts-access', 'inspect']);
  assert.equal(workflow.on.workflow_dispatch.inputs.include_datastores.default, false);
  const script = job.steps.find((step) => step.env?.ACTION).run;
  assert.match(script, /ops\/zerops-dev\/lifecycle\.mjs/u);
  assert.match(script, /\$ACTION.*stop.*INCLUDE_DATASTORES.*true/u);
  assert.doesNotMatch(JSON.stringify(job), /gha-bootstrap|deploy\.mjs|release\.mjs|route-stage|cloudflare/iu);
});

test('delivery wakes DEV, guards the reduced topology and retires old runtimes only after verification', () => {
  const steps = workflow.jobs.deploy.steps;
  const wake = steps.findIndex((step) => step.name === 'Wake deployed DEV services before delivery');
  const plan = steps.findIndex((step) => step.id === 'plan');
  const verify = steps.findIndex((step) => step.name === 'Verify DEV runs the release');
  const retire = steps.findIndex((step) => step.run?.includes('lifecycle.mjs retire'));
  assert.ok(wake >= 0 && wake < plan);
  assert.ok(retire > verify);
  assert.ok(steps.find((step) => step.run?.includes('mapfile -t routes')).run.includes('select($c.services[$service] != null)'));
  for (const name of ['build', 'deploy', 'verify']) assert.ok(workflow.jobs[name].steps.some((step) => step.run?.includes('lifecycle.mjs inspect')), name);
  assert.ok(workflow.jobs.build.steps.some((step) => step.run?.includes("'ops/zerops-dev/*.test.mjs'")));
});

test('every app install first adds the missing generated owner keys, so the pushed app starts with them', () => {
  const steps = workflow.jobs.deploy.steps;
  const beforeApp = steps.findIndex((step) => step.run?.includes('gha-bootstrap.mjs before-app'));
  const ownerKeys = steps.findIndex((step) => step.run?.includes('gha-bootstrap.mjs owner-keys'));
  const install = steps.findIndex((step) => step.name === 'Install');
  assert.ok(beforeApp >= 0 && beforeApp < ownerKeys && ownerKeys < install);
  assert.equal(steps[ownerKeys].if, steps[install].if);
  assert.equal(steps[ownerKeys].run, 'node ops/zerops-stable/gha-bootstrap.mjs owner-keys --config "$STABLE_CONFIG" --apply');
  assert.deepEqual(Object.keys(steps[ownerKeys].env), ['ZEROPS_TOKEN']);
});

test('once DEV runs the release, the delivery publishes the access catalog and then adds the Search address reader key', () => {
  const steps = workflow.jobs.deploy.steps;
  const verified = steps.findLastIndex((step) => step.run?.includes('deploy.mjs verify'));
  const access = steps.findIndex((step) => step.run?.includes('gha-bootstrap.mjs access-release'));
  const reader = steps.findIndex((step) => step.run?.includes('demo-storefront.mjs address-reader'));
  const clear = steps.findIndex((step) => step.name === "Clear this runner's VPN key and configuration");
  assert.ok(verified >= 0 && verified < access && access < reader && reader < clear);
  assert.equal(steps[access].if, undefined);
  assert.equal(steps[access].run, 'node ops/zerops-stable/gha-bootstrap.mjs access-release --config "$STABLE_CONFIG" --apply');
  assert.deepEqual(Object.keys(steps[access].env), ['ZEROPS_TOKEN']);
  assert.equal(steps[reader].if, "steps.plan.outputs.bootstrap != 'true'");
  assert.equal(steps[reader].run, 'node ops/zerops-dev/demo-storefront.mjs address-reader --config "$STABLE_CONFIG" --apply');
  assert.deepEqual(Object.keys(steps[reader].env).sort(), ['DEV_EXTRA_ACCOUNTS_JSON', 'ZEROPS_TOKEN']);
});

test('all config consumers allow only the DEV project and exact DEV origins before operations', () => {
  for (const name of ['build', 'deploy', 'verify', 'accounts']) {
    const job = workflow.jobs[name];
    assert.equal(job.environment.name, 'sales-stable', 'reuse existing dev-project credentials without extracting secrets');
    const configIndex = job.steps.findIndex((step) => step.run?.includes("printf '%s\\n' \"$STABLE_CONFIG_JSON\""));
    assert.ok(configIndex >= 0, name);
    const config = job.steps[configIndex];
    assert.match(config.run, /projectId == "TMULOfPyTFWAKabzFcvANQ"/u);
    assert.match(config.run, /projectId != "t1ljmn3DRDafgi8AuPvhdQ"/u);
    const guard = config.run.match(/jq -e '(?<predicate>[\s\S]*?)' "\$config"/u)?.groups?.predicate;
    assert.ok(guard, name);
    const valid = { schemaVersion: 1, projectId: 'TMULOfPyTFWAKabzFcvANQ', origins };
    const invalid = [
      {},
      { ...valid, projectId: 't1ljmn3DRDafgi8AuPvhdQ' },
      { ...valid, projectId: 'some-other-project' },
      { ...valid, schemaVersion: 2 },
      { ...valid, origins: null },
      { ...valid, origins: { ...origins, extra: 'https://ontos-stage.web-revolution.cz' } },
      ...Object.keys(origins).flatMap((key) => [
        { ...valid, origins: { ...origins, [key]: 'https://ontos-stage.web-revolution.cz' } },
        { ...valid, origins: { ...origins, [key]: 'https://foreign.example.com' } },
        { ...valid, origins: { ...origins, [key]: null } },
        { ...valid, origins: Object.fromEntries(Object.entries(origins).filter(([name]) => name !== key)) },
      ]),
    ];
    for (const [value, allowed] of [[valid, true], ...invalid.map((value) => [value, false])]) {
      const result = spawnSync('jq', ['-e', guard], { input: JSON.stringify(value), encoding: 'utf8' });
      assert.ifError(result.error);
      assert.equal(result.status === 0, allowed, `${name}: ${JSON.stringify(value)}`);
    }
    // Even the verification-only job validates its config before handing it to the operational tool.
    const firstOperation = job.steps.findIndex((step) => /node ops\/zerops-stable\/(?:deploy|gha-bootstrap)\.mjs/u.test(step.run ?? ''));
    assert.ok(firstOperation >= configIndex, name);
    if (firstOperation === configIndex) {
      assert.ok(config.run.indexOf('jq -e') < config.run.indexOf('node ops/zerops-stable/'), name);
    }
  }
});

test('account reconciliation is dispatch-only, shares the delivery queue and reuses the first install VPN and bootstrap', () => {
  const job = workflow.jobs.accounts;
  assert.equal(job.needs, undefined, 'reconciling accounts never pins, builds or deploys a release');
  assert.match(job.if, /refs\/heads\/demo\/sales-crm/u);
  assert.match(job.if, /workflow_dispatch.*inputs\.mode == 'accounts-plan'.*inputs\.mode == 'accounts'/u);
  assert.equal(job.environment.name, 'sales-stable');
  const deploy = workflow.jobs.deploy.steps;
  const same = (name) => [deploy.find((step) => step.name === name), job.steps.find((step) => step.name === name)];
  for (const name of ['Write the sales-stable config outside the repository', 'Join the DEV project VPN', "Clear this runner's VPN key and configuration"]) {
    const [first, again] = same(name);
    assert.equal(again.run, first.run, name);
  }
  assert.deepEqual(same("Clear this runner's VPN key and configuration")[1].env, same("Clear this runner's VPN key and configuration")[0].env);
  const names = job.steps.map((step) => step.name);
  const reconcile = job.steps.find((step) => step.name === 'Reconcile the DEV accounts');
  assert.ok(names.indexOf('Join the DEV project VPN') < names.indexOf('Reconcile the DEV accounts'));
  assert.match(reconcile.run, /gha-bootstrap\.mjs "\$\{args\[@\]\}"/u);
  assert.match(reconcile.run, /MODE" == accounts \]\]; then args\+=\(--apply\)/u);
  assert.deepEqual(Object.keys(reconcile.env).sort(), ['DEV_EXTRA_ACCOUNTS_JSON', 'MODE', 'STABLE_BOOTSTRAP_JSON', 'ZEROPS_TOKEN']);
  assert.doesNotMatch(JSON.stringify(job), /deploy\.mjs|release\.mjs|route-stage|CLOUDFLARE/u);
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// The Demo setup workflow: its triggers and queue, and the request step that takes the same JSON from a dispatch
// input or from the file, refusing anything a malformed request or a smuggled line could make it emit.
const { parse } = createRequire(new URL('../../app/package.json', import.meta.url))('yaml');
const text = readFileSync(new URL('../../.github/workflows/zerops-dev-demo.yml', import.meta.url), 'utf8');
const workflow = parse(text);
const jobs = Object.entries(workflow.jobs);
const steps = jobs.flatMap(([, job]) => job.steps ?? []);
const secretsOf = (value) => [...JSON.stringify(value).matchAll(/secrets\.([A-Z0-9_]+)/gu)].map(([, name]) => name);

test('the Demo setup runs on its request file push or by dispatch, only for demo/sales-crm, in its own queue', () => {
  assert.deepEqual(workflow.on.push.branches, ['demo/sales-crm']);
  assert.deepEqual(workflow.on.push.paths, ['ops/zerops-dev/demo-setup.request']);
  assert.equal(workflow.on.workflow_dispatch.inputs.request.type, 'string');
  assert.equal(workflow.on.workflow_dispatch.inputs.request.default, '');
  assert.deepEqual(workflow.concurrency, { group: 'zerops-dev-demo-setup', 'cancel-in-progress': false });
  for (const [, job] of jobs) {
    assert.match(String(job.if), /refs\/heads\/demo\/sales-crm/u);
    if (secretsOf(job).length > 0) assert.equal(job.environment?.name, 'sales-stable');
  }
  for (const step of steps) assert.ok(!String(step.run ?? '').includes('${{'));
});

test('the request comes from the dispatch input when given, else from the file, and a malformed or multi-line one is refused', () => {
  const step = steps.find((candidate) => candidate.id === 'request');
  assert.ok(step, 'the Read the setup request step exists');
  const valid = {
    mode: 'demo-modules',
    modules: 'commerce.search',
    redrive_search: false,
    release_project_refresh: '',
    recipient: '',
    release_title_rebuild: '',
  };
  /** Writes `fileContent` as the request file, runs the step with `requestEnv` as the input, returns status and output. */
  function run(requestEnv, fileContent) {
    const directory = mkdtempSync(join(tmpdir(), 'ontos-demo-request-'));
    try {
      mkdirSync(join(directory, 'ops/zerops-dev'), { recursive: true });
      mkdirSync(join(directory, 'runner'));
      writeFileSync(join(directory, 'ops/zerops-dev/demo-setup.request'), fileContent);
      const out = join(directory, 'out');
      const result = spawnSync('bash', ['-c', step.run], {
        cwd: directory,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          REQUEST: requestEnv,
          RUNNER_TEMP: join(directory, 'runner'),
          GITHUB_OUTPUT: out,
        },
      });
      return { status: result.status, output: existsSync(out) ? readFileSync(out, 'utf8') : '' };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  const fromFile = run('', JSON.stringify({ ...valid, modules: 'commerce.content' }));
  assert.equal(fromFile.status, 0);
  assert.match(fromFile.output, /^modules=commerce\.content$/mu);

  const fromInput = run(
    JSON.stringify({ ...valid, mode: 'demo-storefront-client', recipient: 'cHVibGlj' }),
    JSON.stringify({ ...valid, modules: 'commerce.content' }),
  );
  assert.equal(fromInput.status, 0);
  assert.match(fromInput.output, /^mode=demo-storefront-client$/mu);
  assert.match(fromInput.output, /^recipient=cHVibGlj$/mu);
  assert.ok(!fromInput.output.includes('commerce.content'));

  const badMode = run(JSON.stringify({ ...valid, mode: 'other' }), '{}');
  assert.notEqual(badMode.status, 0);
  assert.equal(badMode.output, '');

  const injected = run(JSON.stringify({ ...valid, modules: 'commerce.search\nmode=demo-storefront-client' }), '{}');
  assert.notEqual(injected.status, 0);
  assert.equal(injected.output, '');

  const notJson = run('not json', '{}');
  assert.notEqual(notJson.status, 0);
});

test('a demo-modules run with a recipient seals the Search projection key and uploads only that file, for one day', () => {
  const setup = steps.find((candidate) => candidate.name === 'Run the OntOS Demo setup');
  assert.ok(setup, 'the setup step exists');
  assert.ok(
    setup.run.includes(
      'args+=(--recipient-file "$RUNNER_TEMP/demo/recipient.pem" --output "$RUNNER_TEMP/demo/search-projection-key.sealed.json")',
    ),
  );
  const upload = steps.find((candidate) => candidate.name === 'Upload the sealed Search projection key');
  assert.ok(upload, 'the upload step exists');
  assert.equal(upload.if, "always() && steps.request.outputs.mode == 'demo-modules' && steps.request.outputs.recipient != ''");
  assert.equal(upload.with.name, 'search-projection-key-sealed');
  assert.equal(upload.with.path, '${{ runner.temp }}/demo/search-projection-key.sealed.json');
  assert.equal(upload.with['retention-days'], 1);
});

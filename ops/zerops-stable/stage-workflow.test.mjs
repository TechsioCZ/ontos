import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// Behaviour of the STABLE workflow (.github/workflows/zerops-stage.yml), checked by running its shell steps with the
// runner's tools replaced by recorders.
const { parse } = createRequire(new URL('../../app/package.json', import.meta.url))('yaml');
const workflow = parse(readFileSync(new URL('../../.github/workflows/zerops-stage.yml', import.meta.url), 'utf8'));
const steps = Object.values(workflow.jobs).flatMap((job) => job.steps ?? []);

/** Runs a step's shell under strict Bash in a scratch directory; `tools` are scripts put first on PATH. */
const runStep = (step, env, tools = {}) => {
  const directory = mkdtempSync(join(tmpdir(), 'ontos-stage-step-'));
  try {
    const bin = join(directory, 'bin');
    mkdirSync(bin);
    for (const [name, body] of Object.entries(tools)) {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    }
    const runner = join(directory, 'runner');
    mkdirSync(runner);
    const result = spawnSync('bash', ['-c', step.run], {
      cwd: directory,
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_OUTPUT: join(directory, 'github-output'),
        GITHUB_STEP_SUMMARY: join(directory, 'summary'),
        RUNNER_TEMP: runner,
        SCRATCH: directory,
        ...env,
      },
    });
    const read = (name) => (existsSync(join(directory, name)) ? readFileSync(join(directory, name), 'utf8') : '');
    return { ...result, calls: read('calls'), summary: read('summary') };
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
};

/** zcli, sudo and mktemp as the VPN join calls them; db18 resolves on the `resolvesAt`-th lookup (0: never). */
const vpnTools = (resolvesAt) => ({
  getent: `n=$(($(cat "$SCRATCH/lookups" 2>/dev/null || echo 0) + 1)); echo "$n" >"$SCRATCH/lookups"; echo "getent $*" >>"$SCRATCH/calls"; [ ${String(resolvesAt)} -gt 0 ] && [ "$n" -ge ${String(resolvesAt)} ]`,
  mktemp: 'mkdir -p "$SCRATCH/vpn-state" && echo "$SCRATCH/vpn-state"',
  node: 'echo "$SCRATCH/bin/zcli"',
  sleep: ':',
  sudo: 'echo "sudo $*" >>"$SCRATCH/calls"',
  zcli: ':',
});

test('every STABLE VPN join ends only when db18 resolves, and gives up after 30 s', () => {
  const joins = steps.filter((step) => String(step.run ?? '').includes(' vpn up '));
  assert.ok(joins.length >= 2, 'the delivery joins the VPN for the logins and for the Commerce portal');
  for (const join of joins) {
    const env = { ZEROPS_PROJECT_ID: 't1ljmn3DRDafgi8AuPvhdQ', ZEROPS_TOKEN: 'token' };
    const resolved = runStep(join, env, vpnTools(3));
    assert.equal(resolved.status, 0, `${join.name}: ${resolved.stderr}`);
    assert.match(
      resolved.calls,
      /^sudo .* vpn up --project-id t1ljmn3DRDafgi8AuPvhdQ --mtu 1350\n(getent hosts db18\n){3}$/u,
    );
    const unresolved = runStep(join, env, vpnTools(0));
    assert.notEqual(unresolved.status, 0, join.name);
    assert.equal(unresolved.calls.match(/getent hosts db18/gu)?.length, 60, join.name);
    assert.match(unresolved.stderr, /db18 did not resolve within 30 s/u);
  }
});

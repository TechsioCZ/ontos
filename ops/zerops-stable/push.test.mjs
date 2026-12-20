import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('../../app/scripts/zerops/push-service.sh', import.meta.url));

test('the real uploader recognizes the stable shop setup and refuses an absent package before contacting Zerops', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'stable-shop-dispatch-'));
  try {
    const contact = path.join(directory, 'contact');
    writeFileSync(path.join(directory, 'curl'), '#!/bin/sh\n: > "$TMPDIR/contact"\nexit 99\n', { mode: 0o755 });
    const run = () => spawnSync('bash', [script, 'not-a-live-service', 'shop', 'not-a-release'], {
      cwd: directory,
      encoding: 'utf8',
      env: { PATH: `${directory}:${process.env.PATH}`, TMPDIR: directory, ZEROPS_TOKEN: 'test-only-not-a-credential' },
    });
    assert.equal(run().status, 1);
    assert.ok(!existsSync(contact));
    mkdirSync(path.join(directory, 'app'));
    for (const file of ['zerops.yaml', '.zerops-storefront.tar.gz', '.zerops-storefront.json']) {
      writeFileSync(path.join(directory, 'app', file), 'fixture');
    }
    writeFileSync(path.join(directory, 'cp'), '#!/bin/sh\nexit 42\n', { mode: 0o755 });
    assert.equal(run().status, 42);
    assert.ok(!existsSync(contact));
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

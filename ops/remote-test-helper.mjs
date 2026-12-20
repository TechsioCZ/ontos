import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Exercise shell quoting and exit propagation without invoking the app's commands.
export function remoteCalls(script, status = 0, fingerprint = 'ab'.repeat(32)) {
  const root = mkdtempSync(join(tmpdir(), 'remote-app-'));
  try {
    mkdirSync(join(root, 'apps/shell-super-app'), { recursive: true });
    writeFileSync(join(root, 'calls'), '');
    writeFileSync(join(root, 'node'), `#!/bin/sh
if [ "$1" = -e ]; then exit 0; fi
printf '%s\\0' "$@" >> "$ROOT/calls"
printf '\\0' >> "$ROOT/calls"
if [ "$1" = scripts/demo/register-stage-workloads.mts ]; then
  echo "{ fingerprint: '$FINGERPRINT', mode: 'dry-run' }"
fi
exit "$STATUS"
`, { mode: 0o755 });
    const result = spawnSync('sh', [], {
      cwd: root,
      env: { ROOT: root, FINGERPRINT: fingerprint, PATH: `${root}:/usr/bin:/bin`, ONTOS_PUBLIC_ORIGIN: 'https://example.invalid', STATUS: String(status) },
      input: script.replaceAll('cd /var/www/app', 'cd "$ROOT"'),
    });
    assert.equal(result.status, status);
    return readFileSync(join(root, 'calls'), 'utf8').split('\0\0').filter(Boolean).map((call) => call.split('\0'));
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}

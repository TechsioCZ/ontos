import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Demo-only signed-in relay exceptions pending D26 repair R (#1599).
export const demoRelayExceptions = [
  'commerce-storefront-invitations',
  'commerce-storefront-invitation-chain',
  'commerce-storefront-invitation-claim-recovery',
  'commerce-storefront-payment-terms',
  'commerce-storefront-consent',
].map((name) => `tests/integration/${name}.test.ts`);

// Let Bash select the runner and expand its arguments. Only the recording launchers are available on PATH.
export const recordIntegrationLaunches = (executor: string, tasks: readonly string[]) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ontos-executor-'));
  try {
    const script = path.join(root, 'executor.sh');
    const output = path.join(root, 'argv');
    writeFileSync(script, executor);
    symlinkSync('/bin/bash', path.join(root, 'bash'));
    const stub = (name: string, body: string) =>
      writeFileSync(path.join(root, name), `#!/bin/bash\nset -eu\n${body}\n`, { mode: 0o755 });
    stub(
      'mise',
      `printf '%s\\0' "$@" >> "$OUTPUT"\nprintf '%s' "\${ONTOS_CART_BROWSER_ONLY:-}" > "$OUTPUT.journeys"\nexit 17`,
    );
    stub('setsid', 'exec "$@"');
    stub(
      'timeout',
      `while [[ "$1" == --foreground || "$1" =~ ^--kill-after=[0-9]+s$ ]]; do shift; done
[[ "$1" =~ ^[0-9]+[sm]$ ]] || exit 2
printf '%s' "$1" > "$OUTPUT.duration"
shift
exec "$@"`,
    );
    return tasks.map((task) => {
      writeFileSync(output, '');
      writeFileSync(`${output}.duration`, '');
      writeFileSync(`${output}.journeys`, '');
      const result = spawnSync('/bin/bash', [script, '--task', task], {
        cwd: root,
        env: { ONTOS_CI_WORKER_SLOT: '0', OUTPUT: output, PATH: root },
        timeout: 5000,
      });
      return {
        duration: readFileSync(`${output}.duration`, 'utf-8'),
        journeys: readFileSync(`${output}.journeys`, 'utf-8'),
        status: result.status,
        stderr: String(result.stderr),
        task,
        tokens: readFileSync(output, 'utf-8').split('\0').slice(0, -1),
      };
    });
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
};

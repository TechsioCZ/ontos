import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'effect-rstest';

const SCRIPT = fileURLToPath(new URL('../ci/pull-images.sh', import.meta.url));
const DIGEST = `sha256:${'a'.repeat(64)}`;
const POSTGRES = `public.ecr.aws/docker/library/postgres:18.6-alpine@${DIGEST}`;
const SPICEDB = `ghcr.io/authzed/spicedb:v1.57.0@${DIGEST}`;

/**
 * Runs the script with a fake docker: Compose names both service images, and the first `failures` pulls of the
 * PostgreSQL image print `message` and exit 29.
 */
const pullImages = (failures: number, message: string, images: readonly string[] = []) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'ontos-pull-images-'));
  const command = (name: string, body: string) => {
    writeFileSync(path.join(directory, name), `#!/bin/sh\n${body}\n`);
    chmodSync(path.join(directory, name), 0o755);
  };
  const summary = path.join(directory, 'summary');
  const pulls = path.join(directory, 'pulls');
  try {
    command('sleep', 'echo "$1" >> "$FAKE/sleeps"');
    command(
      'docker',
      `if [ "$1" = compose ]; then printf '%s\\n' '${SPICEDB}' '${POSTGRES}'; exit 0; fi
echo "$3" >> "$FAKE/pulls"
case "$3" in
  *postgres*)
    echo x >> "$FAKE/attempts"
    if [ "$(wc -l < "$FAKE/attempts")" -le "$FAILURES" ]; then echo "$MESSAGE" >&2; exit 29; fi ;;
esac`,
    );
    const result = spawnSync('/bin/bash', [SCRIPT, ...images], {
      cwd: directory,
      encoding: 'utf-8',
      env: {
        FAILURES: String(failures),
        FAKE: directory,
        GITHUB_STEP_SUMMARY: summary,
        MESSAGE: message,
        PATH: `${directory}:/usr/bin:/bin`,
      },
    });
    const sleeps = path.join(directory, 'sleeps');
    return {
      output: `${result.stdout}${result.stderr}`,
      pauses: existsSync(sleeps) ? readFileSync(sleeps, 'utf-8').trim().split('\n').map(Number) : [],
      pulls: readFileSync(pulls, 'utf-8').trim().split('\n').toSorted(),
      status: result.status,
      summary: readFileSync(summary, 'utf-8'),
    };
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
};

it('reports the registry and seconds of every Compose image', () => {
  const { output, pauses, pulls, status, summary } = pullImages(0, '');
  expect(status, output).toBe(0);
  expect(pulls).toEqual([SPICEDB, POSTGRES]);
  expect(pauses).toEqual([]);
  expect(output).toMatch(/Pulled docker\/library\/postgres:18\.6-alpine from public\.ecr\.aws in \d+\.\d s/u);
  expect(summary).toMatch(
    /\| docker\/library\/postgres:18\.6-alpine \| public\.ecr\.aws \| \d+\.\d \| 0 \| pulled \|/u,
  );
  expect(summary).toMatch(/\| authzed\/spicedb:v1\.57\.0 \| ghcr\.io \| \d+\.\d \| 0 \| pulled \|/u);
});

it('retries a refused pull once after a pause and keeps the refusal in the summary', () => {
  const { output, pauses, pulls, status, summary } = pullImages(1, 'toomanyrequests: Rate exceeded');
  expect(status, output).toBe(0);
  expect(pulls).toEqual([SPICEDB, POSTGRES, POSTGRES]);
  expect(pauses).toHaveLength(1);
  expect(pauses[0]).toBeGreaterThanOrEqual(5);
  expect(output).toContain(
    '::warning::Pulling docker/library/postgres:18.6-alpine from public.ecr.aws failed with HTTP 429',
  );
  expect(summary).toMatch(/\| public\.ecr\.aws \| \d+\.\d \| 1 \| pulled; first attempt: HTTP 429 after \d+\.\d s \|/u);
});

it("fails with docker's status, the registry and the HTTP status after the second refusal", () => {
  const { output, pulls, status, summary } = pullImages(2, 'toomanyrequests: Rate exceeded');
  expect(status).toBe(29);
  expect(pulls).toEqual([SPICEDB, POSTGRES, POSTGRES]);
  expect(output).toMatch(
    /::error title=Image pull failed::Pulling docker\/library\/postgres:18\.6-alpine from public\.ecr\.aws failed twice, last with HTTP 429 .*: toomanyrequests: Rate exceeded/u,
  );
  expect(summary).toContain('**failed: HTTP 429**');
  expect(summary).toMatch(/\| ghcr\.io \| \d+\.\d \| 0 \| pulled \|/u);
});

it('names the HTTP status however docker words the failure, and says when there was none', () => {
  for (const [image, message, expected] of [
    [
      POSTGRES,
      'unexpected status from HEAD request to https://public.ecr.aws/v2/docker/library/postgres/manifests/x: 503 Service Unavailable',
      'from public.ecr.aws failed twice, last with HTTP 503',
    ],
    [
      POSTGRES,
      'received unexpected HTTP status: 502 Bad Gateway',
      'from public.ecr.aws failed twice, last with HTTP 502',
    ],
    [
      POSTGRES,
      'dial tcp: lookup public.ecr.aws on 127.0.0.53:53: server misbehaving',
      'from public.ecr.aws failed twice, last with no HTTP status',
    ],
    [
      'postgres:18.6-alpine',
      'toomanyrequests: You have reached your unauthenticated pull rate limit.',
      'Pulling postgres:18.6-alpine from docker.io failed twice, last with HTTP 429',
    ],
  ] as const) {
    const { output, status } = pullImages(2, message, [image]);
    expect(status).toBe(29);
    expect(output).toContain(expected);
  }
});
